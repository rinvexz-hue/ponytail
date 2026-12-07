// Headless statistical backtester — runBacktest() below is a fast, no-
// network synthetic self-check (no per-tick timers, so a week or a month
// of "trading" completes instantly); runBacktestOnRealCandles() and
// runBacktestOnRealBasket() further down run the SAME rules the live
// engine (simulation.ts) actually trades with against real historical
// Kraken closes instead.
//
// This is entirely separate from swarmEngine's state: running a backtest
// never reads or writes your live session's equity, positions, or trade
// log. It shares only the tuning constants in ./tuning, so a parameter
// change is tested identically everywhere.
//
// The live engine's agent "mood" comes from a visual status state machine
// (STANDBY/SCANNING/EXECUTING/GUARDING) that governs how often each agent
// acts. Replaying that exactly here isn't worth the complexity for a
// statistical check, so entry attempts and risk-flag chances below are
// flat probabilities calibrated to match that state machine's long-run
// average — see the comments at ENTRY_ATTEMPT_CHANCE and RISK_FLAG_CHANCE.

import { basketZ, choice, clamp, diffs, macdHistogram, mean, randNormal, randRange, rsi, seededRandom, stdDev } from './lib/math'
import {
  AGENT_BETA,
  ENTRY_REGIME_THRESHOLD,
  LIQUIDITY_DEPTH_USD,
  MACD_FAST_PERIOD,
  MACD_SIGNAL_PERIOD,
  MACD_SLOW_PERIOD,
  MAX_ENTRIES_PER_SESSION,
  MAX_POSITIONS,
  MAX_SESSION_DRAWDOWN_PCT,
  MIN_SIGNAL_THRESHOLD,
  LIVE_RULES,
  MOONSHOT_SAFETY_MULT,
  REAL_ENTRY_ATTEMPT_CHANCE_PER_HOUR,
  REAL_MOONSHOT_MAX_GAIN,
  REAL_MOONSHOT_MIN_GAIN,
  REAL_MOONSHOT_VOL_MULT,
  REAL_RISK_FLAG_CHANCE_PER_HOUR,
  REAL_STOP_LOSS_MAX_PCT,
  REAL_STOP_LOSS_MIN_PCT,
  REAL_TRAIL_ARM_MAX_PCT,
  REAL_TRAIL_ARM_MIN_PCT,
  REAL_TRAIL_GIVEBACK_MAX_PCT,
  REAL_TRAIL_GIVEBACK_MIN_PCT,
  REAL_TREND_FAST_WINDOW,
  REAL_TREND_SLOW_WINDOW,
  REAL_VOL_FLOOR,
  REAL_VOL_WINDOW,
  RISK_VETO_CHANCE,
  RSI_PERIOD,
  SEED_EQUITY,
  SESSION_LENGTH_HOURS,
  STOP_LOSS_PCT,
  TAKER_FEE,
  TRAIL_ARM_PCT,
  TRAIL_GIVEBACK_PCT,
} from './tuning'
import type { RuleParams } from './tuning'

// One decision point per simulated minute — plenty of resolution to judge
// whether the rules hold up, and it keeps even a year-long backtest done
// in well under a second.
const TICKS_PER_VIRTUAL_HOUR = 60
const MAX_VIRTUAL_HOURS = 8760 // 1 year
const MAX_TICKS = MAX_VIRTUAL_HOURS * TICKS_PER_VIRTUAL_HOUR

// SNIPER's live activeChance averages out to roughly this across its
// status-weighted dwell times (EXECUTING 0.55 / SCANNING 0.2 / STANDBY
// 0.05 / IDLE 0.05, weighted ~30/30/30/10). RISK_FLAG_CHANCE is the same
// calibration for how often RISK force-closes the worst open position.
const ENTRY_ATTEMPT_CHANCE = 0.25
const RISK_FLAG_CHANCE = 0.02

interface BtTicker {
  symbol: string
  basePrice: number
  pct: number
  beta: number
  momentum: number
}

interface BtPosition {
  token: string
  entryPrice: number
  peakPrice: number
  units: number
  notional: number
}

export interface BacktestResult {
  virtualHours: number
  ticks: number
  startEquity: number
  endEquity: number
  totalPnl: number
  totalPnlPct: number
  wins: number
  losses: number
  hitRatePct: number
  profitFactor: number // gross wins / gross losses — above 1 means the winners outweigh the losers
  sharpe: number
  maxDrawdownPct: number
  bestTradePnl: number
  worstTradePnl: number
  fills: number
  equityCurve: number[]
  ticketCeilingBlocks: number
  killSwitchBlocks: number
  source: 'synthetic' | 'real'
  symbol?: string
  // Real-data runs replay a fixed set of seeds: the result shown is the
  // median run, and this is the worst/best total return across all of them.
  seedSpread?: { minPct: number; maxPct: number; runs: number }
}

// Arbitrary synthetic tickers — not tied to any real roster. This mode is a
// fast, no-network sanity check for the rule constants themselves, never
// shown as "what's trading" anywhere in the UI.
const SYNTHETIC_ASSET_COUNT = 8

export function runBacktest(virtualHours: number): BacktestResult {
  const hours = clamp(virtualHours, 1, MAX_VIRTUAL_HOURS)
  const ticks = Math.min(MAX_TICKS, Math.round(hours * TICKS_PER_VIRTUAL_HOUR))

  const tickers: BtTicker[] = Array.from({ length: SYNTHETIC_ASSET_COUNT }, (_, i) => ({
    symbol: `SYN-${i + 1}`,
    basePrice: randRange(0.000002, 1.4) * (i % 3 === 0 ? 100 : 1),
    pct: randRange(-8, 8),
    beta: randRange(0.4, 1.1),
    momentum: 0,
  }))

  let marketFactor = 0
  let scoutVal = 0
  let sentimentVal = 0
  let whaleVal = 0
  let liquidityVal = 0

  let equity = SEED_EQUITY
  let peakEquity = SEED_EQUITY
  let maxDrawdownPct = 0
  let wins = 0
  let losses = 0
  let fills = 0
  let bestTradePnl = 0
  let worstTradePnl = 0
  const positions: BtPosition[] = []
  const equitySeries: number[] = [equity]

  // Session-level risk containment (see tuning.ts): a hard cap on new
  // entries per rolling session, plus a circuit breaker that halts new
  // entries once the session's own drawdown gets too deep. Both reset when
  // the session rolls over; neither touches positions already open.
  const ticksPerSession = SESSION_LENGTH_HOURS * TICKS_PER_VIRTUAL_HOUR
  let sessionStartTick = 0
  let sessionStartEquity = equity
  let sessionEntries = 0
  let ticketCeilingBlocks = 0
  let killSwitchBlocks = 0

  const priceFor = (t: BtTicker) => t.basePrice * (1 + t.pct / 100)
  // Base spread/depth slippage plus a market-impact term: a thin order book
  // has finite real depth, so a position sized large relative to that depth
  // eats real impact cost on the way in and out. Without this term, sizing
  // a fixed % of equity every trade compounds without limit — no real book
  // fills an ever-larger dollar amount into the same shallow depth at the
  // same cost, which is exactly what let early tuning runs "backtest" into
  // literal quadrillion-percent returns.
  const slippageFor = (notional: number) =>
    clamp(0.0012 - liquidityVal * 0.00015, 0.0002, 0.006) + clamp(notional / LIQUIDITY_DEPTH_USD, 0, 0.08)
  const effectiveVetoChance = 0.5 * RISK_VETO_CHANCE // P(guarding) ~= 0.5 in the live status machine

  let grossWin = 0
  let grossLoss = 0
  function recordFill(pnl: number) {
    equity += pnl
    fills += 1
    if (pnl > 0) {
      wins += 1
      grossWin += pnl
    } else {
      losses += 1
      grossLoss -= pnl
    }
    bestTradePnl = Math.max(bestTradePnl, pnl)
    worstTradePnl = Math.min(worstTradePnl, pnl)
  }

  const sampleEvery = Math.max(1, Math.floor(ticks / 300)) // downsample to ~300 points for the chart

  for (let i = 0; i < ticks; i++) {
    if (i - sessionStartTick >= ticksPerSession) {
      sessionStartTick = i
      sessionStartEquity = equity
      sessionEntries = 0
    }

    // Same mean-reverting drift as the live engine before real prices land
    // (no live data to anchor to here, so it just reverts toward zero).
    marketFactor = clamp(marketFactor + randNormal() * 0.03 - marketFactor * 0.06, -1, 1)

    for (const t of tickers) {
      // Real volatile-asset moves have short-run autocorrelation — a pump
      // tends to keep pumping for a while, a dump keeps dumping — on top of
      // pure noise and macro beta. An earlier version of this model
      // reverted ~45% of any extension within a single simulated hour,
      // which made chasing the biggest recent mover a coin flip against
      // itself and silently rewarded contrarian entries that don't hold up
      // on real data. This version keeps some short-term persistence and
      // only a soft multi-day fade, closer to how a real spike actually
      // decays.
      const shock = t.beta * marketFactor * 0.6 + randNormal() * 0.5
      t.momentum = clamp(t.momentum * 0.93 + shock * 0.12, -3, 3)
      const move = shock + t.momentum
      t.pct = clamp(t.pct + move, -95, 900)
      t.pct -= t.pct * 0.0006
    }

    scoutVal = clamp(scoutVal + AGENT_BETA.scout * marketFactor * 0.8 + randNormal() * 0.7 - scoutVal * 0.05, -40, 40)
    sentimentVal = clamp(
      sentimentVal + AGENT_BETA.sentiment * marketFactor * 0.8 + randNormal() * 0.7 - sentimentVal * 0.05,
      -40,
      40,
    )
    whaleVal = clamp(
      whaleVal + AGENT_BETA.whalewatch * marketFactor * 0.8 + randNormal() * 0.7 - whaleVal * 0.05,
      -40,
      40,
    )
    liquidityVal = clamp(
      liquidityVal + AGENT_BETA.liquidity * marketFactor * 0.8 + randNormal() * 0.7 - liquidityVal * 0.05,
      -40,
      40,
    )

    // RISK occasionally force-closes the worst open position.
    if (positions.length > 0 && Math.random() < RISK_FLAG_CHANCE) {
      let worstIdx = 0
      let worstPnl = Infinity
      positions.forEach((p, idx) => {
        const ticker = tickers.find((t) => t.symbol === p.token)!
        const pnl = (priceFor(ticker) - p.entryPrice) * p.units
        if (pnl < worstPnl) {
          worstPnl = pnl
          worstIdx = idx
        }
      })
      const [closed] = positions.splice(worstIdx, 1)
      const ticker = tickers.find((t) => t.symbol === closed.token)!
      const current = priceFor(ticker)
      const exitPrice = current * (1 - slippageFor(closed.units * current))
      recordFill((exitPrice - closed.entryPrice) * closed.units)
    }

    // EXIT: stop-loss / moonshot safety cap / trailing stop.
    for (let idx = positions.length - 1; idx >= 0; idx--) {
      const p = positions[idx]
      const ticker = tickers.find((t) => t.symbol === p.token)!
      const current = priceFor(ticker)
      p.peakPrice = Math.max(p.peakPrice, current)

      const shouldClose =
        current <= p.entryPrice * (1 - STOP_LOSS_PCT) ||
        current >= p.entryPrice * MOONSHOT_SAFETY_MULT ||
        (current > p.entryPrice * (1 + TRAIL_ARM_PCT) && current <= p.peakPrice * (1 - TRAIL_GIVEBACK_PCT))

      if (shouldClose) {
        const exitPrice = current * (1 - slippageFor(p.units * current))
        recordFill((exitPrice - p.entryPrice) * p.units)
        positions.splice(idx, 1)
      }
    }

    // SNIPER: try to open a new position — same regime gate, signal gate,
    // conviction sizing and risk veto as the live engine. Ticker selection
    // is an unbiased pick from the tradeable pool, not the single mover
    // with the biggest |24h %|: a grid search over 486 parameter
    // combinations showed that "chase the biggest mover" measurably hurts
    // the edge (it's buying the local extreme right before it reverts),
    // while a plain unbiased pick performs as well or better and doesn't
    // rest on an unproven directional bet about price behavior.
    if (positions.length < MAX_POSITIONS && Math.random() < ENTRY_ATTEMPT_CHANCE && marketFactor > ENTRY_REGIME_THRESHOLD) {
      const killSwitchActive = equity <= sessionStartEquity * (1 - MAX_SESSION_DRAWDOWN_PCT / 100)
      if (killSwitchActive) {
        killSwitchBlocks += 1
      } else if (sessionEntries >= MAX_ENTRIES_PER_SESSION) {
        ticketCeilingBlocks += 1
      } else if (Math.random() >= effectiveVetoChance) {
        const signal = (scoutVal + sentimentVal + whaleVal) / 3
        if (signal > MIN_SIGNAL_THRESHOLD) {
          const best = choice(tickers)
          const sizeFrac = clamp(0.03 + signal * 0.006, 0.015, 0.12)
          const notional = equity * sizeFrac
          const entryPrice = priceFor(best) * (1 + slippageFor(notional))
          positions.push({ token: best.symbol, entryPrice, peakPrice: entryPrice, units: notional / entryPrice, notional })
          fills += 1
          sessionEntries += 1
        }
      }
    }

    peakEquity = Math.max(peakEquity, equity)
    const drawdownPct = peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0
    maxDrawdownPct = Math.max(maxDrawdownPct, drawdownPct)

    if (i % sampleEvery === 0) equitySeries.push(equity)
  }

  equitySeries.push(equity)

  const totalTrades = wins + losses
  const totalPnl = equity - SEED_EQUITY
  const returns = diffs(equitySeries)
  const sharpe = clamp(mean(returns) / (stdDev(returns) || 1), -3, 3)

  return {
    virtualHours: hours,
    ticks,
    startEquity: SEED_EQUITY,
    endEquity: equity,
    totalPnl,
    totalPnlPct: (totalPnl / SEED_EQUITY) * 100,
    wins,
    losses,
    hitRatePct: totalTrades > 0 ? (wins / totalTrades) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    sharpe,
    maxDrawdownPct,
    bestTradePnl,
    worstTradePnl,
    fills,
    equityCurve: equitySeries,
    ticketCeilingBlocks,
    killSwitchBlocks,
    source: 'synthetic',
  }
}


// --- REAL DATA mode ---------------------------------------------------
//
// The exact rules the live engine (simulation.ts) trades with, replayed over
// real historical closes for one or more assets at once.
//
// Honesty caveat: only the PRICE series is real. There's no historical feed
// for SCOUT/SENTIMENT/WHALE-WATCH's market signals, so their composite is
// approximated from the real returns themselves (a burst of real upward
// momentum reads as a positive signal). This validates the entry/exit/risk
// RULES against real price history, not the full agent decision process.
//
// marketFactor's innovation term uses the same 0.03 coefficient as the
// synthetic engine's randNormal() term, fed by basketZ() — which is
// unit-variance at any basket size — so entryRegimeThreshold means the same
// thing for 1 asset or 300.
//
// Split in two so the tuner (scripts/tune.ts) can afford thousands of runs:
// prepareBasket() computes everything that depends only on prices (rolling
// volatility, trend streak, RSI, MACD, the shared regime signal) once;
// simulateBasket() replays the trading rules over that, which is cheap.

export interface RealBasketAsset {
  label: string
  candles: { time: number; close: number }[]
}

export interface PreparedBasket {
  labels: string[]
  msPerCandle: number
  ticks: number
  // Per asset, per tick. Tick i trades at the close of candle i+1, using only
  // data up to that close — no lookahead.
  price: Float64Array[]
  vol: Float64Array[]
  trendStreak: Int32Array[]
  rsi: Float64Array[]
  macdHist: Float64Array[]
  // Shared across the basket.
  marketFactor: Float64Array
  signal: Float64Array
}

function movingAverage(closes: number[], i: number, window: number): number {
  const start = Math.max(0, i - window + 1)
  let sum = 0
  for (let k = start; k <= i; k++) sum += closes[k]
  return sum / (i - start + 1)
}

const INDICATOR_WINDOW = 60

export function prepareBasket(assets: RealBasketAsset[], msPerCandle: number): PreparedBasket {
  const withEnough = assets.filter((a) => a.candles.length >= REAL_VOL_WINDOW + 5)
  if (withEnough.length === 0) throw new Error('Not enough real candles for a basket backtest')

  // Pairs listed at different times (or with gaps) would be silently
  // misaligned by an index-for-index zip; intersecting timestamps makes
  // index i the same moment for every asset.
  let common: number[] | null = null
  for (const a of withEnough) {
    const times = new Set(a.candles.map((c) => c.time))
    common = common === null ? [...times] : common.filter((t) => times.has(t))
  }
  const times = (common ?? []).sort((a, b) => a - b)
  if (times.length < REAL_VOL_WINDOW + 5) throw new Error('Not enough overlapping real history across the basket')

  const ticks = times.length - 1
  const labels = withEnough.map((a) => a.label)
  const price: Float64Array[] = []
  const vol: Float64Array[] = []
  const returnsByAsset: number[][] = []
  const trendStreak: Int32Array[] = []
  const rsiArr: Float64Array[] = []
  const macdArr: Float64Array[] = []

  for (const a of withEnough) {
    const byTime = new Map(a.candles.map((c) => [c.time, c.close]))
    const closes = times.map((t) => byTime.get(t) as number)
    const returns = diffs(closes).map((d, i) => d / closes[i])
    const p = new Float64Array(ticks)
    const v = new Float64Array(ticks)
    const tr = new Int32Array(ticks)
    const r = new Float64Array(ticks)
    const m = new Float64Array(ticks)
    let streak = 0
    for (let i = 0; i < ticks; i++) {
      const w = returns.slice(Math.max(0, i - REAL_VOL_WINDOW), i)
      const vi = w.length >= 5 ? stdDev(w) || REAL_VOL_FLOOR : REAL_VOL_FLOOR
      v[i] = vi
      p[i] = closes[i + 1]
      const fast = movingAverage(closes, i, REAL_TREND_FAST_WINDOW)
      const slow = movingAverage(closes, i, REAL_TREND_SLOW_WINDOW)
      streak = p[i] > fast && fast > slow ? streak + 1 : 0
      tr[i] = streak
      const recent = closes.slice(Math.max(0, i + 1 - INDICATOR_WINDOW), i + 1)
      r[i] = rsi(recent, RSI_PERIOD)
      m[i] = macdHistogram(recent, MACD_FAST_PERIOD, MACD_SLOW_PERIOD, MACD_SIGNAL_PERIOD)
    }
    price.push(p)
    vol.push(v)
    returnsByAsset.push(returns)
    trendStreak.push(tr)
    rsiArr.push(r)
    macdArr.push(m)
  }

  const marketFactor = new Float64Array(ticks)
  const signal = new Float64Array(ticks)
  const basketReturns: number[] = []
  let mf = 0
  let scout = 0
  let sentiment = 0
  let whale = 0
  for (let i = 0; i < ticks; i++) {
    let rSum = 0
    for (const r of returnsByAsset) rSum += r[i]
    const zb = basketZ(basketReturns, rSum / returnsByAsset.length, REAL_VOL_WINDOW, REAL_VOL_FLOOR)
    mf = clamp(mf + zb * 0.03 - mf * 0.06, -1, 1)
    scout = clamp(scout + AGENT_BETA.scout * mf * 0.8 + zb * 0.7 - scout * 0.05, -40, 40)
    sentiment = clamp(sentiment + AGENT_BETA.sentiment * mf * 0.8 + zb * 0.7 - sentiment * 0.05, -40, 40)
    whale = clamp(whale + AGENT_BETA.whalewatch * mf * 0.8 + zb * 0.7 - whale * 0.05, -40, 40)
    marketFactor[i] = mf
    signal[i] = (scout + sentiment + whale) / 3
  }

  return { labels, msPerCandle, ticks, price, vol, trendStreak, rsi: rsiArr, macdHist: macdArr, marketFactor, signal }
}

export interface SimulateOptions {
  rules?: RuleParams
  rand?: () => number // seedable; defaults to Math.random
  from?: number // first tick to trade (inclusive) — for train/test splits
  to?: number // last tick (exclusive)
}

interface BasketPosition {
  asset: number
  entryPrice: number
  peakPrice: number
  units: number
  notional: number
  entryVol: number
}

export function simulateBasket(prep: PreparedBasket, opts: SimulateOptions = {}): BacktestResult {
  const rules = opts.rules ?? LIVE_RULES
  const rand = opts.rand ?? Math.random
  const from = Math.max(0, opts.from ?? 0)
  const to = Math.min(prep.ticks, opts.to ?? prep.ticks)
  const { msPerCandle, price, vol, trendStreak, rsi: rsiArr, macdHist, marketFactor, signal } = prep
  const n = prep.labels.length

  let equity = SEED_EQUITY
  let peakEquity = SEED_EQUITY
  let maxDrawdownPct = 0
  let wins = 0
  let losses = 0
  let fills = 0
  let grossWin = 0
  let grossLoss = 0
  let bestTradePnl = 0
  let worstTradePnl = 0
  const positions: BasketPosition[] = []
  const equitySeries: number[] = [equity]

  const ticksPerSession = Math.max(1, Math.round((SESSION_LENGTH_HOURS * 60 * 60_000) / msPerCandle))
  let sessionStartTick = from
  let sessionStartEquity = equity
  let sessionEntries = 0
  let ticketCeilingBlocks = 0
  let killSwitchBlocks = 0

  // Per-real-HOUR rates compounded to whatever one candle spans, so the
  // expected number of entry attempts per real day is the same at any
  // candle size.
  const hourFraction = msPerCandle / 3_600_000
  const entryChance = 1 - Math.pow(1 - REAL_ENTRY_ATTEMPT_CHANCE_PER_HOUR, hourFraction)
  const riskFlagChance = 1 - Math.pow(1 - REAL_RISK_FLAG_CHANCE_PER_HOUR, hourFraction)
  const vetoChance = 0.5 * RISK_VETO_CHANCE // P(RISK guarding) ~= 0.5 in the live status machine

  const slippageFor = (notional: number) => clamp(0.0012 + notional / LIQUIDITY_DEPTH_USD, 0.0002, 0.08)

  const close = (idx: number, i: number) => {
    const p = positions[idx]
    const px = price[p.asset][i]
    const exitPrice = px * (1 - slippageFor(p.units * px))
    const pnl = (exitPrice - p.entryPrice) * p.units - TAKER_FEE * (p.notional + p.units * exitPrice)
    positions.splice(idx, 1)
    equity += pnl
    fills += 1
    if (pnl > 0) {
      wins += 1
      grossWin += pnl
    } else {
      losses += 1
      grossLoss -= pnl
    }
    bestTradePnl = Math.max(bestTradePnl, pnl)
    worstTradePnl = Math.min(worstTradePnl, pnl)
  }

  const span = Math.max(1, to - from)
  const sampleEvery = Math.max(1, Math.floor(span / 300))

  for (let i = from; i < to; i++) {
    if (i - sessionStartTick >= ticksPerSession) {
      sessionStartTick = i
      sessionStartEquity = equity
      sessionEntries = 0
    }

    // RISK: occasionally force-closes the worst open position.
    if (positions.length > 0 && rand() < riskFlagChance) {
      let worstIdx = 0
      let worstPnl = Infinity
      positions.forEach((p, idx) => {
        const pnl = (price[p.asset][i] - p.entryPrice) * p.units
        if (pnl < worstPnl) {
          worstPnl = pnl
          worstIdx = idx
        }
      })
      close(worstIdx, i)
    }

    // EXIT: stop / trailing stop / moonshot cap, sized off each position's
    // entry-time volatility.
    for (let idx = positions.length - 1; idx >= 0; idx--) {
      const p = positions[idx]
      const px = price[p.asset][i]
      p.peakPrice = Math.max(p.peakPrice, px)
      const stopPct = clamp(p.entryVol * rules.stopLossVolMult, REAL_STOP_LOSS_MIN_PCT, REAL_STOP_LOSS_MAX_PCT)
      const armPct = clamp(p.entryVol * rules.trailArmVolMult, REAL_TRAIL_ARM_MIN_PCT, REAL_TRAIL_ARM_MAX_PCT)
      const givePct = clamp(p.entryVol * rules.trailGivebackVolMult, REAL_TRAIL_GIVEBACK_MIN_PCT, REAL_TRAIL_GIVEBACK_MAX_PCT)
      const moonMult = 1 + clamp(p.entryVol * REAL_MOONSHOT_VOL_MULT, REAL_MOONSHOT_MIN_GAIN, REAL_MOONSHOT_MAX_GAIN)
      if (
        px <= p.entryPrice * (1 - stopPct) ||
        px >= p.entryPrice * moonMult ||
        (px > p.entryPrice * (1 + armPct) && px <= p.peakPrice * (1 - givePct))
      ) {
        close(idx, i)
      }
    }

    // SNIPER: regime gate, composite signal, risk veto, session containment,
    // then an unbiased pick among assets whose own trend + RSI + MACD agree.
    if (positions.length < MAX_POSITIONS && rand() < entryChance && marketFactor[i] > rules.entryRegimeThreshold) {
      if (equity <= sessionStartEquity * (1 - MAX_SESSION_DRAWDOWN_PCT / 100)) {
        killSwitchBlocks += 1
      } else if (sessionEntries >= MAX_ENTRIES_PER_SESSION) {
        ticketCeilingBlocks += 1
      } else if (rand() >= vetoChance && signal[i] > MIN_SIGNAL_THRESHOLD) {
        const candidates: number[] = []
        for (let a = 0; a < n; a++) {
          if (positions.some((p) => p.asset === a)) continue
          if (trendStreak[a][i] < rules.trendMinStreak) continue
          if (rsiArr[a][i] < rules.rsiMin || rsiArr[a][i] > rules.rsiMax) continue
          if (rules.requireMacd && macdHist[a][i] <= 0) continue
          candidates.push(a)
        }
        if (candidates.length > 0) {
          const a = candidates[Math.floor(rand() * candidates.length)]
          const sizeFrac = clamp(0.03 + signal[i] * 0.006, 0.015, 0.12)
          const notional = equity * sizeFrac
          const entryPrice = price[a][i] * (1 + slippageFor(notional))
          positions.push({ asset: a, entryPrice, peakPrice: entryPrice, units: notional / entryPrice, notional, entryVol: vol[a][i] })
          fills += 1
          sessionEntries += 1
        }
      }
    }

    peakEquity = Math.max(peakEquity, equity)
    maxDrawdownPct = Math.max(maxDrawdownPct, peakEquity > 0 ? ((peakEquity - equity) / peakEquity) * 100 : 0)
    if ((i - from) % sampleEvery === 0) equitySeries.push(equity)
  }

  equitySeries.push(equity)

  const totalTrades = wins + losses
  const totalPnl = equity - SEED_EQUITY
  const equityReturns = diffs(equitySeries)
  return {
    virtualHours: (span * msPerCandle) / 3_600_000,
    ticks: span,
    startEquity: SEED_EQUITY,
    endEquity: equity,
    totalPnl,
    totalPnlPct: (totalPnl / SEED_EQUITY) * 100,
    wins,
    losses,
    hitRatePct: totalTrades > 0 ? (wins / totalTrades) * 100 : 0,
    profitFactor: grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? Infinity : 0,
    sharpe: clamp(mean(equityReturns) / (stdDev(equityReturns) || 1), -3, 3),
    maxDrawdownPct,
    bestTradePnl,
    worstTradePnl,
    fills,
    equityCurve: equitySeries,
    ticketCeilingBlocks,
    killSwitchBlocks,
    source: 'real',
    symbol: prep.labels.join('/'),
  }
}

// The entry attempt, RISK veto and asset pick are random (mirroring the live
// desk), so one run is one draw. Replaying a fixed set of seeds makes the
// same data always give the same answer, and the spread shows how much of
// the result is luck.
export const BACKTEST_SEEDS = [1, 2, 3, 4, 5, 6, 7, 8]

export function simulateAcrossSeeds(prep: PreparedBasket, opts: Omit<SimulateOptions, 'rand'> = {}): BacktestResult {
  const runs = BACKTEST_SEEDS.map((seed) => simulateBasket(prep, { ...opts, rand: seededRandom(seed) }))
  const sorted = [...runs].sort((a, b) => a.totalPnlPct - b.totalPnlPct)
  const median = sorted[Math.floor((sorted.length - 1) / 2)]
  return { ...median, seedSpread: { minPct: sorted[0].totalPnlPct, maxPct: sorted[sorted.length - 1].totalPnlPct, runs: runs.length } }
}

export function runBacktestOnRealBasket(assets: RealBasketAsset[], msPerCandle: number, rules: RuleParams = LIVE_RULES): BacktestResult {
  return simulateAcrossSeeds(prepareBasket(assets, msPerCandle), { rules })
}

// A single asset is just a basket of one.
export function runBacktestOnRealCandles(
  candles: { time: number; close: number }[],
  msPerCandle: number,
  symbol: string,
  rules: RuleParams = LIVE_RULES,
): BacktestResult {
  return runBacktestOnRealBasket([{ label: symbol, candles }], msPerCandle, rules)
}
