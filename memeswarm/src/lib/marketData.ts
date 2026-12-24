// Read-only market data. Four keyless public APIs, no wallet, no signing, no
// order endpoint anywhere:
//  - GeckoTerminal: the list of PumpSwap pools and their hourly candles
//  - DexScreener:   live price and liquidity
//  - RugCheck:      the contract report
//  - Kraken:        BTC by the hour, for the market guard
//
// Everything that comes back is untrusted input: parsers return null for
// anything incomplete, and callers treat null as "no".

import { RULES } from '../tuning'
import { sleep } from './math'
import { HOUR } from '../strategy'
import type { Bar } from '../strategy'

const num = (v: unknown): number => (v === null || v === undefined || v === '' ? NaN : Number(v))

// Direct call first. If the browser can't reach the host (CORS, blocker), the
// same path goes through the site's own rewrite (vercel.json / vite.config.ts).
const HOSTS = {
  gecko: 'https://api.geckoterminal.com',
  dex: 'https://api.dexscreener.com',
  rug: 'https://api.rugcheck.xyz',
  kraken: 'https://api.kraken.com',
} as const

class HttpError extends Error {
  constructor(
    host: string,
    readonly status: number,
  ) {
    super(status === 429 ? `${host}: rate limit reached` : `${host}: HTTP ${status}`)
  }
}

async function getJson(host: keyof typeof HOSTS, path: string): Promise<any> {
  const get = (base: string) => fetch(base + path, { signal: AbortSignal.timeout(20_000) })
  const res = await get(HOSTS[host]).catch(() => get(`/x/${host}`))
  if (!res.ok) throw new HttpError(host, res.status)
  return res.json().catch(() => {
    throw new Error(`${host}: unreadable answer`)
  })
}

// ---------- GeckoTerminal ----------

// Keyless access lets about 5 calls through per rolling minute and then refuses
// everything for up to a minute, whatever the documentation says. So 5 calls go
// out at once and the rest wait their turn. The call times are stored, because
// the limit keeps counting when the page is reloaded.
const GECKO_CALLS = 5
const GECKO_WINDOW_MS = 63_000
const GECKO_TRIES = 3
const GECKO_KEY = 'packhunt:gecko-calls'
let geckoQueue: Promise<unknown> = Promise.resolve()
let geckoCalls: number[] = loadCalls()

function loadCalls(): number[] {
  try {
    const t = JSON.parse(localStorage.getItem(GECKO_KEY) ?? '[]')
    return Array.isArray(t) ? t.filter((x) => Number.isFinite(x) && x <= Date.now()) : []
  } catch {
    return []
  }
}

async function geckoTurn() {
  if (geckoCalls.length >= GECKO_CALLS) await sleep(geckoCalls[geckoCalls.length - GECKO_CALLS] + GECKO_WINDOW_MS - Date.now())
  geckoCalls = [...geckoCalls, Date.now()].slice(-GECKO_CALLS)
  try {
    localStorage.setItem(GECKO_KEY, JSON.stringify(geckoCalls))
  } catch {
    // storage off: only a reload can then run into the limit
  }
}

function gecko(path: string): Promise<any> {
  const run = geckoQueue.then(async () => {
    for (let attempt = 1; ; attempt++) {
      await geckoTurn()
      try {
        return await getJson('gecko', `/api/v2/networks/solana${path}`)
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 429) || attempt === GECKO_TRIES) throw e
        await sleep(GECKO_WINDOW_MS)
      }
    }
  })
  geckoQueue = run.catch(() => undefined)
  return run
}

export interface Pool {
  address: string
  mint: string // the coin's identity; names are not unique and can be copied
  symbol: string
  createdAt: number
  liquidity: number
  volume24h: number
  changeH1: number
}

const ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/
// Names are free text written by strangers: drop invisible and
// direction-changing characters, keep it short.
const cleanName = (s: unknown) => String(s ?? '').replace(/\p{C}/gu, '').trim().slice(0, 14) || '?'

// Only pump.fun coins: traded on PumpSwap, where pump.fun coins graduate to,
// and carrying the "pump" ending pump.fun gives its mints.
// ponytail: that ending can be imitated by a determined scammer. The contract
// gate is what protects; this only narrows the list to pump.fun.
export function parsePools(json: any): Pool[] {
  return (Array.isArray(json?.data) ? json.data : []).flatMap((row: any) => {
    const a = row?.attributes
    const mint = String(row?.relationships?.base_token?.data?.id ?? '').replace(/^solana_/, '')
    const pool: Pool = {
      address: String(a?.address ?? ''),
      mint,
      symbol: cleanName(String(a?.name ?? '').split(' / ')[0]),
      createdAt: Date.parse(a?.pool_created_at),
      liquidity: num(a?.reserve_in_usd),
      volume24h: num(a?.volume_usd?.h24),
      changeH1: num(a?.price_change_percentage?.h1) || 0,
    }
    const valid =
      ADDRESS.test(pool.address) && ADDRESS.test(mint) && mint.endsWith('pump') && [pool.createdAt, pool.liquidity, pool.volume24h].every(Number.isFinite)
    return valid ? [pool] : []
  })
}

const MAX_PAGES = 10

// Highest 24h volume first, stopping once a page falls under the volume rule.
// Each page is handed over as it arrives; the next one waits until onPage is
// done with it.
export async function fetchPumpPools(onPage: (soFar: Pool[]) => Promise<void>): Promise<{ pools: Pool[]; problem?: string }> {
  const byMint = new Map<string, Pool>()
  let problem: string | undefined
  for (let page = 1; page <= MAX_PAGES; page++) {
    let json: any
    try {
      json = await gecko(`/dexes/pumpswap/pools?page=${page}&sort=h24_volume_usd_desc`)
    } catch (e) {
      if (page === 1) throw e
      problem = e instanceof Error ? e.message : 'no answer'
      break // a partial list still beats none
    }
    for (const p of parsePools(json)) {
      const known = byMint.get(p.mint)
      if (!known || p.liquidity > known.liquidity) byMint.set(p.mint, p) // one pool per coin: the deepest
    }
    await onPage([...byMint.values()])
    const rows: any[] = Array.isArray(json?.data) ? json.data : []
    if (rows.length === 0 || num(rows[rows.length - 1]?.attributes?.volume_usd?.h24) < RULES.minVolume24hUsd) break
  }
  return { pools: [...byMint.values()], problem }
}

// Closed candles only, oldest first.
export function parseBars(json: any, now: number): Bar[] {
  const rows: unknown[] = json?.data?.attributes?.ohlcv_list
  if (!Array.isArray(rows)) return []
  const byTime = new Map<number, Bar>()
  for (const r of rows as unknown[][]) {
    if (!Array.isArray(r)) continue
    const [ts, open, high, low, close, volume] = r.map(num)
    if (![ts, open, high, low, close, volume].every(Number.isFinite) || low <= 0 || ts * 1000 + HOUR > now) continue
    byTime.set(ts * 1000, { time: ts * 1000, open, high, low, close, volume })
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time)
}

// 1000 hourly candles (41 days) cover the whole life of any coin the rules
// allow, for the same single call as a week would cost.
export async function fetchBars(pool: string, mint: string): Promise<Bar[]> {
  return parseBars(await gecko(`/pools/${pool}/ohlcv/hour?limit=1000&currency=usd&token=${mint}`), Date.now())
}

// ---------- DexScreener ----------

export interface Quote {
  price: number
  liquidity: number
  changeH1: number
  changeH24: number
  buysH1: number
  sellsH1: number
  at: number
}

export function parseQuotes(json: any, now: number): Map<string, Quote> {
  const out = new Map<string, Quote>()
  for (const p of Array.isArray(json?.pairs) ? json.pairs : []) {
    const price = num(p?.priceUsd)
    const liquidity = num(p?.liquidity?.usd)
    if (!(price > 0) || !(liquidity >= 0)) continue
    out.set(`${p.pairAddress}:${p.baseToken?.address}`, {
      price,
      liquidity,
      changeH1: num(p?.priceChange?.h1) || 0,
      changeH24: num(p?.priceChange?.h24) || 0,
      buysH1: num(p?.txns?.h1?.buys) || 0,
      sellsH1: num(p?.txns?.h1?.sells) || 0,
      at: now,
    })
  }
  return out
}

const PAIRS_PER_CALL = 30

// Keyed by mint. A pool whose base token isn't the expected mint is left out.
export async function fetchQuotes(pools: { address: string; mint: string }[]): Promise<Map<string, Quote>> {
  const out = new Map<string, Quote>()
  for (let i = 0; i < pools.length; i += PAIRS_PER_CALL) {
    const chunk = pools.slice(i, i + PAIRS_PER_CALL)
    const quotes = parseQuotes(await getJson('dex', `/latest/dex/pairs/solana/${chunk.map((p) => p.address).join(',')}`), Date.now())
    for (const p of chunk) {
      const q = quotes.get(`${p.address}:${p.mint}`)
      if (q) out.set(p.mint, q)
    }
  }
  return out
}

// ---------- RugCheck ----------

// Every reason the contract fails, empty when it is clean. A field that can't
// be read is itself a reason: unknown never passes.
export function contractProblems(report: any, pool: string): string[] {
  const out: string[] = []
  const token = report?.token
  if (!token || token.mintAuthority === undefined || token.freezeAuthority === undefined) out.push('authorities unreadable')
  else {
    if (token.mintAuthority) out.push('new coins can be minted')
    if (token.freezeAuthority) out.push('wallets can be frozen')
  }
  if (report?.rugged === true) out.push('marked as rugged')

  // null is RugCheck's way of writing an empty list
  if (report?.risks === undefined) out.push('risks unreadable')
  for (const r of Array.isArray(report?.risks) ? report.risks : []) if (r?.level === 'danger') out.push(cleanRisk(r.name))

  const creatorPct = (num(report?.creatorBalance) / num(token?.supply)) * 100
  if (!Number.isFinite(creatorPct)) out.push('creator holding unreadable')
  else if (creatorPct >= RULES.maxCreatorPct) out.push(`creator holds ${creatorPct.toFixed(0)}%`)

  const holders = report?.topHolders
  if (!Array.isArray(holders) || holders.length === 0 || !report?.knownAccounts) out.push('holders unreadable')
  else {
    const isPool = (h: any) => [h?.address, h?.owner].some((a) => ['AMM', 'LOCKER'].includes(report.knownAccounts[a]?.type))
    const top10 = holders
      .filter((h: any) => !isPool(h))
      .slice(0, 10)
      .reduce((s: number, h: any) => s + num(h?.pct), 0)
    if (!Number.isFinite(top10)) out.push('holders unreadable')
    else if (top10 >= RULES.maxTop10Pct) out.push(`top 10 hold ${top10.toFixed(0)}%`)
  }

  const market = (Array.isArray(report?.markets) ? report.markets : []).find((m: any) => m?.pubkey === pool)
  const locked = num(market?.lp?.lpLockedPct)
  if (!Number.isFinite(locked)) out.push('liquidity lock unreadable')
  else if (locked < RULES.minLpLockedPct) out.push(`only ${locked.toFixed(0)}% of liquidity locked`)
  return out
}

const cleanRisk = (name: unknown) => String(name ?? 'danger flag').replace(/\p{C}/gu, '').slice(0, 40)

export async function fetchContractProblems(mint: string, pool: string): Promise<string[]> {
  return contractProblems(await getJson('rug', `/v1/tokens/${mint}/report`), pool)
}

// ---------- Kraken ----------

// BTC's change per closed hour in %, keyed by the candle's open time.
export function parseBtcChange(json: any, now: number): Map<number, number> {
  if (json?.error?.length) throw new Error(`kraken: ${json.error.join(', ')}`)
  const out = new Map<number, number>()
  for (const r of json?.result?.XXBTZUSD ?? []) {
    const time = num(r?.[0]) * 1000
    const change = (num(r?.[4]) / num(r?.[1]) - 1) * 100
    if (time + HOUR <= now && Number.isFinite(change)) out.set(time, change)
  }
  return out
}

export async function fetchBtcChange(): Promise<Map<number, number>> {
  return parseBtcChange(await getJson('kraken', '/0/public/OHLC?pair=XXBTZUSD&interval=60'), Date.now())
}
