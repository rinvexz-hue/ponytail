import { useState } from 'react'
import { swarmEngine } from '../simulation'
import { useSwarmStore } from '../store'
import type { ReplayResult } from '../strategy'
import { Sparkline } from './Sparkline'
import { Stat } from './Stat'
import { ExamNumbers } from './ExamPanel'
import { formatPct, formatUsd } from '../lib/format'
import { SEED_EQUITY } from '../tuning'

export function ReplayPanel() {
  const loaded = useSwarmStore((s) => s.scope.filter((c) => c.signal).length)
  const [result, setResult] = useState<ReplayResult | null>(null)
  const pct = result ? (result.endEquity / SEED_EQUITY - 1) * 100 : 0

  return (
    <section className="px-4 pb-6 sm:px-6">
      <div className="panel p-4 sm:p-6">
        <h2 className="mb-1 font-mono text-xs font-semibold tracking-widest text-slate-400">REPLAY</h2>
        <p className="mb-3 max-w-3xl font-mono text-[11px] leading-relaxed text-slate-400">
          Runs the live rules over the past candles of the coins loaded above, with the same fees and price impact.{' '}
          <span className="text-amber-soft">This is not proof of profit.</span> Coins that died are missing from today's list, so the result looks better than reality would have been. Use it to see
          how often the rules fire. The live exam decides.
        </p>
        <button
          onClick={() => setResult(swarmEngine.replay())}
          disabled={loaded === 0}
          className="rounded-md border border-amber/40 bg-amber/10 px-3 py-1.5 font-mono text-[11px] font-bold tracking-wide text-amber-soft transition hover:bg-amber/20 disabled:opacity-50"
        >
          {loaded === 0 ? 'WAITING FOR CANDLES' : `REPLAY ${loaded} COINS`}
        </button>

        {result && (
          <div className="mt-4">
            <div className="mb-3 flex flex-wrap gap-x-6 gap-y-3">
              <Stat label="END EQUITY" value={`${formatUsd(result.endEquity)} (${formatPct(pct, 1)})`} positive={result.trades.length > 0 ? pct > 0 : undefined} />
              <Stat label="PERIOD" value={`${(result.hours / 24).toFixed(0)} days, ${result.coins} coins`} />
              <Stat label="TRADES" value={`${result.trades.length} (${((result.trades.length / Math.max(1, result.hours)) * 168).toFixed(1)} a week)`} />
              <Stat label="MAX DRAWDOWN" value={`${result.maxDrawdownPct.toFixed(1)}%`} />
            </div>
            {result.trades.length > 0 ? (
              <>
                <ExamNumbers exam={result.stats} />
                <div className="mt-3">
                  <Sparkline data={result.equityCurve} color={pct >= 0 ? '#22c55e' : '#ef4444'} height={56} animate />
                </div>
              </>
            ) : (
              <p className="font-mono text-xs text-slate-300">The rules never fired on these coins.</p>
            )}
          </div>
        )}
      </div>
    </section>
  )
}
