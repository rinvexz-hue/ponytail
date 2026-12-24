import { motion } from 'framer-motion'
import { useSwarmStore } from '../store'
import { formatPct } from '../lib/format'
import { Stat } from './Stat'
import type { ExamStats } from '../types'

function verdict(e: ExamStats): { text: string; color: string } {
  if (e.n === 0) return { text: 'No closed trades yet. Nobody knows whether these rules make money.', color: 'text-slate-300' }
  if (e.n < e.needed) return { text: `Too early to say: ${e.needed - e.n} more closed trades needed.`, color: 'text-amber-soft' }
  if (e.avgPct > 0 && e.avgWithoutBestPct > 0) return { text: 'Passed: profitable after costs, also without the best trade.', color: 'text-profit' }
  return { text: 'Failed: these rules lose money after costs, or lean on one lucky trade.', color: 'text-loss' }
}

// The only fair test: trades the rules took on prices they had not seen.
export function ExamPanel() {
  const exam = useSwarmStore((s) => s.exam)
  const v = verdict(exam)
  return (
    <section className="px-4 pb-4 sm:px-6">
      <div className="panel p-4 sm:p-5">
        <div className="mb-2 flex items-center justify-between font-mono text-xs">
          <h2 className="font-semibold tracking-widest text-slate-400">LIVE EXAM</h2>
          <span className="font-bold text-slate-100">
            {exam.n}/{exam.needed} trades
          </span>
        </div>
        <div className="mb-3 h-2 w-full overflow-hidden rounded-full bg-void-raised">
          <motion.div
            className="h-full rounded-full bg-amber"
            initial={{ width: 0 }}
            animate={{ width: `${Math.min(100, (exam.n / exam.needed) * 100)}%` }}
            transition={{ type: 'spring', stiffness: 90, damping: 18 }}
          />
        </div>
        <p className={`mb-3 font-mono text-xs ${v.color}`}>{v.text}</p>
        {exam.n > 0 && <ExamNumbers exam={exam} />}
      </div>
    </section>
  )
}

export function ExamNumbers({ exam }: { exam: ExamStats }) {
  return (
    <div className="flex flex-wrap gap-x-6 gap-y-3">
      <Stat label="WON / LOST" value={`${exam.wins} / ${exam.n - exam.wins}`} />
      <Stat label="AVERAGE TRADE" value={formatPct(exam.avgPct, 1)} positive={exam.avgPct > 0} />
      <Stat label="WITHOUT BEST TRADE" value={exam.n > 1 ? formatPct(exam.avgWithoutBestPct, 1) : '—'} positive={exam.n > 1 ? exam.avgWithoutBestPct > 0 : undefined} />
      <Stat label="PROFIT FACTOR" value={Number.isFinite(exam.profitFactor) ? exam.profitFactor.toFixed(2) : '∞'} positive={exam.profitFactor > 1} />
      <Stat label="T-STATISTIC" value={exam.n > 1 ? exam.tStat.toFixed(2) : '—'} title="Above 2: unlikely to be luck. Below: could easily be chance." />
    </div>
  )
}
