// Grid-search tuner for LIVE_RULES (src/tuning.ts), against real history.
//
//   NODE_USE_ENV_PROXY=1 npx tsx scripts/tune.ts         # real data (needs api.kraken.com + data-api.binance.vision)
//   npx tsx scripts/tune.ts --demo                       # synthetic candles, just to exercise the pipeline
//
// How it avoids just fitting noise:
//  - Searches only on the first 70% of a year of Binance 1h candles (16 liquid
//    pairs that Kraken also lists). The last 30%, and a separate Kraken 4h
//    dataset, are never looked at during the search.
//  - Each config is scored on 6 fixed seeds (same luck for every config) and
//    must make a minimum number of trades.
//  - Score = return% - max drawdown%: a config that earns more by risking
//    more doesn't win.
//  - The winner only replaces the current LIVE_RULES if it also beats them on
//    BOTH unseen datasets; otherwise the current rules are kept.
// Prints a report and writes the full result to the cache dir as JSON.

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { prepareBasket, simulateBasket } from '../src/backtest'
import type { PreparedBasket, RealBasketAsset } from '../src/backtest'
import { seededRandom } from '../src/lib/math'
import { discoverKrakenAssets, fetchKrakenOHLC } from '../src/lib/krakenData'
import { LIVE_RULES } from '../src/tuning'
import type { RuleParams } from '../src/tuning'

const DEMO = process.argv.includes('--demo')
const CACHE_DIR = path.join(os.tmpdir(), 'packhunt-tune-cache')
const PAIRS = ['BTC', 'ETH', 'SOL', 'XRP', 'ADA', 'DOGE', 'AVAX', 'LINK', 'DOT', 'LTC', 'BCH', 'ATOM', 'UNI', 'NEAR', 'XLM', 'TRX']
const SEEDS = [1, 2, 3, 4, 5, 6]
const TRAIN_FRACTION = 0.7
const MIN_TRADES = 15
const HOUR = 3_600_000

const GRID = {
  entryRegimeThreshold: [0.1, 0.14, 0.18, 0.24, 0.3],
  trendMinStreak: [1, 2, 3, 4],
  rsiMin: [35, 40, 45, 50],
  rsiMax: [65, 70, 75, 80],
  requireMacd: [true, false],
  stopLossVolMult: [1.5, 2, 3, 4],
  trailArmVolMult: [3, 5, 8, 12],
  trailGivebackVolMult: [1, 2, 3],
}

// --- data -----------------------------------------------------------------

async function cached<T>(name: string, load: () => Promise<T>): Promise<T> {
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  const file = path.join(CACHE_DIR, name)
  if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  const data = await load()
  fs.writeFileSync(file, JSON.stringify(data))
  return data
}

async function binanceKlines(symbol: string, days: number): Promise<RealBasketAsset['candles']> {
  const end = Date.now()
  let cursor = end - days * 24 * HOUR
  const out: RealBasketAsset['candles'] = []
  while (cursor < end) {
    const url = `https://data-api.binance.vision/api/v3/klines?symbol=${symbol}USDT&interval=1h&startTime=${cursor}&limit=1000`
    const res = await fetch(url)
    if (!res.ok) throw new Error(`Binance ${symbol}: HTTP ${res.status}`)
    const rows = (await res.json()) as [number, string, string, string, string][]
    if (rows.length === 0) break
    for (const r of rows) out.push({ time: r[0], close: Number(r[4]) })
    const last = rows[rows.length - 1][0]
    if (last <= cursor) break
    cursor = last + HOUR
  }
  return out.filter((c) => c.time + HOUR <= end) // drop the still-open kline
}

async function loadBinance(): Promise<RealBasketAsset[]> {
  const out: RealBasketAsset[] = []
  for (const p of PAIRS) {
    try {
      out.push({ label: p, candles: await cached(`binance-${p}-1h-365d.json`, () => binanceKlines(p, 365)) })
      process.stdout.write('.')
    } catch (e) {
      console.warn(`\n  skip ${p}: ${(e as Error).message}`)
    }
  }
  return out
}

async function loadKraken(): Promise<RealBasketAsset[]> {
  const roster = await discoverKrakenAssets()
  const out: RealBasketAsset[] = []
  for (const p of PAIRS) {
    const asset = roster.find((a) => a.label === p)
    if (!asset) continue
    try {
      const { candles } = await cached(`kraken-${p}-4h.json`, () => fetchKrakenOHLC(asset.pairKey, '4h', 120))
      out.push({ label: p, candles })
      process.stdout.write('.')
    } catch (e) {
      console.warn(`\n  skip ${p}: ${(e as Error).message}`)
    }
  }
  return out
}

// Geometric random walks with drifting regimes — only so --demo can exercise
// the pipeline offline. Numbers from a demo run mean nothing.
function demoAssets(count: number, candles: number, msPerCandle: number, seed: number): RealBasketAsset[] {
  const rand = seededRandom(seed)
  const t0 = Date.UTC(2025, 0, 1)
  return Array.from({ length: count }, (_, a) => {
    let price = 10 + a * 3
    let drift = 0
    const out: RealBasketAsset['candles'] = []
    for (let i = 0; i < candles; i++) {
      if (i % 200 === 0) drift = (rand() - 0.45) * 0.004
      price *= 1 + drift + (rand() - 0.5) * 0.03
      out.push({ time: t0 + i * msPerCandle, close: price })
    }
    return { label: `DEMO${a}`, candles: out }
  })
}

// --- evaluation -------------------------------------------------------------

interface Metrics {
  pnlPct: number
  maxDD: number
  pf: number
  hit: number
  trades: number
  score: number
}

function evaluate(prep: PreparedBasket, rules: RuleParams, from: number, to: number): Metrics {
  let pnlPct = 0
  let maxDD = 0
  let pf = 0
  let hit = 0
  let trades = 0
  for (const seed of SEEDS) {
    const r = simulateBasket(prep, { rules, rand: seededRandom(seed), from, to })
    pnlPct += r.totalPnlPct
    maxDD += r.maxDrawdownPct
    pf += Math.min(r.profitFactor, 10)
    hit += r.hitRatePct
    trades += r.wins + r.losses
  }
  const n = SEEDS.length
  const m = { pnlPct: pnlPct / n, maxDD: maxDD / n, pf: pf / n, hit: hit / n, trades: trades / n, score: 0 }
  m.score = m.trades < MIN_TRADES * ((to - from) / prep.ticks) ? -Infinity : m.pnlPct - m.maxDD
  return m
}

function* grid(): Generator<RuleParams> {
  for (const entryRegimeThreshold of GRID.entryRegimeThreshold)
    for (const trendMinStreak of GRID.trendMinStreak)
      for (const rsiMin of GRID.rsiMin)
        for (const rsiMax of GRID.rsiMax)
          for (const requireMacd of GRID.requireMacd)
            for (const stopLossVolMult of GRID.stopLossVolMult)
              for (const trailArmVolMult of GRID.trailArmVolMult)
                for (const trailGivebackVolMult of GRID.trailGivebackVolMult)
                  yield { entryRegimeThreshold, trendMinStreak, rsiMin, rsiMax, requireMacd, stopLossVolMult, trailArmVolMult, trailGivebackVolMult }
}

const fmt = (m: Metrics) =>
  `score ${m.score === -Infinity ? '   n/a' : m.score.toFixed(1).padStart(6)} | ret ${m.pnlPct.toFixed(1).padStart(6)}% | dd ${m.maxDD.toFixed(1).padStart(5)}% | pf ${m.pf.toFixed(2)} | hit ${m.hit.toFixed(0)}% | trades ${m.trades.toFixed(0)}`
const fmtRules = (r: RuleParams) =>
  `regime>${r.entryRegimeThreshold} streak>=${r.trendMinStreak} rsi ${r.rsiMin}-${r.rsiMax} macd:${r.requireMacd ? 'y' : 'n'} stop ${r.stopLossVolMult}σ arm ${r.trailArmVolMult}σ give ${r.trailGivebackVolMult}σ`

// --- main -------------------------------------------------------------------

async function main() {
  console.log(DEMO ? 'DEMO MODE — synthetic candles, results are meaningless' : `Loading real data (cache: ${CACHE_DIR})`)
  const primaryAssets = DEMO ? demoAssets(8, 3000, HOUR, 7) : await loadBinance()
  const holdoutAssets = DEMO ? demoAssets(8, 720, 4 * HOUR, 99) : await loadKraken()
  console.log(`\nprimary: ${primaryAssets.length} assets, holdout: ${holdoutAssets.length} assets`)

  const primary = prepareBasket(primaryAssets, HOUR)
  const holdout = prepareBasket(holdoutAssets, 4 * HOUR)
  const split = Math.floor(primary.ticks * TRAIN_FRACTION)
  const days = (t: number, ms: number) => ((t * ms) / (24 * HOUR)).toFixed(0)
  console.log(`train ${days(split, HOUR)}d | test ${days(primary.ticks - split, HOUR)}d (unseen) | holdout ${days(holdout.ticks, 4 * HOUR)}d Kraken 4h (unseen)`)

  const evalAll = (r: RuleParams) => ({
    train: evaluate(primary, r, 0, split),
    test: evaluate(primary, r, split, primary.ticks),
    holdout: evaluate(holdout, r, 0, holdout.ticks),
  })

  const baseline = evalAll(LIVE_RULES)
  console.log(`\nCURRENT  ${fmtRules(LIVE_RULES)}`)
  for (const [k, m] of Object.entries(baseline)) console.log(`  ${k.padEnd(8)} ${fmt(m)}`)

  const started = Date.now()
  const scored: { rules: RuleParams; train: Metrics }[] = []
  let count = 0
  for (const rules of grid()) {
    scored.push({ rules, train: evaluate(primary, rules, 0, split) })
    if (++count % 2000 === 0) process.stdout.write(`\r  searched ${count} configs (${((Date.now() - started) / 1000).toFixed(0)}s)`)
  }
  scored.sort((a, b) => b.train.score - a.train.score)
  console.log(`\r  searched ${count} configs in ${((Date.now() - started) / 1000).toFixed(0)}s`)

  const top = scored.slice(0, 25).map((s) => ({ rules: s.rules, ...evalAll(s.rules) }))
  console.log('\nTOP 10 BY TRAIN SCORE (then their unseen results):')
  top.slice(0, 10).forEach((t, i) => {
    console.log(`#${i + 1} ${fmtRules(t.rules)}`)
    console.log(`   train   ${fmt(t.train)}\n   test    ${fmt(t.test)}\n   holdout ${fmt(t.holdout)}`)
  })

  // First config, in train order, that beats the current rules on both
  // unseen datasets. None → keep the current rules.
  const pick = top.find((t) => t.test.score > baseline.test.score && t.holdout.score > baseline.holdout.score)
  console.log('\nVERDICT:')
  if (pick) {
    console.log(`  ADOPT  ${fmtRules(pick.rules)}`)
    console.log(`  test    ${fmt(baseline.test)}  ->  ${fmt(pick.test)}`)
    console.log(`  holdout ${fmt(baseline.holdout)}  ->  ${fmt(pick.holdout)}`)
    console.log(`  LIVE_RULES = ${JSON.stringify(pick.rules)}`)
  } else {
    console.log('  KEEP current LIVE_RULES — no top-25 config beat them on both unseen datasets.')
  }

  const report = path.join(CACHE_DIR, DEMO ? 'tune-report-demo.json' : 'tune-report.json')
  fs.mkdirSync(CACHE_DIR, { recursive: true })
  fs.writeFileSync(report, JSON.stringify({ baseline, top, pick: pick ?? null, searched: count, split, demo: DEMO }, null, 2))
  console.log(`\nfull report: ${report}`)
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
