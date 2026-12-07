import { useSwarmStore } from '../store'
import { formatPct, formatPrice } from '../lib/format'

export function TickerBar() {
  const tickers = useSwarmStore((s) => s.tickers)
  const loop = [...tickers, ...tickers]

  return (
    <div className="edge-fade w-full overflow-hidden border-b border-white/[0.05] bg-void-panel/60 backdrop-blur">
      <div
        className="flex w-max gap-0 py-1.5 [animation:scroll_var(--ticker-dur)_linear_infinite] hover:[animation-play-state:paused] motion-reduce:[animation:none]"
        style={{ '--ticker-dur': `${Math.max(38, tickers.length * 2.4)}s` } as React.CSSProperties}
      >
        {loop.map((t, idx) =>
          t.hasRealData ? (
            <div
              key={`${t.symbol}-${idx}`}
              title="Change since today's 00:00 UTC open (Kraken's ticker), not a rolling 24h"
              className="flex items-center gap-2 whitespace-nowrap border-r border-void-border/60 px-4 font-mono text-xs"
            >
              <span className="font-semibold text-slate-300">{t.symbol}</span>
              <span className="text-slate-500">${formatPrice(t.price)}</span>
              <span
                className={
                  'flex items-center gap-0.5 font-semibold ' +
                  (t.direction > 0 ? 'text-profit' : 'text-loss')
                }
              >
                {t.direction > 0 ? '▲' : '▼'}
                {formatPct(t.changePct, 1)}
              </span>
            </div>
          ) : (
            <div
              key={`${t.symbol}-${idx}`}
              className="flex items-center gap-2 whitespace-nowrap border-r border-void-border/60 px-4 font-mono text-xs"
            >
              <span className="font-semibold text-slate-500">{t.symbol}</span>
              <span className="text-slate-600">resolving…</span>
            </div>
          ),
        )}
      </div>
      <style>{`
        @keyframes scroll {
          from { transform: translateX(0); }
          to { transform: translateX(-50%); }
        }
      `}</style>
    </div>
  )
}
