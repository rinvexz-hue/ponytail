import { useEffect, useState } from 'react'
import { AnimatePresence, motion } from 'framer-motion'
import { ExternalLink, Shield, ShieldAlert, ShieldCheck, ShieldQuestion } from 'lucide-react'
import { useSwarmStore } from '../store'
import { RULES } from '../tuning'
import { formatPct, formatPrice, formatUsd } from '../lib/format'
import type { ContractState, ScanState, ScopeCoin } from '../types'

const spring = { type: 'spring', stiffness: 140, damping: 20 } as const
const SHOWN = 12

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

const ageLabel = (h: number) => (h < 48 ? `${Math.floor(h)}h old` : `${Math.floor(h / 24)}d old`)

export function ScopeBoard() {
  const scan = useSwarmStore((s) => s.scan)
  const scope = useSwarmStore((s) => s.scope)
  const status = useSwarmStore((s) => s.marketStatus)
  const now = useNow()
  const [all, setAll] = useState(false)
  const shown = all ? scope : scope.slice(0, SHOWN)

  return (
    <section className="panel mx-4 mb-4 p-4 sm:mx-6 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="font-mono text-xs font-semibold tracking-widest text-slate-400">PUMP.FUN SCOPE</h2>
          <p className="mt-0.5 font-mono text-[10px] text-slate-500">graduated pump.fun coins only · closest to an entry first · a card is not a signal</p>
        </div>
        <Countdown ms={scan.nextCloseAt - now} />
      </div>

      <Funnel scan={scan} />

      <div className="mb-4 flex flex-col gap-1.5 rounded-lg border border-void-border/70 bg-void-raised/60 p-3 font-mono text-[11px] sm:flex-row sm:items-center sm:gap-5">
        <span className="shrink-0 text-slate-500" title="Kraken, last closed hour. New entries stop when BTC falls more than 3% in an hour.">
          BTC 1H{' '}
          <span className={scan.btcChange === null ? 'text-slate-500' : scan.btcChange > -RULES.maxBtcDropPct ? 'text-profit' : 'text-loss'}>
            {scan.btcChange === null ? 'not read yet' : formatPct(scan.btcChange)}
          </span>
        </span>
        {scan.progress && (
          <span className="shrink-0 text-amber-soft" title="The free data source allows about 5 calls a minute, so later coins wait their turn.">
            reading candles {scan.progress.done}/{scan.progress.total}
          </span>
        )}
        <span className="min-w-0 text-slate-300">{scan.lastDecision}</span>
      </div>

      {scope.length === 0 ? (
        scan.ready || status === 'error' ? (
          <p className="py-6 text-center font-mono text-xs text-slate-500">
            {status === 'error' ? 'No market data right now. Retrying every minute.' : 'No pump.fun coin passes age, pool size and volume right now.'}
          </p>
        ) : (
          <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
            {Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="shimmer h-[172px] rounded-lg border border-void-border/60" />
            ))}
          </div>
        )
      ) : (
        <motion.div layout className="grid gap-2 sm:grid-cols-2 lg:grid-cols-4">
          <AnimatePresence initial={false}>
            {shown.map((c) => (
              <CoinCard key={c.mint} c={c} />
            ))}
          </AnimatePresence>
        </motion.div>
      )}
      {scope.length > SHOWN && (
        <button
          onClick={() => setAll(!all)}
          className="mt-3 w-full rounded-md border border-void-border bg-void-raised py-1.5 font-mono text-[10px] font-semibold tracking-wide text-slate-400 transition hover:border-slate-600"
        >
          {all ? 'SHOW CLOSEST ONLY' : `SHOW ALL ${scope.length}`}
        </button>
      )}
    </section>
  )
}

// How many coins survive each rule, so a quiet week explains itself.
function Funnel({ scan }: { scan: ScanState }) {
  const top = Math.max(1, scan.funnel[0]?.count ?? 1)
  return (
    <div className="mb-3 grid grid-cols-2 gap-x-3 gap-y-2 rounded-lg border border-void-border/70 bg-void-raised/60 p-3 sm:grid-cols-4 lg:grid-cols-7">
      {scan.funnel.map((f, i) => (
        <div key={f.label} className="font-mono">
          <div className="flex items-baseline justify-between gap-1">
            <span className="text-[9px] tracking-wide text-slate-500">{f.label}</span>
            <span className={`text-sm font-bold ${f.count > 0 ? 'text-slate-100' : 'text-slate-600'}`}>{f.count}</span>
          </div>
          <div className="mt-1 h-1 rounded-full bg-void">
            <motion.div
              className="h-full rounded-full"
              style={{ backgroundColor: i === scan.funnel.length - 1 ? '#22c55e' : '#f59e0b' }}
              // log scale: hundreds of pools at the start, a handful at the end
              animate={{ width: `${(Math.log1p(f.count) / Math.log1p(top)) * 100}%` }}
              transition={spring}
            />
          </div>
        </div>
      ))}
    </div>
  )
}

function Countdown({ ms }: { ms: number }) {
  const r = 15
  const c = 2 * Math.PI * r
  return (
    <div className="flex items-center gap-2.5" aria-label={`Next hourly close in ${mmss(ms)}`}>
      <svg width="38" height="38" viewBox="0 0 38 38" className="-rotate-90" aria-hidden>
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
          animate={{ strokeDashoffset: c * (1 - Math.min(1, Math.max(0, ms / 3_600_000))) }}
          transition={{ duration: 0.9, ease: 'linear' }}
        />
      </svg>
      <div className="font-mono leading-tight">
        <div className="text-[9px] tracking-widest text-slate-500">NEXT HOURLY CLOSE</div>
        <div className="text-sm font-bold text-amber-soft">{mmss(ms)}</div>
      </div>
    </div>
  )
}

const CONTRACT: Record<ContractState, { Icon: typeof Shield; text: string; color: string }> = {
  pending: { Icon: Shield, text: 'not checked yet', color: 'text-slate-500' },
  clean: { Icon: ShieldCheck, text: 'clean', color: 'text-profit' },
  refused: { Icon: ShieldAlert, text: 'refused', color: 'text-loss' },
  unread: { Icon: ShieldQuestion, text: 'unreadable', color: 'text-amber-soft' },
}

function CoinCard({ c }: { c: ScopeCoin }) {
  const full = c.passed === 4
  const border = c.held ? 'border-amber/60' : full ? 'border-profit/60' : 'border-void-border/70'
  const glow = c.held ? '0 0 22px -6px rgba(245,158,11,0.6)' : full ? '0 0 22px -6px rgba(34,197,94,0.65)' : '0 0 0 0 rgba(0,0,0,0)'
  const { Icon, text, color } = CONTRACT[c.contract]
  const s = c.signal
  const none = c.candleProblem ? '—' : 'reading…'
  return (
    <motion.article
      layout
      initial={{ opacity: 0, scale: 0.96 }}
      animate={{ opacity: 1, scale: 1, boxShadow: glow }}
      exit={{ opacity: 0, scale: 0.96 }}
      transition={spring}
      whileHover={{ y: -2 }}
      className={`relative overflow-hidden rounded-lg border bg-void-raised/70 p-3 font-mono ${border}`}
    >
      {(c.held || full) && <div className="sheen pointer-events-none absolute inset-0" />}
      <div className="flex items-center justify-between gap-2">
        <a
          href={`https://pump.fun/coin/${c.mint}`}
          target="_blank"
          rel="noreferrer"
          title={`Open on pump.fun. Mint: ${c.mint}`}
          className="flex min-w-0 items-center gap-1 text-xs font-bold text-slate-100 hover:text-amber-soft"
        >
          <span className="truncate">{c.symbol}</span>
          <ExternalLink size={10} className="shrink-0 opacity-60" aria-hidden />
        </a>
        <span className={`shrink-0 text-[10px] font-semibold ${c.changeH1 >= 0 ? 'text-profit' : 'text-loss'}`}>{formatPct(c.changeH1, 1)} 1h</span>
      </div>
      <div className="mb-2 truncate text-[10px] text-slate-500">
        {c.price === null ? 'no live price' : `$${formatPrice(c.price)}`} · pool {formatUsd(c.liquidity, { compact: true })} · {ageLabel(c.ageH)}
      </div>

      <div className="mb-2 flex gap-1" role="img" aria-label={`${c.passed} of 4 checks passed`}>
        {Array.from({ length: 4 }, (_, i) => (
          <motion.span key={i} className="h-1 flex-1 rounded-full" animate={{ backgroundColor: i < c.passed ? (full ? '#22c55e' : '#f59e0b') : '#23232f' }} />
        ))}
      </div>

      <dl className="space-y-0.5 text-[10px]">
        <Row label="under 7d high" ok={s?.pullbackOk} value={s ? `${s.pullbackPct.toFixed(0)}%` : none} />
        <Row label="breakout" ok={s?.breakoutOk} value={s ? (s.breakoutOk ? 'yes' : `${Math.abs(s.toBreakoutPct).toFixed(1)}% short`) : none} />
        <Row label="volume" ok={s?.volumeOk} value={s ? `${s.volumeX.toFixed(1)}x usual` : none} />
        <div className="flex justify-between gap-2">
          <dt className="text-slate-500">contract</dt>
          <dd className={`flex min-w-0 items-center gap-1 ${color}`} title={c.contractProblems.join(', ') || undefined}>
            <Icon size={11} className="shrink-0" aria-hidden />
            <span className="truncate">{c.contractProblems[0] ?? (s && !s.pullbackOk && c.contract === 'pending' ? 'not needed yet' : text)}</span>
          </dd>
        </div>
      </dl>
      {!s && c.candleProblem && <p className="mt-2 text-[9px] text-amber-soft">{c.candleProblem}</p>}
      {c.held && <div className="mt-2 text-[9px] font-bold tracking-wider text-amber-soft">IN THE BOOK</div>}
    </motion.article>
  )
}

function Row({ label, ok, value }: { label: string; ok?: boolean; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-slate-500">{label}</dt>
      <dd className={ok ? 'text-profit' : 'text-slate-300'}>{value}</dd>
    </div>
  )
}
