import { useEffect, useState } from 'react'
import { runBacktestOnRealBasket, runBacktestOnRealCandles } from '../backtest'
import type { BacktestResult, RealBasketAsset } from '../backtest'
import { fetchHistoricalCloses, GRANULARITY_OPTIONS, REAL_DATA_ASSETS } from '../lib/historicalData'
import type { Granularity } from '../lib/historicalData'
import { discoverKrakenAssets, fetchKrakenOHLC } from '../lib/krakenData'
import type { KrakenAsset, KrakenGranularity } from '../lib/krakenData'
import { Sparkline } from './Sparkline'
import { useSwarmStore } from '../store'
import { formatPct, formatSigned, formatUsd } from '../lib/format'

const DAY_PRESETS = [
  { label: '7D', days: 7 },
  { label: '30D', days: 30 },
  { label: '1Y', days: 365 },
  { label: '3Y', days: 365 * 3 },
]

const KRAKEN_GRANULARITY_OPTIONS: KrakenGranularity[] = ['5m', '15m', '1h', '4h', '1d']

// Each basket asset needs its own OHLC call (Kraken's OHLC endpoint takes one
// pair per call), so the basket is capped well inside the public rate limit.
const HOUR_MS = 3_600_000
const MAX_BASKET_ASSETS = 16
const DEFAULT_BASKET_ASSETS = 12

// Kraken serves at most the last 720 candles per pair, whatever `since` asks
// for — 1h covers 30 days, 4h 120, 1d about two years. A longer window at a
// finer candle would silently come back truncated, so step up to the finest
// candle size that actually covers the requested days.
const KRAKEN_MINUTES: Record<KrakenGranularity, number> = { '5m': 5, '15m': 15, '1h': 60, '4h': 240, '1d': 1440 }
function fitKrakenGranularity(days: number, chosen: KrakenGranularity): KrakenGranularity {
  const fits = (g: KrakenGranularity) => (days * 1440) / KRAKEN_MINUTES[g] <= 720
  if (fits(chosen)) return chosen
  return KRAKEN_GRANULARITY_OPTIONS.find((g) => KRAKEN_MINUTES[g] >= KRAKEN_MINUTES[chosen] && fits(g)) ?? '1d'
}

export function BacktestPanel() {
  const [mode, setMode] = useState<'basket' | 'single'>('basket')
  const [source, setSource] = useState<'kraken' | 'binance'>('kraken')
  const [daysInput, setDaysInput] = useState('365')
  const [symbol, setSymbol] = useState(REAL_DATA_ASSETS[0].pair)
  const [granularity, setGranularity] = useState<Granularity>('auto')
  const [krakenAssets, setKrakenAssets] = useState<KrakenAsset[] | null>(null)
  const [krakenAssetsError, setKrakenAssetsError] = useState<string | null>(null)
  const [krakenSymbol, setKrakenSymbol] = useState<string | null>(null)
  const [krakenGranularity, setKrakenGranularity] = useState<KrakenGranularity>('4h')
  const [basketCount, setBasketCount] = useState(DEFAULT_BASKET_ASSETS)
  const [running, setRunning] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<BacktestResult | null>(null)
  const [history, setHistory] = useState<BacktestResult[]>([])
  const [note, setNote] = useState<string | null>(null)
  const [progress, setProgress] = useState<string | null>(null)
  const liquidUniverse = useSwarmStore((s) => s.universe)

  // Kraken's tradable roster isn't known until we ask it — discovered once,
  // shared by both BASKET mode (takes the first N) and SINGLE mode's Kraken
  // source dropdown.
  useEffect(() => {
    if (krakenAssets !== null) return
    discoverKrakenAssets()
      .then((assets) => {
        setKrakenAssets(assets)
        if (assets.length > 0) setKrakenSymbol((prev) => prev ?? assets[0].label)
      })
      .catch((e: unknown) => {
        setKrakenAssets([])
        setKrakenAssetsError(e instanceof Error ? e.message : 'Failed to load the Kraken asset list')
      })
  }, [krakenAssets])

  const run = () => {
    if (mode === 'basket') {
      const days = Number(daysInput)
      if (!Number.isFinite(days) || days <= 0) return
      if (!krakenAssets || krakenAssets.length === 0) {
        setError(krakenAssetsError ?? 'Kraken asset list not loaded yet')
        return
      }
      // The same liquid universe the live engine trades (top pairs by 24h
      // USD volume); alphabetical only until the live engine has ranked it.
      const liquid = liquidUniverse.map((u) => krakenAssets.find((a) => a.label === u.symbol)).filter((a): a is KrakenAsset => !!a)
      const basket = (liquid.length > 0 ? liquid : krakenAssets).slice(0, basketCount)
      // Always hourly candles — the timeframe the live engine trades on.
      // Kraken only serves its last 720 (30 days); past that, Binance's
      // hourly history for the same pairs.
      const useKraken = days <= 30
      setNote(useKraken ? null : `Hourly candles from Binance — Kraken only serves the last 30 days of hourly history.`)
      setError(null)
      setRunning(true)
      ;(async () => {
        const assets: RealBasketAsset[] = []
        const missing: string[] = []
        for (const [i, a] of basket.entries()) {
          setProgress(`fetching ${a.label} (${i + 1}/${basket.length})`)
          try {
            const { candles } = useKraken
              ? await fetchKrakenOHLC(a.pairKey, '1h', days)
              : await fetchHistoricalCloses(`${a.label}USDT`, days, '1h')
            assets.push({ label: a.label, candles })
          } catch {
            missing.push(a.label)
          }
          // one request at a time, inside Kraken's public rate limit
          if (useKraken) await new Promise((r) => setTimeout(r, 1100))
        }
        if (assets.length === 0) throw new Error(`No basket assets resolved — ${useKraken ? 'Kraken' : 'Binance'} may be unreachable`)
        if (missing.length > 0) {
          setNote((n) => `${n ? n + ' ' : ''}Left out (no data): ${missing.join(', ')}.`)
        }
        setProgress('simulating 8 seeds…')
        await new Promise((r) => setTimeout(r, 30)) // let the progress text paint
        const res = runBacktestOnRealBasket(assets, HOUR_MS)
        setResult(res)
        setHistory((prev) => [res, ...prev].slice(0, 5))
      })()
        .catch((e: unknown) => {
          setError(e instanceof Error ? e.message : 'Failed to fetch basket historical data')
        })
        .finally(() => {
          setRunning(false)
          setProgress(null)
        })
      return
    }

    const days = Number(daysInput)
    if (!Number.isFinite(days) || days <= 0) return
    setError(null)
    setRunning(true)

    if (source === 'kraken') {
      const asset = krakenAssets?.find((a) => a.label === krakenSymbol)
      if (!asset) {
        setError('No Kraken asset selected')
        setRunning(false)
        return
      }
      const gran = fitKrakenGranularity(days, krakenGranularity)
      setNote(gran !== krakenGranularity ? `Using ${gran} candles — Kraken serves at most 720 per pair, so ${krakenGranularity} can't cover ${days} days.` : null)
      fetchKrakenOHLC(asset.pairKey, gran, days)
        .then(({ candles, msPerCandle }) => {
          const res = runBacktestOnRealCandles(candles, msPerCandle, asset.label)
          setResult(res)
          setHistory((prev) => [res, ...prev].slice(0, 5))
        })
        .catch((e: unknown) => {
          setError(e instanceof Error ? e.message : 'Failed to fetch Kraken historical data')
        })
        .finally(() => setRunning(false))
      return
    }

    setNote(null)
    const asset = REAL_DATA_ASSETS.find((a) => a.pair === symbol) ?? REAL_DATA_ASSETS[0]
    fetchHistoricalCloses(asset.pair, days, granularity)
      .then(({ candles, msPerCandle }) => {
        const res = runBacktestOnRealCandles(candles, msPerCandle, asset.label)
        setResult(res)
        setHistory((prev) => [res, ...prev].slice(0, 5))
      })
      .catch((e: unknown) => {
        setError(e instanceof Error ? e.message : 'Failed to fetch real historical data')
      })
      .finally(() => setRunning(false))
  }

  return (
    <section className="px-4 pb-6 sm:px-6">
      <div className="panel p-4 sm:p-6">
        <h2 className="mb-1 font-mono text-xs font-semibold tracking-widest text-slate-400">BACKTEST</h2>
        <p className="mb-3 font-mono text-[10px] leading-snug text-slate-600">
          {mode === 'basket' ? (
            <>
              Replays the exact live strategy — same rules, same hourly candles, same 0.40% fee per side — on
              real history for the {basketCount} most liquid pairs the live desk trades. Same data always gives
              the same answer: it runs 8 fixed seeds and shows the median, with the best-to-worst spread. Only
              the PRICE series is real; SCOUT/SENTIMENT/WHALE-WATCH are approximated from real price momentum.
            </>
          ) : (
            <>
              The same ATR-scaled rule set, one asset at a time, against real historical closes pulled live from
              Kraken's or Binance's public API. Only the PRICE series is real; SCOUT/SENTIMENT/WHALE-WATCH are
              approximated from real price momentum.
            </>
          )}
        </p>

        <div className="mb-3 flex gap-1.5">
          {(['basket', 'single'] as const).map((m) => (
            <button
              key={m}
              onClick={() => {
                setMode(m)
                setError(null)
              }}
              className={
                'rounded-md border px-2.5 py-1 font-mono text-[10px] font-bold tracking-wide transition ' +
                (mode === m
                  ? 'border-amber/50 bg-amber/10 text-amber-soft'
                  : 'border-void-border bg-void-raised text-slate-400 hover:border-slate-600')
              }
            >
              {m === 'basket' ? 'BASKET · LIVE RULES' : 'SINGLE ASSET'}
            </button>
          ))}
        </div>

        {mode === 'basket' ? (
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={2}
                max={MAX_BASKET_ASSETS}
                value={basketCount}
                onChange={(e) => setBasketCount(clampBasketCount(Number(e.target.value)))}
                className="w-16 rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50"
              />
              <span className="font-mono text-[10px] text-slate-600">assets (max {MAX_BASKET_ASSETS})</span>
            </div>
            {DAY_PRESETS.map((p) => (
              <button
                key={p.label}
                onClick={() => setDaysInput(String(p.days))}
                className={
                  'rounded-md border px-2.5 py-1 font-mono text-[10px] font-semibold tracking-wide transition ' +
                  (daysInput === String(p.days)
                    ? 'border-amber/50 bg-amber/10 text-amber-soft'
                    : 'border-void-border bg-void-raised text-slate-400 hover:border-slate-600')
                }
              >
                {p.label}
              </button>
            ))}
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={1}
                max={1500}
                value={daysInput}
                onChange={(e) => setDaysInput(e.target.value)}
                className="w-20 rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50"
              />
              <span className="font-mono text-[10px] text-slate-600">days</span>
            </div>
            <span className="font-mono text-[10px] text-slate-600">1h candles · the live timeframe</span>
            <button
              onClick={run}
              disabled={running || !krakenAssets || krakenAssets.length === 0}
              className="rounded-md border border-amber/40 bg-amber/10 px-3 py-1 font-mono text-[10px] font-bold tracking-wide text-amber-soft transition hover:bg-amber/20 disabled:opacity-50"
            >
              {running ? (progress ?? 'FETCHING…') : 'RUN BACKTEST'}
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-2">
            <div className="flex gap-1.5">
              {(['kraken', 'binance'] as const).map((s) => (
                <button
                  key={s}
                  onClick={() => {
                    setSource(s)
                    setError(null)
                  }}
                  className={
                    'rounded-md border px-2.5 py-1 font-mono text-[10px] font-bold tracking-wide transition ' +
                    (source === s
                      ? 'border-sky-500/50 bg-sky-500/10 text-sky-300'
                      : 'border-void-border bg-void-raised text-slate-400 hover:border-slate-600')
                  }
                >
                  {s === 'kraken' ? 'KRAKEN' : 'BINANCE'}
                </button>
              ))}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {source === 'kraken' ? (
                <select
                  value={krakenSymbol ?? ''}
                  onChange={(e) => setKrakenSymbol(e.target.value)}
                  disabled={!krakenAssets || krakenAssets.length === 0}
                  className="rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50 disabled:opacity-50"
                >
                  {krakenAssets === null && <option>loading…</option>}
                  {krakenAssets?.length === 0 && <option>no pairs found</option>}
                  {krakenAssets?.map((a) => (
                    <option key={a.pairKey} value={a.label}>
                      {a.label}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  value={symbol}
                  onChange={(e) => setSymbol(e.target.value)}
                  className="rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50"
                >
                  {REAL_DATA_ASSETS.map((a) => (
                    <option key={a.pair} value={a.pair}>
                      {a.label}
                    </option>
                  ))}
                </select>
              )}
              {DAY_PRESETS.map((p) => (
                <button
                  key={p.label}
                  onClick={() => setDaysInput(String(p.days))}
                  className={
                    'rounded-md border px-2.5 py-1 font-mono text-[10px] font-semibold tracking-wide transition ' +
                    (daysInput === String(p.days)
                      ? 'border-amber/50 bg-amber/10 text-amber-soft'
                      : 'border-void-border bg-void-raised text-slate-400 hover:border-slate-600')
                  }
                >
                  {p.label}
                </button>
              ))}
              <div className="flex items-center gap-1.5">
                <input
                  type="number"
                  min={1}
                  max={1500}
                  value={daysInput}
                  onChange={(e) => setDaysInput(e.target.value)}
                  className="w-20 rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50"
                />
                <span className="font-mono text-[10px] text-slate-600">days</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="font-mono text-[10px] text-slate-600">candles</span>
                {source === 'kraken' ? (
                  <select
                    value={krakenGranularity}
                    onChange={(e) => setKrakenGranularity(e.target.value as KrakenGranularity)}
                    className="rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50"
                  >
                    {KRAKEN_GRANULARITY_OPTIONS.map((g) => (
                      <option key={g} value={g}>
                        {g}
                      </option>
                    ))}
                  </select>
                ) : (
                  <select
                    value={granularity}
                    onChange={(e) => setGranularity(e.target.value as Granularity)}
                    className="rounded-md border border-void-border bg-void-raised px-2 py-1 font-mono text-[11px] text-slate-200 outline-none focus:border-amber/50"
                  >
                    {GRANULARITY_OPTIONS.map((g) => (
                      <option key={g} value={g}>
                        {g === 'auto' ? 'AUTO' : g}
                      </option>
                    ))}
                  </select>
                )}
              </div>
              <button
                onClick={run}
                disabled={running || (source === 'kraken' && !krakenSymbol)}
                className="rounded-md border border-amber/40 bg-amber/10 px-3 py-1 font-mono text-[10px] font-bold tracking-wide text-amber-soft transition hover:bg-amber/20 disabled:opacity-50"
              >
                {running ? 'FETCHING…' : 'RUN BACKTEST'}
              </button>
            </div>
          </div>
        )}

        {note && <p className="mt-2 font-mono text-[10px] text-amber-soft">{note}</p>}

        {error && (
          <p className="mt-2 font-mono text-[10px] text-loss">
            {error} — {source === 'kraken' || mode === 'basket' ? 'Kraken' : 'Binance'} may not list this pair, or
            the request was blocked (network/CORS/rate-limit).
          </p>
        )}

        {result && (
          <div className="mt-4">
            <div className="mb-2 flex items-center gap-1.5">
              <span
                className={
                  'rounded border px-1.5 py-0.5 font-mono text-[9px] font-bold tracking-wider ' +
                  (result.source === 'real'
                    ? 'border-sky-500/40 bg-sky-500/10 text-sky-300'
                    : 'border-void-border bg-void-raised text-slate-500')
                }
              >
                {result.source === 'real' ? `REAL · ${result.symbol}` : 'SYNTHETIC'}
              </span>
            </div>
            <div className="flex flex-wrap gap-x-6 gap-y-3">
              <Stat label="END EQUITY" value={formatUsd(result.endEquity)} />
              <Stat
                label="TOTAL P&L"
                value={`${formatSigned(result.totalPnl)} (${formatPct(result.totalPnlPct, 1)})`}
                positive={result.totalPnl >= 0}
              />
              {result.seedSpread && (
                <Stat
                  label={`RANGE · ${result.seedSpread.runs} SEEDS`}
                  value={`${formatPct(result.seedSpread.minPct, 1)} … ${formatPct(result.seedSpread.maxPct, 1)}`}
                />
              )}
              <Stat label="HIT RATE" value={`${result.hitRatePct.toFixed(1)}% · ${result.wins}W/${result.losses}L`} />
              <Stat
                label="PROFIT FACTOR"
                value={Number.isFinite(result.profitFactor) ? result.profitFactor.toFixed(2) : '∞'}
                positive={result.wins + result.losses > 0 ? result.profitFactor > 1 : undefined}
              />
              <Stat label="SHARPE" value={result.sharpe.toFixed(2)} />
              <Stat label="MAX DRAWDOWN" value={`${result.maxDrawdownPct.toFixed(1)}%`} />
              <Stat label="BEST / WORST TRADE" value={`${formatSigned(result.bestTradePnl)} / ${formatSigned(result.worstTradePnl)}`} />
              <Stat label="FILLS" value={result.fills.toLocaleString('en-US')} />
              <Stat label="TICKET CEILING BLOCKS" value={result.ticketCeilingBlocks.toLocaleString('en-US')} />
              <Stat label="KILL-SWITCH BLOCKS" value={result.killSwitchBlocks.toLocaleString('en-US')} positive={result.killSwitchBlocks === 0} />
            </div>
            <div className="mt-3">
              <Sparkline data={result.equityCurve} color={result.totalPnl >= 0 ? '#22c55e' : '#ef4444'} height={56} animate />
            </div>
            <p className="mt-1 font-mono text-[9px] text-slate-600">
              {result.ticks.toLocaleString('en-US')} decision ticks over {result.virtualHours.toLocaleString('en-US')}h simulated
            </p>
          </div>
        )}

        {history.length > 1 && (
          <div className="mt-4 border-t border-void-border pt-3">
            <div className="mb-1.5 font-mono text-[9px] tracking-wide text-slate-600">RECENT RUNS</div>
            <div className="space-y-1">
              {history.map((h, i) => (
                <div key={i} className="flex flex-wrap items-center gap-x-4 gap-y-0.5 font-mono text-[10px] text-slate-500">
                  <span className="w-16 truncate text-slate-400" title={h.source === 'real' ? h.symbol : undefined}>
                    {h.source === 'real' ? h.symbol : 'synth'}
                  </span>
                  <span className="w-14 text-slate-400">{h.virtualHours.toLocaleString('en-US')}h</span>
                  <span className={h.totalPnl >= 0 ? 'text-profit' : 'text-loss'}>{formatPct(h.totalPnlPct, 1)}</span>
                  <span>{h.hitRatePct.toFixed(0)}% hit</span>
                  <span>sharpe {h.sharpe.toFixed(2)}</span>
                  <span>dd {h.maxDrawdownPct.toFixed(1)}%</span>
                  <span>{h.fills.toLocaleString('en-US')} fills</span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </section>
  )
}

function clampBasketCount(n: number): number {
  if (!Number.isFinite(n)) return DEFAULT_BASKET_ASSETS
  return Math.min(MAX_BASKET_ASSETS, Math.max(2, Math.round(n)))
}

function Stat({ label, value, positive }: { label: string; value: string; positive?: boolean }) {
  return (
    <div className="flex min-w-[120px] flex-col gap-0.5">
      <span className="font-mono text-[9px] tracking-wider text-slate-600">{label}</span>
      <span
        className={
          'font-mono text-sm font-bold ' +
          (positive === undefined ? 'text-slate-100' : positive ? 'text-profit' : 'text-loss')
        }
      >
        {value}
      </span>
    </div>
  )
}
