// Every trading rule in one place. The live engine (simulation.ts) and the
// replay (strategy.ts) both read these, so they can never drift apart.
//
// Strategy: "second wind". Skip the launch, look at pump.fun coins that
// survived it: graduated to PumpSwap, well off their high, waking up on
// volume. The numbers are a starting hypothesis, not a proven edge; the
// forward exam below is what decides.

export const SEED_EQUITY = 5000

export const RULES = {
  // Which coins are looked at
  minAgeH: 24,
  maxAgeH: 30 * 24,
  minLiquidityUsd: 50_000,
  minVolume24hUsd: 100_000,

  // Contract gate (RugCheck)
  maxCreatorPct: 5,
  maxTop10Pct: 30,
  minLpLockedPct: 95,

  // Entry, judged on closed 1h candles
  highWindowH: 168,
  minPullbackPct: 30,
  maxPullbackPct: 60,
  breakoutBars: 6,
  volumeBars: 24,
  minVolumeX: 2,
  maxBtcDropPct: 3,
  entryWindowMs: 15 * 60_000, // a signal older than this is stale
  maxDriftPct: 10, // live price further than this from the signal close: late, or a bad quote

  // Exit, first one to hit wins
  hardStopPct: 40, // live price
  closeStopPct: 25, // 1h close
  liquidityDropPct: 30, // against the best reading of the last hour
  halfOffPct: 50, // sell half here
  trailPct: 30, // the other half: under the best 1h close since entry
  maxHoldH: 48,

  // Size and containment
  // Two open pump.fun coins fall together, so size them as one 10% bet. Ten
  // average losses in a row then cost about 14%, and the smaller order moves
  // the price half as much.
  ticketPct: 5, // of equity
  maxPoolPct: 1, // ticket never above this share of the pool's liquidity
  maxOpen: 2,
  dayStopPct: 10,
  weekStopPct: 20,
  lossStreak: 4,
  lossPauseH: 24,
  halfSizeTrades: 10, // after a loss streak

  // Forward exam
  // Rules without any edge show a profit after 30 trades about 3 times in 10.
  // At a t-statistic of 3 that falls under 1%, even when checked after every trade.
  examTrades: 30, // at least
  examT: 3,
} as const

// PumpSwap's fee falls from 1.25% to 0.30% per side as market cap grows.
// ponytail: always charges the most expensive tier. Upgrade path: the real
// tier per coin, from its market cap in SOL.
export const POOL_FEE = 0.0125
export const SLIPPAGE = 0.005 // network fees and price movement between quote and fill, per side
