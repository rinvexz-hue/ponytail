import type { AgentId, AgentMeta } from '../types'

export const AGENT_IDS: AgentId[] = [
  'scout',
  'sniper',
  'sentiment',
  'whalewatch',
  'liquidity',
  'risk',
  'exit',
  'treasury',
]

export const AGENT_META: Record<AgentId, AgentMeta> = {
  scout: {
    id: 'scout',
    name: 'SCOUT',
    role: 'Pool Scanner',
    color: '#38bdf8',
    glow: 'rgba(56,189,248,0.45)',
  },
  sniper: {
    id: 'sniper',
    name: 'SNIPER',
    role: 'Entry Desk',
    color: '#22c55e',
    glow: 'rgba(34,197,94,0.45)',
  },
  sentiment: {
    id: 'sentiment',
    name: 'SENTIMENT',
    role: 'Market Guard',
    color: '#a855f7',
    glow: 'rgba(168,85,247,0.45)',
  },
  whalewatch: {
    id: 'whalewatch',
    name: 'WHALE-WATCH',
    role: 'Buy/Sell Flow',
    color: '#06b6d4',
    glow: 'rgba(6,182,212,0.45)',
  },
  liquidity: {
    id: 'liquidity',
    name: 'LIQUIDITY',
    role: 'Pool Monitor',
    color: '#eab308',
    glow: 'rgba(234,179,8,0.45)',
  },
  risk: {
    id: 'risk',
    name: 'RISK',
    role: 'Contract Guard',
    color: '#ef4444',
    glow: 'rgba(239,68,68,0.45)',
  },
  exit: {
    id: 'exit',
    name: 'EXIT',
    role: 'Exit Desk',
    color: '#f97316',
    glow: 'rgba(249,115,22,0.45)',
  },
  treasury: {
    id: 'treasury',
    name: 'TREASURY',
    role: 'Paper Balance',
    color: '#f59e0b',
    glow: 'rgba(245,158,11,0.45)',
  },
}

// Shown on hover in SWARM CORE: what each agent does and what its percentage
// measures. Every number is a real reading.
export const AGENT_DESCRIPTIONS: Record<AgentId, string> = {
  scout: 'Lists pump.fun pools and reads their candles every hour. Number: share of pools that pass age, pool size and volume.',
  sniper: 'Buys when a coin passes every check at an hourly close. Number: how far the closest coin is, 25% per check.',
  sentiment: 'Watches BTC on Kraken and stops new entries when it falls more than 3% in an hour. Number: BTC, last closed hour.',
  whalewatch: 'Counts buys and sells on every coin in scope. Number: net buying in the last hour.',
  liquidity: 'Watches pool sizes and caps every ticket at 1% of the pool. Number: average pool change since the last scan.',
  risk: 'Reads each contract with RugCheck and pauses entries after losses. Number: share of checked contracts that are clean.',
  exit: 'Runs the stops, the half sale at +50% and the 48-hour limit. Number: average result of the open trades.',
  treasury: 'Keeps the paper balance after fees. Number: total result.',
}
