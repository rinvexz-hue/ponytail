// Shared, framework-agnostic types for the PACKHUNT dashboard.
// simulation.ts depends only on this file — no React/UI imports here,
// so the mock engine can later be swapped for a real data feed.

export type AgentId =
  | 'scout'
  | 'sniper'
  | 'sentiment'
  | 'whalewatch'
  | 'liquidity'
  | 'risk'
  | 'exit'
  | 'treasury'

export type AgentStatus = 'EXECUTING' | 'STANDBY' | 'IDLE' | 'SCANNING' | 'GUARDING'

export type ActionType = 'BUY' | 'SELL' | 'ROUTE' | 'FILL' | 'QUOTE' | 'HEDGE'

export interface AgentMeta {
  id: AgentId
  name: string
  role: string
  color: string
  glow: string
}

export interface AgentState {
  id: AgentId
  status: AgentStatus
  value: number // signed % — this agent's live edge/contribution
  sparkline: number[] // rolling buffer, last ~30 ticks
  justExecuted: boolean // true for the tick the agent entered EXECUTING
}

export interface TickerState {
  symbol: string
  price: number
  changePct: number
  direction: 1 | -1
  hasRealData: boolean
}

export type MarketStatus = 'connecting' | 'live' | 'degraded' | 'error'

export interface Candle {
  time: number
  open: number
  high: number
  low: number
  close: number
  volume: number
}

export interface LogEntry {
  id: string
  cycle: number
  timestamp: number
  agentId: AgentId
  action: ActionType
  token: string
  pnl: number | null
  reason: string
}

export interface Position {
  id: string
  token: string
  entryPrice: number
  currentPrice: number
  units: number
  notional: number
  unrealizedPnl: number
  unrealizedPnlPct: number
  stopPrice: number // exit if price falls here
  armPrice: number // trailing stop arms once price clears this
  trailArmed: boolean
  openedAtCycle: number
  openedAt: number
}

export interface KpiState {
  netEquity: number
  netEquitySeries: number[]
  seedEquity: number
  totalPnl: number
  totalPnlPct: number
  pnlSeries: number[]
  isAllTimeHigh: boolean
  volume24h: number
  fills: number
  wins: number
  losses: number
  hitRatePct: number
  hitRateSeries: number[]
  sharpe: number
}

// Session-level risk containment status (see tuning.ts) — a hard cap on
// new entries per rolling session plus a drawdown circuit breaker,
// independent of any individual trade's signal quality.
export interface RiskSessionState {
  entriesUsed: number
  entryLimit: number
  killSwitchActive: boolean
  resetsAt: number
}

// One asset in the liquid trading universe, with the hourly indicators the
// entry gate reads (as of the last closed hourly candle).
export interface UniverseAssetState {
  symbol: string
  price: number
  changePct: number
  rsi: number
  macdHist: number
  trendStreak: number
  eligible: boolean // passes trend + RSI + MACD right now
  held: boolean
}

// The shared entry gate: hourly decisions only fire when marketFactor
// clears the threshold and the composite signal is positive.
export interface RegimeState {
  ready: boolean // hourly history loaded and indicators computed
  marketFactor: number
  threshold: number
  signal: number
  nextDecisionAt: number // ms epoch of the next hourly close
  lastDecision: string // plain-language outcome of the last hourly decision
}

export interface SimState {
  cycle: number
  sessionStart: number
  marketStatus: MarketStatus
  marketStatusDetail?: string
  regime: RegimeState
  universe: UniverseAssetState[]
  tickers: TickerState[]
  agents: Record<AgentId, AgentState>
  candles: Candle[]
  movingAverage: number[]
  kpis: KpiState
  positions: Position[]
  log: LogEntry[]
  resolvedCount: number
  armLoad: number
  gripTorque: number
  alignment: number
  riskSession: RiskSessionState
}

export type SimEvent =
  | { type: 'profit'; agentId: AgentId; pnl: number }
  | { type: 'loss'; agentId: AgentId; pnl: number }
  | { type: 'ath'; equity: number }
  | { type: 'riskFlag'; agentId: AgentId }
  | { type: 'agentExecuting'; agentId: AgentId }

export type TickListener = (state: SimState) => void
export type EventListener = (event: SimEvent) => void
