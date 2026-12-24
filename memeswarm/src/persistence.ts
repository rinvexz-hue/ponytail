// Local-only persistence: equity, open trades and the trade log live in this
// browser's localStorage so they survive a reload. There is no server, and
// nothing is shared between browsers or devices.

import type { Candle, LogEntry } from './types'
import type { ClosedTrade, OpenTrade } from './strategy'
import { SEED_EQUITY } from './tuning'

// Bumped whenever the rules change so much that old results would mislead.
// v4: pump.fun coins only, second-wind rules (v3 traded Kraken pairs).
const STORAGE_KEY = 'packhunt:v4'

// Saved state is untrusted input: a value outside any plausible range is
// rejected instead of carried forward forever.
const MAX_PLAUSIBLE_EQUITY = SEED_EQUITY * 10_000

export interface HeldCoin extends OpenTrade {
  mint: string
  pool: string
  symbol: string
  createdAt: number
  liquidity: number // last known, for pricing an exit when a quote is missing
}

export interface PersistedState {
  equity: number
  peakEquity: number
  volume: number
  fills: number
  trades: ClosedTrade[]
  positions: HeldCoin[]
  log: LogEntry[]
  candles: Candle[]
}

export function loadPersistedState(): PersistedState | null {
  try {
    const data = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null') as PersistedState | null
    if (!data || ![data.trades, data.positions, data.log, data.candles].every(Array.isArray) || data.candles.length === 0) return null
    if (!Number.isFinite(data.equity) || data.equity <= 0 || data.equity > MAX_PLAUSIBLE_EQUITY) return null
    return data
  } catch {
    return null // private browsing, corrupted data, or storage disabled: start fresh
  }
}

export function savePersistedState(state: PersistedState): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(state))
  } catch {
    // quota exceeded or storage disabled: trading still works, just not saved
  }
}
