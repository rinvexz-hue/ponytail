// Runnable check for the trading rules and the parsers that feed them.
// No framework, no network: npm run check

import assert from 'node:assert/strict'
import { HOUR, applyBar, buyUnits, examStats, liveExit, openTrade, readSignal, replay, riskGate, sellProceeds, signalOk, ticketFor } from '../src/strategy'
import type { Bar, ClosedTrade } from '../src/strategy'
import { RULES } from '../src/tuning'
import { contractProblems, parseBars, parseBtcChange, parsePools, parseQuotes } from '../src/lib/marketData'

const bar = (h: number, close: number, o: Partial<Bar> = {}): Bar => ({ time: h * HOUR, open: close, high: close, low: close, close, volume: 10_000, ...o })
const near = (a: number, b: number, tol = 1e-9) => assert.ok(Math.abs(a - b) <= tol, `${a} is not ${b}`)

// A coin that peaks at 100, sinks to 50, then breaks out on 3x volume at h=60.
const wave = (after: Bar[] = []): Bar[] => [
  ...Array.from({ length: 30 }, (_, h) => bar(h, 100)),
  ...Array.from({ length: 30 }, (_, k) => bar(30 + k, 50)),
  bar(60, 55, { volume: 30_000 }),
  ...after,
]

// --- entry signal ---
{
  const s = readSignal(wave(), 60)!
  near(s.pullbackPct, 45)
  near(s.volumeX, 3)
  assert.ok(signalOk(s))
  const quiet = wave()
  quiet[60].volume = 19_000
  assert.ok(!signalOk(readSignal(quiet, 60)!), 'under 2x volume is no signal')
  const flat = wave()
  flat[60].close = 50
  assert.ok(!signalOk(readSignal(flat, 60)!), 'a close at the old high is no breakout')
  assert.ok(!signalOk(readSignal(wave().map((b) => ({ ...b, high: b.high * (b.time < 30 * HOUR ? 2 : 1) })), 60)!), 'over 60% down is no pullback')
  assert.equal(readSignal(wave(), 20), null, 'too little history')
}

// --- costs: the worst allowed ticket (1% of the pool) stays under 8% round trip ---
{
  const units = buyUnits(500, 0.001, 50_000)
  const back = sellProceeds(units, 0.001, 50_000)
  assert.ok(back < 500 * 0.97 && back > 500 * 0.92, `round trip returns ${back}`)
  assert.equal(sellProceeds(units, 0.001, 0), 0, 'an emptied pool pays nothing')
}

// --- exits ---
{
  const t = () => openTrade(100, 100, 1e9, 0, -1)
  assert.equal(liveExit(t(), 61, 1e6, 1e6, HOUR), null)
  assert.match(liveExit(t(), 60, 1e6, 1e6, HOUR)!.reason, /hard stop/)
  assert.match(liveExit(t(), 100, 0.69e6, 1e6, HOUR)!.reason, /liquidity/)
  assert.equal(liveExit(t(), 150, 1e6, 1e6, HOUR)!.half, true)
  assert.match(liveExit(t(), 100, 1e6, 1e6, 48 * HOUR)!.reason, /48h/)

  // gap through the stop fills at the open, not at the stop
  assert.equal(applyBar(t(), bar(1, 30, { open: 40, high: 45, low: 20 }), false, 1e9)[0].exit.price, 40)
  // the same candle, watched live: only its close counts
  assert.match(applyBar(t(), bar(1, 70, { low: 55 }), true, 1e9)[0].exit.reason, /25% under entry/)

  // half at +50%, then the trail follows the best close
  const w = t()
  assert.equal(applyBar(w, bar(1, 160, { high: 170 }), false, 1e9).length, 1)
  assert.ok(w.halfSold && w.bestClose === 160)
  const [last] = applyBar(w, bar(2, 110, { open: 150, high: 150, low: 105 }), false, 1e9)
  near(last.exit.price, 112)
  assert.equal(w.units, 0)
  assert.ok(w.realized > 25 && w.realized < 31, `realized ${w.realized}`)
}

// --- containment ---
{
  const loss = (h: number, pnl = -50): ClosedTrade => ({ symbol: 'X', closedAt: h * HOUR, pnl, pnlPct: -10 })
  const four = [1, 2, 3, 4].map((h) => loss(h))
  assert.match(riskGate(four, 4800, 5 * HOUR).blocked!, /4 losses/)
  assert.deepEqual([riskGate(four, 4800, 29 * HOUR).blocked, riskGate(four, 4800, 29 * HOUR).sizeMult], [null, 0.5])
  assert.equal(riskGate([...four, ...Array.from({ length: 10 }, (_, i) => loss(30 + i, 50))], 5300, 90 * HOUR).sizeMult, 1)
  assert.match(riskGate([loss(1, -500)], 4500, 2 * HOUR).blocked!, /day stop/)
  assert.match(riskGate([loss(1, -500), loss(50, -500)], 4000, 80 * HOUR).blocked!, /week stop/)
}

// --- size: everything open together stays a 10% bet ---
near(ticketFor(5000, 1e6, 1) * RULES.maxOpen, 500)
near(ticketFor(1e6, 50_000, 1), 500) // never above 1% of the pool

// --- exam ---
{
  const s = examStats([{ symbol: 'A', closedAt: 0, pnl: 50, pnlPct: 50 }, ...[1, 2, 3, 4].map((i) => ({ symbol: 'B', closedAt: i, pnl: -10, pnlPct: -10 }))])
  near(s.avgPct, 2)
  near(s.avgWithoutBestPct, -10) // one lucky trade must not pass for an edge
  near(s.breakEvenPct!, 100 / 6) // wins of 50 against losses of 10

  const run = (n: number, win: number, loss: number) =>
    examStats(Array.from({ length: n }, (_, i) => ({ symbol: 'A', closedAt: i, pnl: i % 2 ? win : -loss, pnlPct: i % 2 ? win : -loss })))
  const lucky = run(30, 40, 30) // +5% a trade on average, but far too noisy
  assert.ok(lucky.avgPct > 0 && !lucky.passed && lucky.avgPct - lucky.marginPct < 0, 'a profit within the noise is no pass')
  assert.ok(!run(lucky.needed! - 20, 40, 30).passed && run(lucky.needed! + 20, 40, 30).passed, `passes around the predicted ${lucky.needed} trades`)
  assert.ok(!run(28, 40, 1).passed, 'never under 30 trades')
  assert.deepEqual([run(40, 30, 40).passed, run(40, 30, 40).needed], [false, null], 'losing rules get no finish line')
}

// --- replay ---
{
  const btc = (n: number, v = 0) => new Map(Array.from({ length: n }, (_, h) => [h * HOUR, v]))
  const coin = (symbol: string, bars: Bar[]) => ({ symbol, createdAt: 0, liquidity: 200_000, bars })
  const bars = wave([bar(61, 90, { high: 95 }), bar(62, 60, { open: 88, high: 88, low: 58 })])
  const r = replay([coin('A', bars)], btc(70))
  assert.equal(r.trades.length, 1)
  assert.ok(r.trades[0].pnl > 0)
  near(r.endEquity, 5000 + r.trades[0].pnl, 1e-6)
  assert.equal(replay([coin('A', bars)], btc(70, -3)).trades.length, 0, 'BTC guard')
  assert.equal(replay([coin('A', bars)], new Map()).trades.length, 0, 'unknown BTC is a no')
  assert.equal(replay(['A', 'B', 'C'].map((s) => coin(s, bars)), btc(70)).trades.length, 2, 'two open at most')

  // No peeking: the entry must not change when the future does.
  const other = replay([coin('A', wave([bar(61, 20, { open: 54, high: 54, low: 20 })]))], btc(70))
  assert.equal(other.trades.length, 1)
  assert.ok(other.trades[0].pnlPct < -40, `a crash costs at least the stop: ${other.trades[0].pnlPct}`)
}

// --- parsers ---
const MINT = '9BB6NFEcjBCtnNLFko2FqVQBq8HHM13kCyYcdQbgpump'
const POOL = '8sLbNZoA1cfnvMJLPfp98ZLAnFSYCFApfJKMbiXNLwxj'
{
  const row = (mint: string, over = {}) => ({
    attributes: { address: POOL, name: 'CAT\u202e / SOL', pool_created_at: '2026-12-01T00:00:00Z', reserve_in_usd: '90000.5', volume_usd: { h24: '250000' }, price_change_percentage: { h1: '4.2' }, ...over },
    relationships: { base_token: { data: { id: `solana_${mint}` } } },
  })
  const [p] = parsePools({ data: [row(MINT)] })
  assert.deepEqual([p.symbol, p.mint, p.liquidity, p.changeH1], ['CAT', MINT, 90000.5, 4.2])
  assert.equal(parsePools({ data: [row('So11111111111111111111111111111111111111112')] }).length, 0, 'not a pump.fun coin')
  assert.equal(parsePools({ data: [row(MINT, { reserve_in_usd: null })] }).length, 0, 'missing field')
  assert.deepEqual(parsePools({ error: 'x' }), [])

  const list = [[7200, 1, 2, 0.5, 1.5, 10], [3600, 1, 2, 0.5, 1.2, 20], [0, 1, 1, 1, 1, null]]
  assert.deepEqual(parseBars({ data: { attributes: { ohlcv_list: list } } }, 7200_000 + 1).map((b) => b.close), [1.2], 'open candle and broken row dropped')

  const q = parseQuotes({ pairs: [{ pairAddress: POOL, baseToken: { address: MINT }, priceUsd: '0.0012', liquidity: { usd: 80000 }, txns: { h1: { buys: 5, sells: 3 } } }, { pairAddress: 'x', priceUsd: null }] }, 1)
  assert.equal(q.get(`${POOL}:${MINT}`)!.price, 0.0012)
  assert.equal(q.size, 1)

  near(parseBtcChange({ error: [], result: { XXBTZUSD: [[0, '100', '0', '0', '97'], [3600, '97', '0', '0', '90']] } }, HOUR + 1).get(0)!, -3)
}

// --- contract gate: unknown never passes ---
{
  const clean = () => ({
    token: { mintAuthority: null, freezeAuthority: null, supply: 1000 },
    creatorBalance: 0,
    rugged: false,
    risks: [{ name: 'Low amount of LP Providers', level: 'warn' }] as { name: string; level: string }[] | null,
    knownAccounts: { amm: { name: 'PumpSwap', type: 'AMM' } } as Record<string, unknown> | undefined,
    topHolders: [{ address: 'a', owner: 'amm', pct: 60 }, ...Array.from({ length: 12 }, (_, i) => ({ address: `h${i}`, owner: `o${i}`, pct: 2 }))],
    markets: [{ pubkey: POOL, lp: { lpLockedPct: 100 } }],
  })
  const problems = (change: (r: any) => void) => {
    const r = clean()
    change(r)
    return contractProblems(r, POOL)
  }
  assert.deepEqual(problems(() => {}), [])
  assert.deepEqual(problems((r) => (r.risks = null)), [], 'null is an empty risk list')
  assert.equal(contractProblems({}, POOL).length > 3, true)
  for (const [name, change] of Object.entries<(r: any) => void>({
    mint: (r) => (r.token.mintAuthority = 'x'),
    freeze: (r) => (r.token.freezeAuthority = 'x'),
    'authority missing': (r) => delete r.token.mintAuthority,
    rugged: (r) => (r.rugged = true),
    danger: (r) => r.risks.push({ name: 'Bad', level: 'danger' }),
    'risks missing': (r) => delete r.risks,
    creator: (r) => (r.creatorBalance = 50),
    'creator missing': (r) => delete r.creatorBalance,
    'top 10': (r) => r.topHolders.slice(1).forEach((h: any) => (h.pct = 3)),
    'holders missing': (r) => (r.topHolders = null),
    'accounts missing': (r) => delete r.knownAccounts,
    'lp unlocked': (r) => (r.markets[0].lp.lpLockedPct = 94),
    'other pool': (r) => (r.markets[0].pubkey = 'x'),
  }))
    assert.equal(problems(change).length, 1, name)
}

console.log('ok: strategy, containment, replay, parsers and contract gate')
