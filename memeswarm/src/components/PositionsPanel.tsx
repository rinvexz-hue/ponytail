import { AnimatePresence, motion } from 'framer-motion'
import { useSwarmStore } from '../store'
import { AnimatedNumber } from './AnimatedNumber'
import { formatPct, formatPrice, formatSigned, formatUsd } from '../lib/format'
import type { Position } from '../types'

export function PositionsPanel() {
  const positions = useSwarmStore((s) => s.positions)

  return (
    <section className="mx-4 mb-4 panel p-4  sm:mx-6">
      <div className="mb-2 flex items-center justify-between">
        <h2 className="font-mono text-xs font-semibold tracking-widest text-slate-400">OPEN POSITIONS</h2>
        <span className="font-mono text-[10px] tracking-wide text-slate-600">{positions.length} open</span>
      </div>

      {positions.length > 0 && (
        <div className="hidden grid-cols-[1fr_1fr_1fr_1fr_1.2fr] gap-2 border-b border-void-border/60 pb-1.5 font-mono text-[10px] tracking-wide text-slate-600 sm:grid">
          <span>TOKEN</span>
          <span className="text-right">ENTRY</span>
          <span className="text-right">MARK</span>
          <span className="text-right">SIZE</span>
          <span className="text-right">UNREALIZED P&amp;L</span>
        </div>
      )}

      <div className="max-h-[240px] overflow-y-auto">
        <AnimatePresence initial={false}>
          {positions.map((p) => (
            <PositionRow key={p.mint} p={p} />
          ))}
        </AnimatePresence>
        {positions.length === 0 && (
          <div className="py-6 text-center font-mono text-xs text-slate-500">no open trades. Most hours nothing passes every check, and that is the point.</div>
        )}
      </div>
    </section>
  )
}

function PositionRow({ p }: { p: Position }) {
  const up = p.unrealizedPnl >= 0
  const pnlColor = up ? 'text-profit' : 'text-loss'

  return (
    <motion.div
      layout
      initial={{ opacity: 0, y: -12 }}
      animate={{ opacity: 1, y: 0 }}
      exit={{ opacity: 0, y: 8 }}
      transition={{ duration: 0.28, ease: 'easeOut' }}
      className="border-b border-void-border/60 py-2 font-mono text-xs"
    >
      {/* mobile: compact two-line card */}
      <div className="flex flex-col gap-1 sm:hidden">
        <div className="flex items-center justify-between">
          <span className="flex items-center gap-1.5 font-semibold text-slate-200">
            <span className={pnlColor}>{up ? '▲' : '▼'}</span>
            <CoinLink p={p} />
          </span>
          <span className={'font-semibold ' + pnlColor}>
            <AnimatedNumber value={p.unrealizedPnl} format={(v) => formatSigned(v)} />{' '}
            <span className="text-[10px] opacity-80">({formatPct(p.unrealizedPnlPct, 1)})</span>
          </span>
        </div>
        <div className="flex items-center justify-between text-[10px] text-slate-500">
          <span>
            entry {formatPrice(p.entryPrice)} → mark{' '}
            <span className="text-slate-300">
              <Mark p={p} />
            </span>
          </span>
          <span>{formatUsd(p.notional, { compact: true })}</span>
        </div>
      </div>

      {/* desktop: aligned columns */}
      <div className="hidden items-center gap-2 sm:grid sm:grid-cols-[1fr_1fr_1fr_1fr_1.2fr]">
        <span className="flex items-center gap-1.5 font-semibold text-slate-200">
          <span className={pnlColor}>{up ? '▲' : '▼'}</span>
          <CoinLink p={p} />
        </span>
        <span className="text-right text-slate-500">{formatPrice(p.entryPrice)}</span>
        <span className="text-right text-slate-300">
          <Mark p={p} />
        </span>
        <span className="text-right text-slate-500">{formatUsd(p.notional, { compact: true })}</span>
        <span className={'text-right font-semibold ' + pnlColor}>
          <AnimatedNumber value={p.unrealizedPnl} format={(v) => formatSigned(v)} />{' '}
          <span className="text-[10px] opacity-80">({formatPct(p.unrealizedPnlPct, 1)})</span>
        </span>
      </div>
      <RiskBar p={p} />
    </motion.div>
  )
}

function CoinLink({ p }: { p: Position }) {
  return (
    <a href={`https://pump.fun/coin/${p.mint}`} target="_blank" rel="noreferrer" title={`Open on pump.fun. Mint: ${p.mint}`} className="truncate hover:text-amber-soft">
      {p.token}
    </a>
  )
}

function Mark({ p }: { p: Position }) {
  if (p.currentPrice === null) return <span className="text-slate-500">no price yet</span>
  const minutes = Math.floor((p.quoteAgeMs ?? 0) / 60_000)
  return (
    <>
      <AnimatedNumber value={p.currentPrice} format={(v) => formatPrice(v)} />
      {minutes >= 1 && <span className="text-loss"> {minutes}m old</span>}
    </>
  )
}

// Where the price sits between the stop (left) and the level where half is
// sold (right).
function RiskBar({ p }: { p: Position }) {
  const span = p.halfPrice - p.stopPrice || 1
  const at = (v: number) => Math.max(0, Math.min(100, ((v - p.stopPrice) / span) * 100))
  const mark = p.currentPrice ?? p.entryPrice
  const color = p.halfSold ? '#f59e0b' : mark >= p.entryPrice ? '#22c55e' : '#ef4444'
  const hoursLeft = Math.max(0, (p.closesAt - Date.now()) / 3_600_000)
  return (
    <div className="mt-1.5 flex items-center gap-2 font-mono text-[9px] text-slate-500">
      <span className="shrink-0 text-loss/90" title="Everything is sold here">
        stop {formatPrice(p.stopPrice)}
      </span>
      <div className="relative h-1.5 flex-1 rounded-full bg-gradient-to-r from-loss/25 via-void-raised to-profit/25">
        <div className="absolute -inset-y-0.5 w-px bg-slate-500" style={{ left: `${at(p.entryPrice)}%` }} title="entry" />
        <motion.div
          className="absolute top-1/2 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-void"
          animate={{ left: `${at(mark)}%`, backgroundColor: color, boxShadow: `0 0 10px 1px ${color}aa` }}
          transition={{ type: 'spring', stiffness: 160, damping: 22 }}
        />
      </div>
      <span className="shrink-0 text-profit/90">{p.halfSold ? 'half sold, trailing' : `half off ${formatPrice(p.halfPrice)}`}</span>
      <span className="shrink-0" title="Time limit: 48 hours after entry">
        {hoursLeft.toFixed(0)}h left
      </span>
    </div>
  )
}
