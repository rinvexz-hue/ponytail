import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { useSwarmStore } from '../store'
import { LIVE_RULES } from '../tuning'
import { formatPct, formatPrice } from '../lib/format'
import type { UniverseAssetState } from '../types'

const spring = { type: 'spring', stiffness: 140, damping: 20 } as const

function useNow(intervalMs = 1000) {
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const id = setInterval(() => setNow(Date.now()), intervalMs)
    return () => clearInterval(id)
  }, [intervalMs])
  return now
}

function mmss(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000))
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}

export function SignalBoard() {
  const regime = useSwarmStore((s) => s.regime)
  const universe = useSwarmStore((s) => s.universe)
  const now = useNow()

  const sorted = [...universe].sort(
    (a, b) => Number(b.held) - Number(a.held) || Number(b.eligible) - Number(a.eligible) || a.symbol.localeCompare(b.symbol),
  )
  const eligibleCount = universe.filter((u) => u.eligible).length
  const open = regime.ready && regime.marketFactor > regime.threshold && regime.signal > 0

  return (
    <section className="panel mx-4 mb-4 p-4 sm:mx-6 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-mono text-xs font-semibold tracking-widest text-slate-400">SIGNAL BOARD</h2>
          <p className="mt-0.5 font-mono text-[10px] text-slate-600">
            {universe.length || 16} most liquid Kraken pairs · hourly candles · decides at every hourly close
          </p>
        </div>
        <Countdown ms={regime.nextDecisionAt - now} ready={regime.ready} />
      </div>

      <div className="mb-4 grid gap-3 lg:grid-cols-[1.4fr_1fr]">
        <RegimeGauge value={regime.marketFactor} threshold={regime.threshold} ready={regime.ready} open={open} />
        <div className="flex flex-col justify-between gap-2 rounded-lg border border-void-border/70 bg-void-raised/60 p-3">
          <div className="flex items-center justify-between font-mono text-[10px] tracking-wider text-slate-500">
            <span>DESK SIGNAL</span>
            <span className={regime.signal > 0 ? 'text-profit' : 'text-slate-400'}>{regime.signal.toFixed(2)}</span>
          </div>
          <div className="flex items-center justify-between font-mono text-[10px] tracking-wider text-slate-500">
            <span>ASSETS READY</span>
            <span className={eligibleCount > 0 ? 'text-profit' : 'text-slate-400'}>
              {eligibleCount}/{universe.length}
            </span>
          </div>
          <AnimatePresence mode="wait">
            <motion.p
              key={regime.lastDecision}
              initial={{ opacity: 0, y: 6 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -6 }}
              transition={{ duration: 0.3 }}
              className="truncate font-mono text-[11px] text-slate-300"
              title={regime.lastDecision}
            >
              <span className="text-slate-600">last ·</span> {regime.lastDecision || '—'}
            </motion.p>
          </AnimatePresence>
        </div>
      </div>

      {universe.length === 0 ? (
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
          {Array.from({ length: 16 }, (_, i) => (
            <div key={i} className="shimmer h-[92px] rounded-lg border border-void-border/60" />
          ))}
        </div>
      ) : (
        <motion.div layout className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-8">
          {sorted.map((u) => (
            <AssetCard key={u.symbol} u={u} />
          ))}
        </motion.div>
      )}
    </section>
  )
}

function Countdown({ ms, ready }: { ms: number; ready: boolean }) {
  const frac = Math.min(1, Math.max(0, ms / 3_600_000))
  const r = 15
  const c = 2 * Math.PI * r
  return (
    <div className="flex items-center gap-2.5" aria-label={ready ? `Next decision in ${mmss(ms)}` : 'Loading hourly history'}>
      <svg width="38" height="38" viewBox="0 0 38 38" className="-rotate-90">
        <circle cx="19" cy="19" r={r} fill="none" stroke="#23232f" strokeWidth="3" />
        <motion.circle
          cx="19"
          cy="19"
          r={r}
          fill="none"
          stroke="#f59e0b"
          strokeWidth="3"
          strokeLinecap="round"
          strokeDasharray={c}
          animate={{ strokeDashoffset: c * (1 - frac) }}
          transition={{ duration: 0.9, ease: 'linear' }}
        />
      </svg>
      <div className="font-mono leading-tight">
        <div className="text-[9px] tracking-widest text-slate-600">NEXT DECISION</div>
        <div className="text-sm font-bold text-amber-soft">{ready ? mmss(ms) : 'loading…'}</div>
      </div>
    </div>
  )
}

// marketFactor lives in [-1, 1] but sits within about ±0.5 in practice, so
// the gauge spans that range.
const GAUGE_SPAN = 0.5
const toPct = (v: number) => ((Math.max(-GAUGE_SPAN, Math.min(GAUGE_SPAN, v)) + GAUGE_SPAN) / (2 * GAUGE_SPAN)) * 100

function RegimeGauge({ value, threshold, ready, open }: { value: number; threshold: number; ready: boolean; open: boolean }) {
  const pos = toPct(value)
  const color = open ? '#22c55e' : value > 0 ? '#f59e0b' : '#ef4444'
  return (
    <div className="rounded-lg border border-void-border/70 bg-void-raised/60 p-3">
      <div className="mb-2 flex items-center justify-between font-mono text-[10px] tracking-wider">
        <span className="text-slate-500">MARKET REGIME</span>
        <span className="flex items-center gap-1.5">
          <motion.span
            className="h-1.5 w-1.5 rounded-full"
            animate={{ backgroundColor: color, boxShadow: `0 0 10px 2px ${color}88` }}
          />
          <span style={{ color }} className="font-semibold">
            {!ready ? 'WARMING UP' : open ? 'ENTRY GATE OPEN' : 'GATE CLOSED'}
          </span>
        </span>
      </div>
      <div className="relative h-3 w-full rounded-full bg-void">
        <div className="absolute inset-y-0 left-1/2 w-px bg-slate-700" />
        <motion.div
          className="absolute inset-y-0 rounded-full"
          animate={{ left: `${Math.min(50, pos)}%`, width: `${Math.abs(pos - 50)}%`, backgroundColor: color }}
          transition={spring}
        />
        <div
          className="absolute -inset-y-1 w-0.5 rounded bg-slate-300"
          style={{ left: `${toPct(threshold)}%` }}
          title={`entry threshold ${threshold}`}
        />
        <motion.div
          className="absolute top-1/2 h-4 w-4 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-void"
          animate={{ left: `${pos}%`, backgroundColor: color, boxShadow: `0 0 14px 2px ${color}99` }}
          transition={spring}
        />
      </div>
      <div className="mt-1.5 flex justify-between font-mono text-[9px] text-slate-600">
        <span>bearish</span>
        <span>
          {value.toFixed(3)} <span className="text-slate-700">/ needs &gt; {threshold}</span>
        </span>
        <span>bullish</span>
      </div>
    </div>
  )
}

function AssetCard({ u }: { u: UniverseAssetState }) {
  const border = u.held ? 'border-amber/60' : u.eligible ? 'border-profit/60' : 'border-void-border/70'
  const glow = u.held ? '0 0 22px -6px rgba(245,158,11,0.6)' : u.eligible ? '0 0 22px -6px rgba(34,197,94,0.65)' : '0 0 0 0 rgba(0,0,0,0)'
  const rsiInBand = u.rsi >= LIVE_RULES.rsiMin && u.rsi <= LIVE_RULES.rsiMax
  return (
    <motion.div
      layout
      transition={spring}
      animate={{ boxShadow: glow }}
      whileHover={{ y: -2 }}
      className={`relative overflow-hidden rounded-lg border bg-void-raised/70 p-2.5 font-mono ${border}`}
    >
      {(u.eligible || u.held) && <div className="sheen pointer-events-none absolute inset-0" />}
      <div className="flex items-baseline justify-between">
        <span className="text-xs font-bold text-slate-100">{u.symbol}</span>
        <span className={`text-[9px] font-semibold ${u.changePct >= 0 ? 'text-profit' : 'text-loss'}`}>{formatPct(u.changePct, 1)}</span>
      </div>
      <div className="mb-2 truncate text-[10px] text-slate-500">${formatPrice(u.price)}</div>

      <Meter label="RSI" value={u.rsi} ok={rsiInBand}>
        <div
          className="absolute inset-y-0 bg-profit/15"
          style={{ left: `${LIVE_RULES.rsiMin}%`, width: `${LIVE_RULES.rsiMax - LIVE_RULES.rsiMin}%` }}
        />
        <motion.div
          className={`absolute top-1/2 h-2 w-2 -translate-x-1/2 -translate-y-1/2 rounded-full ${rsiInBand ? 'bg-profit' : 'bg-slate-400'}`}
          animate={{ left: `${Math.max(0, Math.min(100, u.rsi))}%` }}
          transition={spring}
        />
      </Meter>

      <Meter label="MACD" value={u.macdHist} ok={u.macdHist > 0} fmt={(v) => (v > 0 ? '+' : v < 0 ? '−' : '0')}>
        <div className="absolute inset-y-0 left-1/2 w-px bg-slate-700" />
        <motion.div
          className={`absolute inset-y-0.5 rounded-sm ${u.macdHist > 0 ? 'bg-profit' : 'bg-loss'}`}
          style={{ left: u.macdHist > 0 ? '50%' : undefined, right: u.macdHist > 0 ? undefined : '50%' }}
          animate={{ width: `${Math.min(50, Math.abs(Math.tanh(u.macdHist / (u.price * 0.002 || 1))) * 50)}%` }}
          transition={spring}
        />
      </Meter>

      <div className="mt-1.5 flex items-center justify-between">
        <span className="text-[8px] tracking-wider text-slate-600">TREND</span>
        <span className="flex gap-0.5">
          {Array.from({ length: 6 }, (_, i) => (
            <motion.span
              key={i}
              className="h-1.5 w-1.5 rounded-full"
              animate={{ backgroundColor: i < u.trendStreak ? (u.trendStreak >= LIVE_RULES.trendMinStreak ? '#22c55e' : '#f59e0b') : '#23232f' }}
              transition={{ delay: i * 0.04 }}
            />
          ))}
        </span>
      </div>

      <AnimatePresence>
        {(u.held || u.eligible) && (
          <motion.div
            initial={{ opacity: 0, scale: 0.8 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.8 }}
            className={`absolute right-1.5 top-7 rounded px-1 text-[8px] font-bold tracking-wider ${u.held ? 'bg-amber/15 text-amber-soft' : 'bg-profit/15 text-profit'}`}
          >
            {u.held ? 'HELD' : 'READY'}
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  )
}

function Meter({
  label,
  value,
  ok,
  fmt = (v) => v.toFixed(0),
  children,
}: {
  label: string
  value: number
  ok: boolean
  fmt?: (v: number) => string
  children: React.ReactNode
}) {
  return (
    <div className="mb-1">
      <div className="mb-0.5 flex justify-between text-[8px] tracking-wider">
        <span className="text-slate-600">{label}</span>
        <span className={ok ? 'text-profit' : 'text-slate-500'}>{fmt(value)}</span>
      </div>
      <div className="relative h-1.5 rounded-full bg-void">{children}</div>
    </div>
  )
}
