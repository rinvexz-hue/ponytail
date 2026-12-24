import { useSwarmStore } from '../store'
import { AnimatedNumber } from './AnimatedNumber'
import { Sparkline } from './Sparkline'
import { formatPct, formatSigned, formatUsd } from '../lib/format'

function KpiCard({
  label,
  children,
  sub,
}: {
  label: string
  children: React.ReactNode
  sub?: React.ReactNode
}) {
  return (
    <div className="flex min-w-0 flex-1 basis-[calc(50%-0.5rem)] flex-col gap-1 panel p-4 sm:basis-[calc(25%-0.75rem)]">
      <span className="font-mono text-[10px] font-semibold tracking-widest text-slate-500">{label}</span>
      {children}
      {sub}
    </div>
  )
}

export function KpiRow() {
  const kpis = useSwarmStore((s) => s.kpis)
  const exam = useSwarmStore((s) => s.exam)

  const pnlColor = kpis.totalPnl >= 0 ? '#22c55e' : '#ef4444'

  return (
    <div className="flex flex-wrap gap-3 px-4 py-4 sm:px-6">
      <KpiCard label="BALANCE (PAPER)">
        <AnimatedNumber
          value={kpis.netEquity}
          flash
          format={(v) => formatUsd(v)}
          className="font-mono text-2xl font-bold text-slate-100"
        />
        <span className="font-mono text-[10px] text-slate-600">seed {formatUsd(kpis.seedEquity, { compact: true })}</span>
        <Sparkline data={kpis.netEquitySeries} color="#f59e0b" />
      </KpiCard>

      <KpiCard label="TOTAL P&amp;L">
        <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
          <AnimatedNumber
            value={kpis.totalPnl}
            flash
            format={(v) => formatSigned(v)}
            className={'font-mono text-2xl font-bold ' + (kpis.totalPnl >= 0 ? 'text-profit' : 'text-loss')}
          />
          <AnimatedNumber
            value={kpis.totalPnlPct}
            format={(v) => formatPct(v, 1)}
            className={'font-mono text-xs font-semibold ' + (kpis.totalPnl >= 0 ? 'text-profit' : 'text-loss')}
          />
          {!exam.passed && (
            <span className="font-mono text-[9px] text-amber-soft">{exam.n} trades, proves nothing yet</span>
          )}
        </div>
        <Sparkline data={kpis.pnlSeries} color={pnlColor} />
      </KpiCard>

      <KpiCard
        label="TRADED VOLUME"
        sub={
          <span className="font-mono text-[10px] text-slate-600">{kpis.fills.toLocaleString()} fills · PumpSwap</span>
        }
      >
        <AnimatedNumber
          value={kpis.volume}
          format={(v) => formatUsd(v, { compact: true })}
          className="font-mono text-2xl font-bold text-slate-100"
        />
      </KpiCard>

      <KpiCard
        label="HIT RATE"
        sub={
          <span className="font-mono text-[10px] text-slate-500">
            {exam.wins}W / {exam.n - exam.wins}L{exam.breakEvenPct !== null && ` · needs ${exam.breakEvenPct.toFixed(0)}% to break even`}
          </span>
        }
      >
        <span className={'font-mono text-2xl font-bold ' + (exam.n === 0 ? 'text-slate-500' : 'text-slate-100')}>
          {exam.n === 0 ? '—' : `${((exam.wins / exam.n) * 100).toFixed(0)}%`}
        </span>
      </KpiCard>
    </div>
  )
}
