import { useEffect, useState } from 'react'
import { motion } from 'framer-motion'
import { Volume2, VolumeX } from 'lucide-react'
import { useSwarmStore } from '../store'
import { useSoundStore } from '../sounds'
import { formatUptime } from '../lib/format'
import { AGENT_IDS } from '../lib/agents'
import type { MarketStatus, RiskState } from '../types'

export function Header() {
  const sessionStart = useSwarmStore((s) => s.sessionStart)
  const marketStatus = useSwarmStore((s) => s.marketStatus)
  const marketStatusDetail = useSwarmStore((s) => s.marketStatusDetail)
  const risk = useSwarmStore((s) => s.risk)
  const soundEnabled = useSoundStore((s) => s.enabled)
  const toggleSound = useSoundStore((s) => s.toggle)

  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [])

  return (
    <header className="flex flex-col gap-4 border-b border-void-border px-4 py-4 sm:flex-row sm:items-center sm:justify-between sm:px-6">
      <div className="flex items-center gap-3">
        <MascotMark />
        <div>
          <div className="flex items-center gap-2">
            <h1 className="font-mono text-lg font-extrabold tracking-widest text-slate-100 sm:text-xl">
              PACKHUNT
            </h1>
            <span className="rounded border border-amber/40 bg-amber/10 px-1.5 py-0.5 font-mono text-[10px] font-bold tracking-wider text-amber-soft">
              PACK
            </span>
          </div>
          <p className="font-mono text-[11px] tracking-wide text-slate-500">
            PUMP.FUN PAPER TRADING FLOOR · {AGENT_IDS.length} AGENTS · {import.meta.env.VERCEL_GIT_COMMIT_SHA?.slice(0, 7) ?? 'LOCAL'}
          </p>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 font-mono text-xs">
        <Stat label="UPTIME" value={formatUptime(now - sessionStart)} />
        <MarketStatusPill status={marketStatus} detail={marketStatusDetail} />
        <RiskPill risk={risk} />
        <div className="rounded-full border border-amber/30 bg-amber/10 px-2.5 py-1 font-semibold text-amber-soft" title="Prices are real, trades are simulated. No order is ever placed.">
          PAPER ONLY
        </div>
        <button
          onClick={toggleSound}
          aria-label={soundEnabled ? 'Mute sound' : 'Enable sound'}
          className="flex h-7 w-7 items-center justify-center rounded-md border border-void-border bg-void-raised text-slate-400 transition hover:border-amber/40 hover:text-amber-soft"
        >
          {soundEnabled ? <Volume2 size={14} /> : <VolumeX size={14} />}
        </button>
      </div>
    </header>
  )
}

const MARKET_STATUS_META: Record<MarketStatus, { label: string; color: string; bg: string; border: string }> = {
  live: { label: 'MARKET: LIVE', color: 'text-profit', bg: 'bg-profit/10', border: 'border-profit/30' },
  connecting: { label: 'MARKET: CONNECTING', color: 'text-amber-soft', bg: 'bg-amber/10', border: 'border-amber/30' },
  degraded: { label: 'MARKET: DEGRADED', color: 'text-amber-soft', bg: 'bg-amber/10', border: 'border-amber/30' },
  error: { label: 'MARKET: OFFLINE', color: 'text-loss', bg: 'bg-loss/10', border: 'border-loss/30' },
}

function MarketStatusPill({ status, detail }: { status: MarketStatus; detail?: string }) {
  const meta = MARKET_STATUS_META[status]
  return (
    <div
      className={`flex items-center gap-1.5 rounded-full border px-2.5 py-1 ${meta.bg} ${meta.border}`}
      title={detail ?? 'Real, read-only prices: GeckoTerminal and DexScreener, with contract checks by RugCheck.'}
    >
      <span
        className={`h-1.5 w-1.5 rounded-full ${meta.color} ${status === 'live' ? 'animate-pulseDot' : ''}`}
        style={{ backgroundColor: 'currentColor' }}
      />
      <span className={`font-semibold ${meta.color}`}>{meta.label}</span>
    </div>
  )
}

function RiskPill({ risk }: { risk: RiskState }) {
  const label = risk.blocked ? 'ENTRIES PAUSED' : `OPEN ${risk.open}/${risk.maxOpen}${risk.halfSize ? ' · HALF SIZE' : ''}`
  return (
    <div
      className={'rounded-full border px-2.5 py-1 font-semibold ' + (risk.blocked ? 'border-loss/30 bg-loss/10 text-loss' : 'border-void-border bg-void-raised text-slate-300')}
      title={risk.blocked ?? 'Open trades against the maximum. Exits always go on, also when entries are paused.'}
    >
      {label}
    </div>
  )
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex flex-col leading-tight">
      <span className="text-[10px] tracking-wider text-slate-600">{label}</span>
      <span className="font-semibold text-slate-200" style={{ fontVariantNumeric: 'tabular-nums' }}>
        {value}
      </span>
    </div>
  )
}

function MascotMark() {
  return (
    <motion.div
      className="relative flex h-10 w-10 items-center justify-center rounded-lg border border-amber/30 bg-void-raised shadow-[0_0_20px_-4px_rgba(245,158,11,0.5)]"
      animate={{ boxShadow: ['0 0 14px -4px rgba(245,158,11,0.4)', '0 0 22px -2px rgba(245,158,11,0.7)', '0 0 14px -4px rgba(245,158,11,0.4)'] }}
      transition={{ duration: 3, repeat: Infinity, ease: 'easeInOut' }}
    >
      <svg viewBox="0 0 32 32" width="22" height="22" fill="none">
        <circle cx="16" cy="14" r="8" fill="#f59e0b" fillOpacity={0.9} />
        <circle cx="13" cy="12" r="1.4" fill="#0a0a0f" />
        <circle cx="19" cy="12" r="1.4" fill="#0a0a0f" />
        {[0, 1, 2, 3].map((i) => (
          <path
            key={i}
            d={`M ${9 + i * 5} 20 Q ${8 + i * 5} 26 ${10 + i * 5} 30`}
            stroke="#f59e0b"
            strokeWidth="2"
            strokeLinecap="round"
            fill="none"
          />
        ))}
      </svg>
    </motion.div>
  )
}
