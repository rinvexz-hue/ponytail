// Small, framework-agnostic math helpers shared by the live engine
// (simulation.ts) and the headless statistical backtester (backtest.ts) —
// kept in one place so both always agree on how randomness/statistics work.

export function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v))
}

export function randRange(min: number, max: number) {
  return min + Math.random() * (max - min)
}

export function randNormal() {
  // Box-Muller
  let u = 0
  let v = 0
  while (u === 0) u = Math.random()
  while (v === 0) v = Math.random()
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v)
}

export function choice<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]
}

export function mean(arr: number[]) {
  if (!arr.length) return 0
  return arr.reduce((a, b) => a + b, 0) / arr.length
}

export function stdDev(arr: number[]) {
  if (arr.length < 2) return 0
  const m = mean(arr)
  return Math.sqrt(mean(arr.map((v) => (v - m) ** 2)))
}

export function diffs(arr: number[]): number[] {
  const out: number[] = []
  for (let i = 1; i < arr.length; i++) out.push(arr[i] - arr[i - 1])
  return out
}

export function uid() {
  return Math.random().toString(36).slice(2, 10)
}

// Exponential moving average, seeded at the first value (standard
// warm-start) rather than an SMA seed — fine for the short windows this is
// used with (see macdHistogram below).
function ema(values: number[], period: number): number {
  if (values.length === 0) return 0
  const k = 2 / (period + 1)
  let e = values[0]
  for (let i = 1; i < values.length; i++) e = values[i] * k + e * (1 - k)
  return e
}

// ponytail: SMA-based RSI (average gain/loss over a plain trailing window),
// not Wilder's exponentially-smoothed original — recomputed fresh from
// whatever window the caller passes, the same "no persistent smoothing
// state" approach vol/trend already use elsewhere in this codebase. Good
// enough for a threshold gate; upgrade path is a persisted EMA-smoothed
// average per tracked asset if finer precision is ever needed.
export function rsi(closes: number[], period: number): number {
  if (closes.length < period + 1) return 50 // not enough history — neutral, gates nothing
  const changes = diffs(closes).slice(-period)
  const avgGain = mean(changes.map((c) => Math.max(c, 0)))
  const avgLoss = mean(changes.map((c) => Math.max(-c, 0)))
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100
  return 100 - 100 / (1 + avgGain / avgLoss)
}

// MACD histogram (MACD line minus its own signal line) over the window given.
// Both EMAs run once across the window, so each MACD-line point is the EMA
// pair of the prefix ending there — O(n). Callers pass a bounded recent
// window (~60 closes) so the EMA seed's influence has decayed away.
export function macdHistogram(closes: number[], fastPeriod: number, slowPeriod: number, signalPeriod: number): number {
  if (closes.length < slowPeriod + signalPeriod) return 0
  const kf = 2 / (fastPeriod + 1)
  const ks = 2 / (slowPeriod + 1)
  let ef = closes[0]
  let es = closes[0]
  const macdSeries: number[] = []
  for (let i = 1; i < closes.length; i++) {
    ef = closes[i] * kf + ef * (1 - kf)
    es = closes[i] * ks + es * (1 - ks)
    if (i + 1 >= slowPeriod) macdSeries.push(ef - es)
  }
  return macdSeries[macdSeries.length - 1] - ema(macdSeries, signalPeriod)
}

// Unit-variance market-regime input: the basket's equal-weight return,
// z-scored by that same series' own trailing volatility. Averaging the
// per-asset z-scores instead (the old approach) shrinks by ~1/sqrt(n), so the
// regime gate got harder to open the more assets were tracked — on a few
// hundred Kraken pairs it practically never opened. Appends `basketReturn`
// to `history` (trimmed to `window`) after scoring it.
export function basketZ(history: number[], basketReturn: number, window: number, volFallback: number): number {
  const vol = history.length >= 5 ? stdDev(history) || volFallback : volFallback
  history.push(basketReturn)
  if (history.length > window) history.shift()
  return clamp(basketReturn / vol, -5, 5)
}

// Small, fast, seedable PRNG (mulberry32) so backtests can be replayed with
// identical luck — the tuner compares parameter sets on the same seeds, not
// on whatever Math.random happened to do that run.
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}
