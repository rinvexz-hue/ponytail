// Shared, framework-agnostic types for the PACKHUNT dashboard.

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

export type ActionType = 'BUY' | 'SELL' | 'SCAN' | 'CHECK' | 'SKIP'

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
  value: number // a real reading, in %; what it measures is in AGENT_DESCRIPTIONS
  sparkline: number[] // the last ~30 readings
  justExecuted: boolean // true for the tick the agent entered EXECUTING
}

export interface TickerState {
  mint: string
  symbol: string
  price: number
  changePct: number // 24h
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
  timestamp: number
  agentId: AgentId
  action: ActionType
  token: string
  pnl: number | null
  reason: string
}

export interface Position {
  mint: string
  token: string
  entryPrice: number
  currentPrice: number | null // null until the pool has been quoted
  quoteAgeMs: number | null
  notional: number // USD still in the trade
  unrealizedPnl: number // what selling now would leave, after fees and price impact
  unrealizedPnlPct: number
  stopPrice: number
  halfPrice: number // half is sold here
  halfSold: boolean
  closesAt: number // time limit
}

export interface KpiState {
  netEquity: number
  netEquitySeries: number[] // after each closed trade
  seedEquity: number
  totalPnl: number
  totalPnlPct: number
  pnlSeries: number[]
  volume: number
  fills: number
}

// The forward test: what the rules did on coins they had not seen yet.
export interface ExamStats {
  n: number
  needed: number | null // trades needed for a verdict at the current pace; null when it isn't heading for a pass
  passed: boolean
  wins: number
  avgPct: number // average P&L per trade, % of the ticket, after costs
  avgWithoutBestPct: number
  marginPct: number // the true average sits within avgPct ± this, 95% sure
  breakEvenPct: number | null // win rate at which these wins and losses cancel out
  profitFactor: number
  tStat: number
}

export interface RiskState {
  blocked: string | null // why no new entries are allowed
  halfSize: boolean
  open: number
  maxOpen: number
  exposurePct: number // share of equity in open trades
  dayStopUsedPct: number // how much of the 24h loss limit is gone
}

export type ContractState = 'pending' | 'clean' | 'refused' | 'unread'

// One pump.fun coin that passed the age, pool and volume rules.
export interface ScopeCoin {
  mint: string
  symbol: string
  price: number | null
  changeH1: number
  liquidity: number
  ageH: number
  contract: ContractState
  contractProblems: string[]
  candleProblem: string | null // why there is no signal to show
  // From the last closed candle; null until candles are read
  signal: {
    pullbackPct: number
    pullbackOk: boolean
    toBreakoutPct: number // how far the close was from the breakout level (positive = above it)
    breakoutOk: boolean
    volumeX: number
    volumeOk: boolean
    closedAt: number
  } | null
  passed: number // of the 4 checks: contract, pullback, breakout, volume
  held: boolean
}

export interface ScanState {
  ready: boolean // the first full round is done
  nextCloseAt: number
  lastDecision: string
  progress: { done: number; total: number } | null // candles being read
  btcChange: number | null // BTC over the last closed hour, %
  funnel: { label: string; count: number }[]
}

export interface SimState {
  sessionStart: number
  marketStatus: MarketStatus
  marketStatusDetail?: string
  scan: ScanState
  scope: ScopeCoin[]
  tickers: TickerState[]
  agents: Record<AgentId, AgentState>
  candles: Candle[]
  movingAverage: number[]
  kpis: KpiState
  exam: ExamStats
  positions: Position[]
  log: LogEntry[]
  risk: RiskState
}

export type SimEvent =
  | { type: 'profit'; agentId: AgentId; pnl: number }
  | { type: 'loss'; agentId: AgentId; pnl: number }
  | { type: 'ath'; equity: number }
  | { type: 'riskFlag'; agentId: AgentId }

export type TickListener = (state: SimState) => void
export type EventListener = (event: SimEvent) => void
