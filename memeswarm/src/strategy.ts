// The whole strategy as pure functions: no network, no clock, no randomness.
// simulation.ts runs them on live data, replay() on past candles.

import { mean, stdDev } from './lib/math'
import { POOL_FEE, RULES, SEED_EQUITY, SLIPPAGE } from './tuning'
import type { ExamStats } from './types'

export const HOUR = 3_600_000

export interface Bar {
  time: number // ms epoch, candle open
  open: number
  high: number
  low: number
  close: number
  volume: number // USD
}

// ---------- entry ----------

export function marketProblem(ageH: number, liquidity: number, volume24h: number): string | null {
  if (!(ageH >= RULES.minAgeH)) return 'younger than 24h'
  if (!(ageH <= RULES.maxAgeH)) return 'older than 30 days'
  if (!(liquidity >= RULES.minLiquidityUsd)) return 'pool under $50K'
  if (!(volume24h >= RULES.minVolume24hUsd)) return 'volume under $100K'
  return null
}

export interface Signal {
  close: number
  pullbackPct: number // how far the close sits under the 7-day high
  level: number // highest high of the previous candles: the breakout level
  volumeX: number // volume against the median of the previous candles
  pullbackOk: boolean
  breakoutOk: boolean
  volumeOk: boolean
}

function median(values: number[]): number {
  const s = [...values].sort((a, b) => a - b)
  const m = s.length >> 1
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2
}

// Reads the closed candle at index i. Null when there is too little history.
export function readSignal(bars: Bar[], i: number): Signal | null {
  if (i < RULES.volumeBars || i >= bars.length) return null
  const { close, volume } = bars[i]
  let high = 0
  for (let k = Math.max(0, i - RULES.highWindowH + 1); k <= i; k++) high = Math.max(high, bars[k].high)
  let level = 0
  for (let k = i - RULES.breakoutBars; k < i; k++) level = Math.max(level, bars[k].high)
  const usual = median(bars.slice(i - RULES.volumeBars, i).map((b) => b.volume))
  const pullbackPct = (1 - close / high) * 100
  const volumeX = usual > 0 ? volume / usual : 0
  return {
    close,
    pullbackPct,
    level,
    volumeX,
    pullbackOk: pullbackPct >= RULES.minPullbackPct && pullbackPct <= RULES.maxPullbackPct,
    breakoutOk: close > level,
    volumeOk: volumeX >= RULES.minVolumeX,
  }
}

export const signalOk = (s: Signal) => s.pullbackOk && s.breakoutOk && s.volumeOk

// ---------- fills ----------
// PumpSwap is a constant-product pool, so price impact follows from its depth
// (half the liquidity sits on each side) instead of being guessed.

export function buyUnits(ticket: number, price: number, liquidity: number): number {
  const paid = ticket * (1 - POOL_FEE) * (1 - SLIPPAGE)
  return paid / (price * (1 + paid / (liquidity / 2)))
}

export function sellProceeds(units: number, price: number, liquidity: number): number {
  const depth = liquidity / 2
  if (!(depth > 0)) return 0 // the pool was emptied: nothing left to sell into
  const value = units * price
  return (value / (1 + value / depth)) * (1 - POOL_FEE) * (1 - SLIPPAGE)
}

// ---------- positions and exits ----------

export interface OpenTrade {
  entry: number // market price at entry; exit levels are measured from here
  ticket: number // USD still at risk (halves when half is sold)
  fullTicket: number
  units: number
  realized: number // P&L already banked by the half sale
  bestClose: number // best 1h close since entry
  halfSold: boolean
  openedAt: number
  lastBar: number // open time of the last closed candle already applied
}

export interface Exit {
  half: boolean
  price: number
  reason: string
}

export function openTrade(ticket: number, price: number, liquidity: number, now: number, lastBar: number): OpenTrade {
  return {
    entry: price,
    ticket,
    fullTicket: ticket,
    units: buyUnits(ticket, price, liquidity),
    realized: 0,
    bestClose: price,
    halfSold: false,
    openedAt: now,
    lastBar,
  }
}

export const stopLevel = (t: OpenTrade) =>
  t.halfSold ? Math.max(t.entry * (1 - RULES.hardStopPct / 100), t.bestClose * (1 - RULES.trailPct / 100)) : t.entry * (1 - RULES.hardStopPct / 100)
export const halfLevel = (t: OpenTrade) => t.entry * (1 + RULES.halfOffPct / 100)
const stopReason = (t: OpenTrade) => (t.halfSold ? 'trailing stop, 30% under best close' : 'hard stop, -40%')

// Checked against every live quote.
export function liveExit(t: OpenTrade, price: number, liquidity: number, liquidityHigh: number, now: number): Exit | null {
  if (liquidity < liquidityHigh * (1 - RULES.liquidityDropPct / 100)) return { half: false, price, reason: 'pool liquidity dropped 30% within the hour' }
  if (price <= stopLevel(t)) return { half: false, price, reason: stopReason(t) }
  if (!t.halfSold && price >= halfLevel(t)) return { half: true, price, reason: 'half off at +50%' }
  if (now - t.openedAt >= RULES.maxHoldH * HOUR) return { half: false, price, reason: '48h time limit' }
  return null
}

// Checked against every closed 1h candle. `watched`: live quotes covered this
// candle, so only the rules that need a close apply. Otherwise (replay, or the
// tab was closed) the candle's own range stands in for the missed quotes, and
// the worst order is assumed: low before high.
export function barExit(t: OpenTrade, bar: Bar, watched: boolean): Exit | null {
  if (!watched) {
    const stop = stopLevel(t)
    if (bar.low <= stop) return { half: false, price: Math.min(bar.open, stop), reason: stopReason(t) }
    if (!t.halfSold && bar.high >= halfLevel(t)) return { half: true, price: halfLevel(t), reason: 'half off at +50%' }
  }
  if (bar.close <= t.entry * (1 - RULES.closeStopPct / 100)) return { half: false, price: bar.close, reason: '1h close 25% under entry' }
  if (bar.time + HOUR - t.openedAt >= RULES.maxHoldH * HOUR) return { half: false, price: bar.close, reason: '48h time limit' }
  return null
}

export interface Sale {
  exit: Exit
  proceeds: number
  pnl: number // of the part that was sold
}

export function applyExit(t: OpenTrade, exit: Exit, liquidity: number): Sale {
  const share = exit.half ? 0.5 : 1
  const units = t.units * share
  const cost = t.ticket * share
  const proceeds = sellProceeds(units, exit.price, liquidity)
  const pnl = proceeds - cost
  t.units -= units
  t.ticket -= cost
  t.realized += pnl
  if (exit.half) t.halfSold = true
  return { exit, proceeds, pnl }
}

// Applies one closed candle, including a half sale followed by a full exit in
// the same candle. Returns the sales in order.
export function applyBar(t: OpenTrade, bar: Bar, watched: boolean, liquidity: number): Sale[] {
  const done: Sale[] = []
  for (let exit = barExit(t, bar, watched); exit; exit = barExit(t, bar, watched)) {
    done.push(applyExit(t, exit, liquidity))
    if (!exit.half) break
  }
  t.bestClose = Math.max(t.bestClose, bar.close)
  t.lastBar = bar.time
  return done
}

// ---------- containment ----------

export interface ClosedTrade {
  symbol: string
  closedAt: number
  pnl: number
  pnlPct: number // of the full ticket, after costs
}

export interface RiskGate {
  blocked: string | null
  sizeMult: number
  dayPnlPct: number
}

// Derived from the trade history alone, so a page reload can't reset it.
export function riskGate(trades: ClosedTrade[], equity: number, now: number): RiskGate {
  const lossPct = (hours: number) => {
    const pnl = trades.filter((t) => now - t.closedAt < hours * HOUR).reduce((s, t) => s + t.pnl, 0)
    return (pnl / Math.max(1, equity - pnl)) * 100
  }
  let streak = 0
  let pausedUntil = 0
  let halfLeft = 0
  for (const t of trades) {
    if (halfLeft > 0) halfLeft -= 1
    streak = t.pnl > 0 ? 0 : streak + 1
    if (streak >= RULES.lossStreak) {
      pausedUntil = t.closedAt + RULES.lossPauseH * HOUR
      halfLeft = RULES.halfSizeTrades
      streak = 0
    }
  }
  const dayPnlPct = lossPct(24)
  const blocked =
    dayPnlPct <= -RULES.dayStopPct
      ? 'day stop: down 10% in 24h'
      : lossPct(168) <= -RULES.weekStopPct
        ? 'week stop: down 20% in 7 days'
        : now < pausedUntil
          ? '4 losses in a row: 24h pause'
          : null
  return { blocked, sizeMult: halfLeft > 0 ? 0.5 : 1, dayPnlPct }
}

export const ticketFor = (equity: number, liquidity: number, sizeMult: number) =>
  Math.min((equity * sizeMult * RULES.ticketPct) / 100, (liquidity * RULES.maxPoolPct) / 100)

// ---------- judging results ----------

export function examStats(trades: ClosedTrade[]): ExamStats {
  const pct = trades.map((t) => t.pnlPct)
  const n = pct.length
  const avg = mean(pct)
  const sd = n > 1 ? stdDev(pct) * Math.sqrt(n / (n - 1)) : 0
  const sum = (sign: 1 | -1) => trades.reduce((s, t) => s + Math.max(0, sign * t.pnl), 0)
  const tStat = sd > 0 ? avg / (sd / Math.sqrt(n)) : 0
  const avgWithoutBestPct = n > 1 ? (avg * n - Math.max(...pct)) / (n - 1) : 0
  const avgWin = mean(pct.filter((p) => p > 0))
  const avgLoss = -mean(pct.filter((p) => p <= 0))
  return {
    n,
    // t grows with the square root of the number of trades
    needed: n < RULES.examTrades ? RULES.examTrades : tStat > 0 ? Math.max(RULES.examTrades, Math.ceil(n * (RULES.examT / tStat) ** 2)) : null,
    passed: n >= RULES.examTrades && tStat >= RULES.examT && avgWithoutBestPct > 0,
    wins: trades.filter((t) => t.pnl > 0).length,
    avgPct: avg,
    avgWithoutBestPct,
    marginPct: n > 1 ? (2 * sd) / Math.sqrt(n) : 0,
    breakEvenPct: avgWin > 0 && avgLoss > 0 ? (avgLoss / (avgWin + avgLoss)) * 100 : null,
    profitFactor: sum(-1) > 0 ? sum(1) / sum(-1) : sum(1) > 0 ? Infinity : 0,
    tStat,
  }
}

// ---------- replay ----------

export interface ReplayCoin {
  symbol: string
  createdAt: number
  liquidity: number
  bars: Bar[]
}

export interface ReplayResult {
  coins: number
  hours: number
  trades: ClosedTrade[]
  stats: ExamStats
  equityCurve: number[]
  endEquity: number
  maxDrawdownPct: number
}

// Runs the live rules over past candles. This shows how often the rules fire
// and that they behave; it can't show they make money, because the coins that
// died are missing from today's list (survivorship bias).
// ponytail: past liquidity isn't available, so today's is used throughout.
export function replay(coins: ReplayCoin[], btcChange: Map<number, number>): ReplayResult {
  const index = coins.map((c) => new Map(c.bars.map((b, i) => [b.time, i])))
  const times = [...new Set(coins.flatMap((c) => c.bars.map((b) => b.time)))].sort((a, b) => a - b)
  const open = new Map<number, OpenTrade>()
  const trades: ClosedTrade[] = []
  let equity = SEED_EQUITY
  let peak = equity
  let maxDrawdownPct = 0
  const equityCurve = [equity]

  const book = (c: number, t: OpenTrade, closedAt: number) => {
    open.delete(c)
    trades.push({ symbol: coins[c].symbol, closedAt, pnl: t.realized, pnlPct: (t.realized / t.fullTicket) * 100 })
  }

  for (const time of times) {
    const now = time + HOUR
    for (const [c, t] of [...open]) {
      const i = index[c].get(time)
      if (i === undefined) continue
      for (const { exit, pnl } of applyBar(t, coins[c].bars[i], false, coins[c].liquidity)) {
        equity += pnl
        if (!exit.half) book(c, t, now)
      }
    }

    // BTC unknown counts as "no", exactly like the live engine.
    if ((btcChange.get(time) ?? -Infinity) > -RULES.maxBtcDropPct) {
      const picks = coins.flatMap((coin, c) => {
        const i = index[c].get(time)
        if (i === undefined || open.has(c)) return []
        const s = readSignal(coin.bars, i)
        if (!s || !signalOk(s)) return []
        const volume24h = coin.bars.slice(i - 23, i + 1).reduce((sum, b) => sum + b.volume, 0)
        return marketProblem((now - coin.createdAt) / HOUR, coin.liquidity, volume24h) ? [] : [{ c, s }]
      })
      for (const { c, s } of picks.sort((a, b) => b.s.volumeX - a.s.volumeX)) {
        const gate = riskGate(trades, equity, now)
        if (open.size >= RULES.maxOpen || gate.blocked) break
        const { liquidity } = coins[c]
        open.set(c, openTrade(ticketFor(equity, liquidity, gate.sizeMult), s.close, liquidity, now, time))
      }
    }

    equityCurve.push(equity)
    peak = Math.max(peak, equity)
    maxDrawdownPct = Math.max(maxDrawdownPct, (1 - equity / peak) * 100)
  }

  // Still open at the end: valued at their last close.
  for (const [c, t] of [...open]) {
    const last = coins[c].bars[coins[c].bars.length - 1]
    equity += applyExit(t, { half: false, price: last.close, reason: 'end of data' }, coins[c].liquidity).pnl
    book(c, t, last.time + HOUR)
  }
  equityCurve.push(equity)
  maxDrawdownPct = Math.max(maxDrawdownPct, (1 - equity / Math.max(peak, equity)) * 100)

  return { coins: coins.length, hours: times.length, trades, stats: examStats(trades), equityCurve, endEquity: equity, maxDrawdownPct }
}
