// PACKHUNT live engine. Trades are simulated (paper only, no order is ever
// placed), but every price is real, live Kraken market data — and the
// trading logic is the exact strategy backtest.ts replays, on the same
// timeframe, so a backtest result says something about what runs live.
//
// Three cadences:
//  - Kraken poll (~20s): refreshes prices for the whole roster (ticker bar)
//    and the liquid trading universe.
//  - Hourly close: reloads the universe's hourly candles, recomputes every
//    indicator with backtest.ts's own prepareBasket(), and makes the entry
//    decision exactly as simulateBasket() does at a candle close.
//  - Fast UI tick (250-800ms): agent flavor, meters, and exit checks
//    against the latest live price — stops and trails react between
//    hourly closes, which is stricter than the backtest (it only checks at
//    closes), never looser.

import type {
  ActionType,
  AgentId,
  AgentState,
  Candle,
  EventListener,
  KpiState,
  LogEntry,
  MarketStatus,
  Position,
  SimEvent,
  SimState,
  TickListener,
  TickerState,
  UniverseAssetState,
} from './types'
import { AGENT_IDS } from './lib/agents'
import { discoverKrakenAssets, fetchKrakenOHLC, fetchKrakenTicker, pickLiquidUniverse } from './lib/krakenData'
import type { KrakenAsset, KrakenTick } from './lib/krakenData'
import { loadPersistedState, savePersistedState } from './persistence'
import { clamp, choice, diffs, mean, randNormal, randRange, stdDev, uid } from './lib/math'
import { prepareBasket } from './backtest'
import type { PreparedBasket, RealBasketAsset } from './backtest'
import {
  AGENT_BETA,
  LIQUIDITY_DEPTH_USD,
  LIVE_RULES,
  MAX_ENTRIES_PER_SESSION,
  MAX_POSITIONS,
  MAX_SESSION_DRAWDOWN_PCT,
  MIN_SIGNAL_THRESHOLD,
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
  REAL_VOL_FLOOR,
  RISK_VETO_CHANCE,
  SEED_EQUITY,
  SESSION_LENGTH_HOURS,
  TAKER_FEE,
} from './tuning'

// ---------- tunables ----------
const MIN_TICK_MS = 250
const MAX_TICK_MS = 800
const CANDLE_COUNT = 24
const SPARKLINE_LEN = 30
const EQUITY_SERIES_LEN = 60
const LOG_MAX = 60
const POLL_INTERVAL_MS = 20_000 // see krakenData.ts's ponytail note on Kraken's public rate-limit budget
const HOUR = 3_600_000
const UNIVERSE_SIZE = 16 // same breadth the tuner validates on (scripts/tune.ts)
const HISTORY_DAYS = 30 // Kraken serves at most 720 hourly candles
const OHLC_SPACING_MS = 1_100 // ~1 public call/sec keeps the history refresh inside Kraken's rate limit
const CLOSE_GRACE_MS = 20_000 // let Kraken finalize the candle before reading it

const ACTIONS_BY_AGENT: Record<AgentId, ActionType[]> = {
  scout: ['ROUTE', 'QUOTE'],
  sniper: ['BUY'],
  sentiment: ['QUOTE'],
  whalewatch: ['ROUTE', 'QUOTE'],
  liquidity: ['ROUTE'],
  risk: ['HEDGE'],
  exit: ['SELL'],
  treasury: ['FILL'],
}

const REASONS_BY_AGENT: Record<AgentId, string[]> = {
  scout: [
    'new 24h volume leader detected',
    'order book depth increased sharply',
    'spread tightened on watchlist pair',
    'listing re-scanned for signal',
  ],
  sniper: [
    'momentum confirmed',
    'entry signal triggered',
    'breakout above resistance',
    'volume spike on entry candle',
  ],
  sentiment: [
    'volatility regime turning bullish',
    'momentum broadening across the book',
    'trend confirmation strengthening',
    'market breadth improving',
  ],
  whalewatch: [
    'large order flow accumulating',
    'order book imbalance shifting bid-side',
    'block trade detected on the tape',
    'resting size building at the bid',
  ],
  liquidity: [
    'order book depth healthy',
    'slippage tolerance adjusted',
    'thin book — reducing size',
    'spread widened — re-checking',
  ],
  risk: [
    'volatility spike flagged',
    'abnormal spread detected',
    'drawdown check passed',
    'position exposure verified',
  ],
  exit: [
    'take-profit target hit',
    'stop-loss triggered',
    'trailing stop executed',
    'momentum fading — closing',
  ],
  treasury: [
    'settlement batch processed',
    'balances reconciled',
    'fee reserve topped up',
    'profit swept to treasury',
  ],
}

const RISK_FLAG_REASON = 'volatility risk flagged — exited'
const RISK_VETO_REASON = 'entry blocked — risk desk vetoed'
const KILL_SWITCH_REASON = 'entry blocked — session kill-switch tripped'
const TICKET_CEILING_REASON = 'entry blocked — session ticket ceiling reached'

const STATUS_WEIGHTS: Record<AgentId, Partial<Record<AgentState['status'], number>>> = {
  scout: { SCANNING: 5, EXECUTING: 2, STANDBY: 2, IDLE: 1 },
  sniper: { EXECUTING: 3, SCANNING: 3, STANDBY: 3, IDLE: 1 },
  sentiment: { SCANNING: 5, EXECUTING: 2, STANDBY: 2 },
  whalewatch: { SCANNING: 4, GUARDING: 2, STANDBY: 2, EXECUTING: 1 },
  liquidity: { SCANNING: 4, STANDBY: 3, EXECUTING: 1, GUARDING: 1 },
  risk: { GUARDING: 5, SCANNING: 3, EXECUTING: 1, STANDBY: 1 },
  exit: { STANDBY: 4, EXECUTING: 3, SCANNING: 2, IDLE: 1 },
  treasury: { STANDBY: 4, IDLE: 3, EXECUTING: 2 },
}

// ---------- math helpers ----------
// clamp/randRange/randNormal/choice/mean/stdDev/diffs/uid now live in
// ./lib/math so the backtester (backtest.ts) shares the exact same
// implementations — see the import at the top of this file.

function weightedStatus(weights: Partial<Record<AgentState['status'], number>>): AgentState['status'] {
  const entries = Object.entries(weights) as [AgentState['status'], number][]
  const total = entries.reduce((s, [, w]) => s + w, 0)
  let r = Math.random() * total
  for (const [status, w] of entries) {
    r -= w
    if (r <= 0) return status
  }
  return entries[0][0]
}

function pushCapped(arr: number[], value: number, cap: number): number[] {
  const next = arr.length >= cap ? arr.slice(arr.length - cap + 1) : arr.slice()
  next.push(value)
  return next
}

// ---------- internal mutable engine state ----------
interface EngineTicker {
  symbol: string
  basePrice: number
  pct: number
  hasRealData: boolean
}

interface EngineAgent {
  id: AgentId
  status: AgentState['status']
  ticksInState: number
  value: number
  sparkline: number[]
}

interface EnginePosition {
  id: string
  token: string
  entryPrice: number
  peakPrice: number
  units: number
  notional: number
  entryVol: number // hourly volatility at entry — exits are sized off this
  openedAtCycle: number
  openedAt: number
}

// Exit distances for a position, from its entry-time hourly volatility.
function exitLevels(entryVol: number) {
  return {
    stopPct: clamp(entryVol * LIVE_RULES.stopLossVolMult, REAL_STOP_LOSS_MIN_PCT, REAL_STOP_LOSS_MAX_PCT),
    armPct: clamp(entryVol * LIVE_RULES.trailArmVolMult, REAL_TRAIL_ARM_MIN_PCT, REAL_TRAIL_ARM_MAX_PCT),
    givePct: clamp(entryVol * LIVE_RULES.trailGivebackVolMult, REAL_TRAIL_GIVEBACK_MIN_PCT, REAL_TRAIL_GIVEBACK_MAX_PCT),
    moonMult: 1 + clamp(entryVol * REAL_MOONSHOT_VOL_MULT, REAL_MOONSHOT_MIN_GAIN, REAL_MOONSHOT_MAX_GAIN),
  }
}

function nextHourClose(now: number): number {
  return Math.floor(now / HOUR) * HOUR + HOUR + CLOSE_GRACE_MS
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

class SwarmEngine {
  private cycle = 0
  private sessionStart = Date.now()
  private marketFactor = 0

  private tickers: EngineTicker[] = []
  private assets: KrakenAsset[] = []
  private universe: KrakenAsset[] = []
  private prep: PreparedBasket | null = null
  private nextDecisionAt = nextHourClose(Date.now())
  private lastDecision = 'loading hourly history…'
  private status: MarketStatus = 'connecting'
  private statusDetail: string | undefined
  private started = false
  private lastTickAt = Date.now()

  private agents: Record<AgentId, EngineAgent> = Object.fromEntries(
    AGENT_IDS.map((id) => [
      id,
      {
        id,
        status: 'STANDBY' as const,
        ticksInState: 0,
        value: randRange(-4, 4),
        sparkline: Array.from({ length: SPARKLINE_LEN }, () => randRange(-3, 3)),
      },
    ]),
  ) as Record<AgentId, EngineAgent>

  private equity = SEED_EQUITY
  private equitySeries: number[] = Array.from({ length: EQUITY_SERIES_LEN }, () => SEED_EQUITY)
  private pnlSeries: number[] = Array.from({ length: EQUITY_SERIES_LEN }, () => 0)
  private hitRateSeries: number[] = Array.from({ length: EQUITY_SERIES_LEN }, () => 50)
  private allTimeHighEquity = SEED_EQUITY
  private volume24h = 0
  private fills = 0
  private wins = 0
  private losses = 0
  private resolvedCount = 0

  private candles: Candle[] = []
  private candleVolumeBase = 0 // volume24h at the start of the current hourly candle
  private movingAverage: number[] = []

  private openPositions: EnginePosition[] = []

  private log: LogEntry[] = []
  private armLoad = 40
  private gripTorque = 55
  private alignment = 62

  private timeoutId: ReturnType<typeof setTimeout> | null = null
  private pollTimer: ReturnType<typeof setTimeout> | null = null
  private hourTimer: ReturnType<typeof setTimeout> | null = null
  private tickListeners = new Set<TickListener>()
  private eventListeners = new Set<EventListener>()

  private lastPersistAt = 0
  private unloadListenersAttached = false

  // Session-level risk containment (see tuning.ts): a hard cap on new
  // entries per rolling real-time session, plus a circuit breaker that
  // halts new entries once the session's own drawdown gets too deep.
  private sessionStartAt = Date.now()
  private sessionStartEquity = SEED_EQUITY
  private sessionEntries = 0

  constructor() {
    if (!this.hydrateFromStorage()) this.seedCandles()
  }

  // Restores equity, positions, the trade log and balance history from this
  // browser's localStorage (see persistence.ts) so a reload doesn't wipe a
  // session. Prices and indicators re-resolve from Kraken instead.
  private hydrateFromStorage(): boolean {
    const saved = loadPersistedState()
    if (!saved) return false
    this.cycle = saved.cycle
    this.equity = saved.equity
    this.equitySeries = saved.equitySeries
    this.pnlSeries = saved.pnlSeries
    this.hitRateSeries = saved.hitRateSeries
    this.allTimeHighEquity = saved.allTimeHighEquity
    this.volume24h = saved.volume24h
    this.candleVolumeBase = saved.volume24h
    this.fills = saved.fills
    this.wins = saved.wins
    this.losses = saved.losses
    this.resolvedCount = saved.resolvedCount
    this.log = saved.log
    this.openPositions = saved.openPositions.map((p) => ({ ...p, entryVol: p.entryVol ?? REAL_VOL_FLOOR }))
    this.candles = saved.candles
    this.movingAverage = saved.movingAverage
    return true
  }

  private persistNow() {
    savePersistedState({
      cycle: this.cycle,
      equity: this.equity,
      equitySeries: this.equitySeries,
      pnlSeries: this.pnlSeries,
      hitRateSeries: this.hitRateSeries,
      allTimeHighEquity: this.allTimeHighEquity,
      volume24h: this.volume24h,
      fills: this.fills,
      wins: this.wins,
      losses: this.losses,
      resolvedCount: this.resolvedCount,
      log: this.log,
      openPositions: this.openPositions,
      candles: this.candles,
      movingAverage: this.movingAverage,
    })
  }

  // Throttled — the tick loop runs 1-4x/second and the saved state only needs
  // to survive an accidental reload.
  private maybePersist() {
    const now = Date.now()
    if (now - this.lastPersistAt < 4000) return
    this.lastPersistAt = now
    this.persistNow()
  }

  private seedCandles() {
    const now = Date.now()
    const hourStart = Math.floor(now / HOUR) * HOUR
    for (let i = CANDLE_COUNT - 1; i >= 0; i--) {
      this.candles.push({ time: hourStart - i * HOUR, open: this.equity, high: this.equity, low: this.equity, close: this.equity, volume: 0 })
    }
    this.recomputeMovingAverage()
  }

  private recomputeMovingAverage() {
    const period = 5
    this.movingAverage = this.candles.map((_, idx) => {
      const start = Math.max(0, idx - period + 1)
      return mean(this.candles.slice(start, idx + 1).map((c) => c.close))
    })
  }

  start(onTick: TickListener, onEvent?: EventListener) {
    this.tickListeners.add(onTick)
    if (onEvent) this.eventListeners.add(onEvent)
    if (!this.timeoutId) this.scheduleNext()
    if (!this.started) {
      this.started = true
      this.bootstrap()
    }

    if (!this.unloadListenersAttached && typeof window !== 'undefined') {
      this.unloadListenersAttached = true
      const flush = () => this.persistNow()
      window.addEventListener('pagehide', flush)
      window.addEventListener('beforeunload', flush)
    }

    onTick(this.snapshot())
    return () => {
      this.tickListeners.delete(onTick)
      if (onEvent) this.eventListeners.delete(onEvent)
    }
  }

  stop() {
    for (const t of [this.timeoutId, this.pollTimer, this.hourTimer]) if (t) clearTimeout(t)
    this.timeoutId = this.pollTimer = this.hourTimer = null
  }

  // ---------- market data ----------

  // Discover the roster, take one price/volume snapshot, pick the liquid
  // universe from it, load its hourly history, then hand over to the
  // recurring poll and the hourly decision loop.
  private async bootstrap() {
    try {
      this.assets = await discoverKrakenAssets()
      if (this.assets.length === 0) throw new Error('no tradable pairs discovered on Kraken')
      this.tickers = this.assets.map((a) => ({ symbol: a.label, basePrice: 1, pct: 0, hasRealData: false }))
      const ticks = await this.pollOnce()
      this.universe = pickLiquidUniverse(this.assets, ticks, UNIVERSE_SIZE)
      this.pollTimer = setTimeout(() => this.poll(), POLL_INTERVAL_MS)
      await this.refreshHistory()
      this.lastDecision = `ready — first decision at the next hourly close`
    } catch (e) {
      this.status = 'error'
      this.statusDetail = e instanceof Error ? e.message : 'Kraken bootstrap failed'
      this.pollTimer = setTimeout(() => this.bootstrap(), POLL_INTERVAL_MS)
      return
    }
    this.scheduleHourly()
  }

  private async pollOnce(): Promise<Record<string, KrakenTick>> {
    const ticks = await fetchKrakenTicker(this.assets)
    const resolved = Object.keys(ticks).length
    if (resolved === this.assets.length) {
      this.status = 'live'
      this.statusDetail = undefined
    } else if (resolved > 0) {
      this.status = 'degraded'
      this.statusDetail = `${resolved}/${this.assets.length} pairs resolved`
    } else {
      this.status = 'error'
      this.statusDetail = 'no pairs resolved — check network/CORS'
    }
    for (const t of this.tickers) {
      const real = ticks[t.symbol]
      if (!real) continue
      t.basePrice = real.price
      t.pct = real.changePct
      t.hasRealData = true
    }
    return ticks
  }

  private async poll() {
    try {
      await this.pollOnce()
    } catch (e) {
      this.status = 'error'
      this.statusDetail = e instanceof Error ? e.message : 'Kraken poll failed'
    }
    this.pollTimer = setTimeout(() => this.poll(), POLL_INTERVAL_MS)
  }

  // Reloads the universe's closed hourly candles and recomputes every
  // indicator with the backtest's own prepareBasket().
  private async refreshHistory() {
    const history: RealBasketAsset[] = []
    for (const a of this.universe) {
      try {
        const { candles } = await fetchKrakenOHLC(a.pairKey, '1h', HISTORY_DAYS)
        history.push({ label: a.label, candles }) // fetchKrakenOHLC returns closed candles only
      } catch {
        // one pair failing just leaves it out of this hour's basket
      }
      await sleep(OHLC_SPACING_MS)
    }
    this.prep = prepareBasket(history, HOUR)
    this.marketFactor = this.prep.marketFactor[this.prep.ticks - 1]
  }

  private scheduleHourly() {
    this.nextDecisionAt = nextHourClose(Date.now())
    this.hourTimer = setTimeout(() => this.onHourClose(), this.nextDecisionAt - Date.now())
  }

  private async onHourClose() {
    try {
      await this.refreshHistory()
      this.decideEntry()
    } catch (e) {
      this.lastDecision = `skipped — ${e instanceof Error ? e.message : 'history refresh failed'}`
    }
    this.scheduleHourly()
  }

  // ---------- trading ----------

  // The entry decision at an hourly close — the same steps, in the same
  // order, with the same probabilities as simulateBasket() in backtest.ts.
  private decideEntry() {
    const prep = this.prep
    if (!prep) return
    const i = prep.ticks - 1
    const say = (reason: string, token = '—') => {
      this.lastDecision = reason
      this.pushLog({ agentId: 'sniper', action: 'BUY', token, pnl: null, reason })
    }

    if (this.openPositions.length >= MAX_POSITIONS) return say('hold — max positions open')
    if (Math.random() >= REAL_ENTRY_ATTEMPT_CHANCE_PER_HOUR) return say('hold — no entry attempt this hour')
    if (prep.marketFactor[i] <= LIVE_RULES.entryRegimeThreshold) {
      return say(`hold — regime ${prep.marketFactor[i].toFixed(2)} below ${LIVE_RULES.entryRegimeThreshold}`)
    }
    if (this.equity <= this.sessionStartEquity * (1 - MAX_SESSION_DRAWDOWN_PCT / 100)) return say(KILL_SWITCH_REASON)
    if (this.sessionEntries >= MAX_ENTRIES_PER_SESSION) return say(TICKET_CEILING_REASON)
    if (Math.random() < 0.5 * RISK_VETO_CHANCE) return say(RISK_VETO_REASON)
    if (prep.signal[i] <= MIN_SIGNAL_THRESHOLD) return say('hold — desk signal not positive')

    const candidates = prep.labels.map((_, a) => a).filter((a) => this.eligible(prep, a, i))
    if (candidates.length === 0) return say('hold — no asset passes trend + RSI + MACD')

    const a = choice(candidates)
    const token = prep.labels[a]
    const price = this.priceFor(token)
    const sizeFrac = clamp(0.03 + prep.signal[i] * 0.006, 0.015, 0.12)
    const notional = this.equity * sizeFrac
    const entryPrice = price * (1 + this.slippageFor(notional))
    this.openPositions.push({
      id: uid(),
      token,
      entryPrice,
      peakPrice: entryPrice,
      units: notional / entryPrice,
      notional,
      entryVol: prep.vol[a][i],
      openedAtCycle: this.cycle,
      openedAt: Date.now(),
    })
    this.fills += 1
    this.sessionEntries += 1
    this.volume24h += notional
    say(`BUY — trend ${prep.trendStreak[a][i]}h, RSI ${prep.rsi[a][i].toFixed(0)}, MACD +`, token)
  }

  private eligible(prep: PreparedBasket, a: number, i: number): boolean {
    const token = prep.labels[a]
    return (
      !this.openPositions.some((p) => p.token === token) &&
      prep.trendStreak[a][i] >= LIVE_RULES.trendMinStreak &&
      prep.rsi[a][i] >= LIVE_RULES.rsiMin &&
      prep.rsi[a][i] <= LIVE_RULES.rsiMax &&
      (!LIVE_RULES.requireMacd || prep.macdHist[a][i] > 0)
    )
  }

  private scheduleNext() {
    const delay = randRange(MIN_TICK_MS, MAX_TICK_MS)
    this.timeoutId = setTimeout(() => {
      this.tick()
      this.scheduleNext()
    }, delay)
  }

  private emit(event: SimEvent) {
    this.eventListeners.forEach((l) => l(event))
  }

  private tick() {
    this.cycle += 1
    const now = Date.now()
    const hourFraction = (now - this.lastTickAt) / HOUR
    this.lastTickAt = now

    if (now - this.sessionStartAt >= SESSION_LENGTH_HOURS * HOUR) {
      this.sessionStartAt = now
      this.sessionStartEquity = this.equity
      this.sessionEntries = 0
    }

    this.tickAgentsAndLog()
    this.tickPositions(hourFraction)
    this.tickEquity()
    this.tickCandle()
    this.tickMeters()
    this.maybePersist()
    this.pushOut()
  }

  private tickAgentsAndLog() {
    for (const id of AGENT_IDS) {
      const agent = this.agents[id]
      agent.ticksInState += 1

      if (agent.ticksInState >= 4 && Math.random() < 0.18) {
        const next = weightedStatus(STATUS_WEIGHTS[id])
        if (next !== agent.status) {
          agent.status = next
          agent.ticksInState = 0
          if (next === 'EXECUTING') this.emit({ type: 'agentExecuting', agentId: id })
        }
      }

      const drift = AGENT_BETA[id] * this.marketFactor * 0.8 + randNormal() * 0.7
      agent.value = clamp(agent.value + drift - agent.value * 0.05, -40, 40)
      agent.sparkline = pushCapped(agent.sparkline, agent.value, SPARKLINE_LEN)

      // SNIPER and EXIT log only their real decisions (decideEntry/closePosition).
      if (id === 'sniper' || id === 'exit') continue

      const activeChance = agent.status === 'EXECUTING' ? 0.55 : agent.status === 'SCANNING' ? 0.2 : agent.status === 'GUARDING' ? 0.15 : 0.05
      if (Math.random() < activeChance * 0.25) this.appendLogEntry(id)
    }
  }

  private priceFor(symbol: string): number {
    const t = this.tickers.find((x) => x.symbol === symbol)
    return t ? t.basePrice : 1
  }

  private slippageFor(notional: number): number {
    return clamp(0.0012 + notional / LIQUIDITY_DEPTH_USD, 0.0002, 0.08)
  }

  private pushLog(entry: Omit<LogEntry, 'id' | 'cycle' | 'timestamp'>) {
    const full: LogEntry = { id: uid(), cycle: this.cycle, timestamp: Date.now(), ...entry }
    this.log = [full, ...this.log].slice(0, LOG_MAX)
  }

  // Flavor only: narration, never trading. Equity, fills and volume come
  // exclusively from decideEntry()/closePosition().
  private appendLogEntry(agentId: AgentId) {
    const pool = this.universe.length > 0 ? this.universe : this.tickers.map((t) => ({ label: t.symbol }))
    const token = pool.length > 0 ? choice(pool).label : '—'
    this.pushLog({ agentId, action: choice(ACTIONS_BY_AGENT[agentId]), token, pnl: null, reason: choice(REASONS_BY_AGENT[agentId]) })
  }

  // EXIT: stop / trailing stop / moonshot cap, sized off each position's
  // entry-time hourly volatility. RISK: at the same per-hour rate as the
  // backtest, force-close the worst open position.
  private tickPositions(hourFraction: number) {
    const riskFlagChance = 1 - Math.pow(1 - REAL_RISK_FLAG_CHANCE_PER_HOUR, Math.max(hourFraction, 0))
    if (this.openPositions.length > 0 && Math.random() < riskFlagChance) {
      let worstIdx = 0
      let worstPnl = Infinity
      this.openPositions.forEach((p, i) => {
        const pnl = (this.priceFor(p.token) - p.entryPrice) * p.units
        if (pnl < worstPnl) {
          worstPnl = pnl
          worstIdx = i
        }
      })
      const [closed] = this.openPositions.splice(worstIdx, 1)
      this.closePosition(closed, 'risk', 'HEDGE', RISK_FLAG_REASON)
      this.emit({ type: 'riskFlag', agentId: 'risk' })
    }

    for (let i = this.openPositions.length - 1; i >= 0; i--) {
      const p = this.openPositions[i]
      const current = this.priceFor(p.token)
      p.peakPrice = Math.max(p.peakPrice, current)

      const { stopPct, armPct, givePct, moonMult } = exitLevels(p.entryVol)

      let reason: string | null = null
      if (current <= p.entryPrice * (1 - stopPct)) reason = 'stop-loss triggered'
      else if (current >= p.entryPrice * moonMult) reason = 'take-profit target hit'
      else if (current > p.entryPrice * (1 + armPct) && current <= p.peakPrice * (1 - givePct)) reason = 'trailing stop executed'

      if (reason) {
        this.openPositions.splice(i, 1)
        this.closePosition(p, 'exit', 'SELL', reason)
      }
    }
  }

  private closePosition(p: EnginePosition, agentId: AgentId, action: ActionType, reason: string) {
    const current = this.priceFor(p.token)
    const exitPrice = current * (1 - this.slippageFor(p.units * current))
    const pnl = (exitPrice - p.entryPrice) * p.units - TAKER_FEE * (p.notional + p.units * exitPrice)

    this.equity += pnl
    if (pnl > 0) {
      this.wins += 1
      this.emit({ type: 'profit', agentId, pnl })
    } else {
      this.losses += 1
      if (pnl < 0) this.emit({ type: 'loss', agentId, pnl })
    }
    this.resolvedCount += 1
    this.fills += 1
    this.volume24h += p.units * exitPrice
    this.pushLog({ agentId, action, token: p.token, pnl, reason })
  }

  private tickEquity() {
    // NET EQUITY is realized cash only (closePosition() is the only place
    // that moves it); unrealized P&L is shown separately per position.
    if (this.equity > this.allTimeHighEquity) {
      this.allTimeHighEquity = this.equity
      this.emit({ type: 'ath', equity: this.equity })
    }
    this.equitySeries = pushCapped(this.equitySeries, this.equity, EQUITY_SERIES_LEN)
    this.pnlSeries = pushCapped(this.pnlSeries, this.equity - SEED_EQUITY, EQUITY_SERIES_LEN)
    const totalTrades = this.wins + this.losses
    this.hitRateSeries = pushCapped(this.hitRateSeries, totalTrades > 0 ? (this.wins / totalTrades) * 100 : 50, EQUITY_SERIES_LEN)
  }

  // One candle per real clock hour of NET EQUITY, volume = notional traded
  // that hour. Hours with the tab closed are filled flat.
  private tickCandle() {
    const close = this.equity
    const hourStart = Math.floor(Date.now() / HOUR) * HOUR
    let candles = this.candles
    let last = candles[candles.length - 1]
    while (last.time < hourStart) {
      last = { time: Math.min(hourStart, Math.floor(last.time / HOUR) * HOUR + HOUR), open: last.close, high: last.close, low: last.close, close: last.close, volume: 0 }
      candles = [...candles, last].slice(-CANDLE_COUNT)
      this.candleVolumeBase = this.volume24h
    }
    candles = [
      ...candles.slice(0, -1),
      { ...last, close, high: Math.max(last.high, close), low: Math.min(last.low, close), volume: this.volume24h - this.candleVolumeBase },
    ]
    this.candles = candles
    this.recomputeMovingAverage()
  }

  private tickMeters() {
    this.armLoad = clamp(this.armLoad + randNormal() * 3 + this.marketFactor * 2, 8, 96)
    this.gripTorque = clamp(this.gripTorque + randNormal() * 3 - this.marketFactor * 1.5, 8, 96)

    const totalTrades = this.wins + this.losses
    const hitRatePct = totalTrades > 0 ? (this.wins / totalTrades) * 100 : 50
    const riskDamp = this.agents.risk.status === 'GUARDING' ? -2 : 1
    const target = clamp(hitRatePct * 0.6 + (this.marketFactor + 1) * 20 + riskDamp * 3, 5, 98)
    this.alignment = clamp(this.alignment + (target - this.alignment) * 0.08 + randNormal() * 0.6, 0, 100)
  }

  private buildKpis(): KpiState {
    const totalPnl = this.equity - SEED_EQUITY
    const totalTrades = this.wins + this.losses
    const returns = diffs(this.equitySeries.slice(-21))
    return {
      netEquity: this.equity,
      netEquitySeries: this.equitySeries,
      seedEquity: SEED_EQUITY,
      totalPnl,
      totalPnlPct: (totalPnl / SEED_EQUITY) * 100,
      pnlSeries: this.pnlSeries,
      isAllTimeHigh: this.equity >= this.allTimeHighEquity,
      volume24h: this.volume24h,
      fills: this.fills,
      wins: this.wins,
      losses: this.losses,
      hitRatePct: totalTrades > 0 ? (this.wins / totalTrades) * 100 : 50,
      hitRateSeries: this.hitRateSeries,
      // Sharpe-like ratio on equity RETURNS, not on the cumulative level.
      sharpe: clamp(mean(returns) / (stdDev(returns) || 1), -3, 3),
    }
  }

  private buildPositions(): Position[] {
    return this.openPositions.map((p) => {
      const currentPrice = this.priceFor(p.token)
      const unrealizedPnl = (currentPrice - p.entryPrice) * p.units
      const { stopPct, armPct } = exitLevels(p.entryVol)
      const armPrice = p.entryPrice * (1 + armPct)
      return {
        id: p.id,
        token: p.token,
        entryPrice: p.entryPrice,
        currentPrice,
        units: p.units,
        notional: p.notional,
        unrealizedPnl,
        unrealizedPnlPct: (unrealizedPnl / p.notional) * 100,
        stopPrice: p.entryPrice * (1 - stopPct),
        armPrice,
        trailArmed: p.peakPrice > armPrice,
        openedAtCycle: p.openedAtCycle,
        openedAt: p.openedAt,
      }
    })
  }

  private buildUniverse(): UniverseAssetState[] {
    const prep = this.prep
    if (!prep) return []
    const i = prep.ticks - 1
    return prep.labels.map((symbol, a) => {
      const t = this.tickers.find((x) => x.symbol === symbol)
      return {
        symbol,
        price: t?.basePrice ?? prep.price[a][i],
        // Real 24h change: live price vs the hourly close 24h ago (Kraken's
        // ticker only offers "since 00:00 UTC").
        changePct: i >= 24 ? (((t?.basePrice ?? prep.price[a][i]) / prep.price[a][i - 23] - 1) * 100) : (t?.pct ?? 0),
        rsi: prep.rsi[a][i],
        macdHist: prep.macdHist[a][i],
        trendStreak: prep.trendStreak[a][i],
        eligible: this.eligible(prep, a, i),
        held: this.openPositions.some((p) => p.token === symbol),
      }
    })
  }

  private snapshot(): SimState {
    const tickers: TickerState[] = this.tickers.map((t) => ({
      symbol: t.symbol,
      price: t.basePrice,
      changePct: t.pct,
      direction: t.pct >= 0 ? 1 : -1,
      hasRealData: t.hasRealData,
    }))

    const agents = Object.fromEntries(
      AGENT_IDS.map((id) => {
        const a = this.agents[id]
        return [
          id,
          {
            id,
            status: a.status,
            value: a.value,
            sparkline: a.sparkline,
            justExecuted: a.status === 'EXECUTING' && a.ticksInState === 0,
          } satisfies AgentState,
        ]
      }),
    ) as Record<AgentId, AgentState>

    const prep = this.prep
    return {
      cycle: this.cycle,
      sessionStart: this.sessionStart,
      marketStatus: this.status,
      marketStatusDetail: this.statusDetail,
      regime: {
        ready: prep !== null,
        marketFactor: this.marketFactor,
        threshold: LIVE_RULES.entryRegimeThreshold,
        signal: prep ? prep.signal[prep.ticks - 1] : 0,
        nextDecisionAt: this.nextDecisionAt,
        lastDecision: this.lastDecision,
      },
      universe: this.buildUniverse(),
      tickers,
      agents,
      candles: this.candles,
      movingAverage: this.movingAverage,
      kpis: this.buildKpis(),
      positions: this.buildPositions(),
      log: this.log,
      resolvedCount: this.resolvedCount,
      armLoad: this.armLoad,
      gripTorque: this.gripTorque,
      alignment: this.alignment,
      riskSession: {
        entriesUsed: this.sessionEntries,
        entryLimit: MAX_ENTRIES_PER_SESSION,
        killSwitchActive: this.equity <= this.sessionStartEquity * (1 - MAX_SESSION_DRAWDOWN_PCT / 100),
        resetsAt: this.sessionStartAt + SESSION_LENGTH_HOURS * HOUR,
      },
    }
  }

  private pushOut() {
    const state = this.snapshot()
    this.tickListeners.forEach((l) => l(state))
  }
}

export const swarmEngine = new SwarmEngine()
