// Small, framework-agnostic helpers.

export function clamp(v: number, lo: number, hi: number) {
  return Math.min(hi, Math.max(lo, v))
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

export function uid() {
  return Math.random().toString(36).slice(2, 10)
}

// Clamped: browsers squeeze a delay into 32 bits, so a large negative one
// ("that moment is long past") can come out as days of waiting.
export function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, clamp(ms, 0, 2 ** 31 - 1)))
}
