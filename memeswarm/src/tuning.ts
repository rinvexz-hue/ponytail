// Shared trading-rule tunables — the live engine (simulation.ts) and the
// headless backtester (backtest.ts) both import from here, so a parameter
// change always applies to both at once and the two can never quietly
// drift out of sync with each other.

import type { AgentId } from './types'

export const SEED_EQUITY = 5000
export const MAX_POSITIONS = 6

// Assumed real tradable depth behind a position, used to scale slippage
// with position size (see slippageFor in simulation.ts/backtest.ts) so
// equity can't compound into an unbounded number by sizing an ever-larger
// dollar amount at a constant cost.
export const LIQUIDITY_DEPTH_USD = 400_000

// STOP_LOSS_PCT/TRAIL_ARM_PCT/TRAIL_GIVEBACK_PCT/MOONSHOT_SAFETY_MULT below
// are fixed percentages, used ONLY by runBacktest()'s synthetic self-check
// in backtest.ts (fast, no network, for quick re-tuning sanity checks) —
// NOT by the live engine or any real-data path anymore. The live engine
// (simulation.ts) and every real-data backtest mode use the volatility-
// scaled REAL_* constants further down instead: the tracked roster is
// Kraken's full tradable universe, spanning BTC-scale majors to thin
// microcaps, and a single fixed % stop can't be right for both at once —
// sizing exits off each position's own entry-time volatility (an ATR-style
// stop) applies the same "how many standard deviations of adverse move
// before this trade is wrong" logic regardless of which asset was picked.
//
// Re-tuned via a 486-config grid search (backtest.ts as the feedback loop,
// scored on 1-year synthetic runs, cross-checked at 24h/7d/30d): the single
// biggest lever was ENTRY_REGIME_THRESHOLD. At the old 0.08 the desk fired
// on almost any wobble — thousands of marginal trades a month, ~36% hit
// rate, and a long-run edge that was reliably negative (backtested -90%
// over a simulated year). Waiting for a much clearer regime (0.18) cuts
// trade volume by ~85% but lifts the hit rate to ~55-60% and turns Sharpe
// positive and stable across every horizon tested. STOP_LOSS tightened
// (0.07 -> 0.05) and TRAIL_GIVEBACK tightened (0.05 -> 0.025) so losers are
// cut faster and winners give back less before the trail locks them in —
// a meaningfully better risk:reward per trade on top of the entry filter.
// ENTRY_REGIME_THRESHOLD, MIN_SIGNAL_THRESHOLD and RISK_VETO_CHANCE below
// are shared by both the synthetic self-check AND the live/real-data paths
// — they gate WHETHER to enter, not how an open position's exits are sized.
export const STOP_LOSS_PCT = 0.05
export const TRAIL_ARM_PCT = 0.1
export const TRAIL_GIVEBACK_PCT = 0.025
export const MOONSHOT_SAFETY_MULT = 2.5 // extreme-case cap only, almost never hit
export const ENTRY_REGIME_THRESHOLD = 0.18 // only buy once the shared market factor is clearly, not marginally, favorable
export const RISK_VETO_CHANCE = 0.5 // chance RISK blocks a new entry while GUARDING
// SNIPER used to size by conviction but would still fire on a *negative*
// SCOUT/SENTIMENT/WHALE-WATCH reading (just smaller) — contradicts its own
// "only fires when the desk agrees" premise. Now a non-positive composite
// blocks the entry outright.
export const MIN_SIGNAL_THRESHOLD = 0

// Session-level risk containment, borrowed from a third-party desk's
// public design writeup (a hard entry ceiling + a drawdown circuit
// breaker, independent of how good any individual signal looks). Neither
// touches the per-trade rules above — they cap how much damage a bad
// *streak* can do regardless of entry quality.
//
// MAX_ENTRIES_PER_SESSION: even a well-tuned entry filter can still cluster
// a run of correlated losers during one bad regime. At the current
// ~8 entries/day average (see tuning notes above), a ceiling of 10 rarely
// binds in normal conditions — verified via backtest.ts — but caps the
// tail case where a hot-looking streak leads to over-concentration.
export const MAX_ENTRIES_PER_SESSION = 10
export const SESSION_LENGTH_HOURS = 24
// Kill switch: once realized equity has dropped this % from where the
// current session started, new entries are blocked until the next session
// resets the baseline. Existing open positions still exit normally through
// EXIT/RISK — this only stops the desk from adding to a losing streak.
export const MAX_SESSION_DRAWDOWN_PCT = 15

// --- Real-asset (ATR-scaled) tuning --------------------------------------
// The live engine's actual exit sizing (simulation.ts) and every real-data
// backtest mode (backtest.ts) share this one calibration instead of each
// re-deriving it and silently drifting apart. See backtest.ts's module
// comment for the full derivation history of these values.
export const REAL_VOL_WINDOW = 20 // trailing samples used to scale a fresh return into a z-score
export const REAL_VOL_FLOOR = 0.005 // avoids dividing by ~0 during a dead-flat stretch

// Per-REAL-HOUR rates, compounded down to whatever a single "tick" actually
// spans (a backtest candle, or a live poll interval) — see
// entryChancePerCandle/riskFlagChancePerCandle in backtest.ts and the
// equivalent compounding in krakenEngine.ts. At exactly one tick per hour
// this is a no-op.
export const REAL_ENTRY_ATTEMPT_CHANCE_PER_HOUR = 0.25
export const REAL_RISK_FLAG_CHANCE_PER_HOUR = 0.005

// Volatility-relative exit sizing bounds — the multipliers themselves live in
// LIVE_RULES below (they're tuned); these only catch absurd values. They used
// to be tight (stop >= 2%, arm >= 6%, giveback >= 2%), and with hourly
// volatility of ~0.5-1.5% the minimums won almost every time, which made the
// tuned multipliers dead parameters. Kept wide so the multipliers decide.
export const REAL_STOP_LOSS_MIN_PCT = 0.005
export const REAL_STOP_LOSS_MAX_PCT = 0.15
export const REAL_TRAIL_ARM_MIN_PCT = 0.01
export const REAL_TRAIL_ARM_MAX_PCT = 0.3
export const REAL_TRAIL_GIVEBACK_MIN_PCT = 0.005
export const REAL_TRAIL_GIVEBACK_MAX_PCT = 0.1
export const REAL_MOONSHOT_VOL_MULT = 20
export const REAL_MOONSHOT_MIN_GAIN = 0.3
export const REAL_MOONSHOT_MAX_GAIN = 3.0

// Moving-average windows for the trend gate (price > fast MA > slow MA).
export const REAL_TREND_FAST_WINDOW = 8
export const REAL_TREND_SLOW_WINDOW = 35

// Standard RSI(14) / MACD(12,26,9) periods. The thresholds applied to them
// are in LIVE_RULES.
export const RSI_PERIOD = 14
export const MACD_FAST_PERIOD = 12
export const MACD_SLOW_PERIOD = 26
export const MACD_SIGNAL_PERIOD = 9

// Kraken Pro's entry-tier taker fee (0.40%, under $50k 30-day volume),
// charged on both the entry and the exit of every trade, on top of
// slippage. The old cost model only charged ~0.12% per side, which made
// frequent trading look far cheaper than it is — anything tuned without
// this would just learn to overtrade.
export const TAKER_FEE = 0.004

// Every rule the tuner (scripts/tune.ts) searches over, in one object, so the
// live engine and every real-data backtest read the same values and a
// backtest can be run with a candidate set without touching globals.
export interface RuleParams {
  entryRegimeThreshold: number // marketFactor must exceed this to enter
  trendMinStreak: number // consecutive ticks of price > fast MA > slow MA
  rsiMin: number // no momentum below this
  rsiMax: number // already overextended above this
  requireMacd: boolean // MACD histogram must be positive
  stopLossVolMult: number // stop distance, in entry-time volatility units
  trailArmVolMult: number // profit needed before the trailing stop arms
  trailGivebackVolMult: number // how far below the peak the trail sits
}

export const LIVE_RULES: RuleParams = {
  entryRegimeThreshold: 0.18,
  trendMinStreak: 2,
  rsiMin: 40,
  rsiMax: 70,
  requireMacd: true,
  // ~2% stop / ~6% arm / ~2% giveback at a typical 0.7% hourly volatility —
  // the same exits the old clamps effectively forced, until the tuner
  // (scripts/tune.ts) picks better ones from real data.
  stopLossVolMult: 3,
  trailArmVolMult: 8,
  trailGivebackVolMult: 3,
}

// How strongly each agent's "value" reading reacts to the shared market
// factor — used both for the live agent sparklines and (for scout/
// sentiment/whalewatch/liquidity) the backtester's simplified signal proxy.
export const AGENT_BETA: Record<AgentId, number> = {
  scout: 0.3,
  sniper: 0.9,
  sentiment: 0.6,
  whalewatch: 0.5,
  liquidity: 0.2,
  risk: -0.4,
  exit: 0.7,
  treasury: 0.15,
}
