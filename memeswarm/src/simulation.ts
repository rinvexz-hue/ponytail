// PACKHUNT live engine: paper trades on real pump.fun prices. No order is ever
// placed. Everything on screen is measured; nothing here uses randomness.
//
// Two loops:
//  - Hourly round: list the PumpSwap pools just before the hour closes, then
//    read BTC and each coin's candles right after it, and judge every coin the
//    moment its candles are in. All rules live in strategy.ts.
//  - Quote poll (20s): live price and liquidity, for exits and the display.

import type {
  ActionType,
  AgentId,
  AgentState,
  AgentStatus,
  Candle,
  ContractState,
  EventListener,
  LogEntry,
  Position,
  ScopeCoin,
  SimEvent,
  SimState,
  TickListener,
} from './types'
import { AGENT_IDS } from './lib/agents'
import { fetchBars, fetchBtcChange, fetchContractProblems, fetchPumpPools, fetchQuotes } from './lib/marketData'
import type { Pool, Quote } from './lib/marketData'
import { loadPersistedState, savePersistedState } from './persistence'
import type { HeldCoin } from './persistence'
import { clamp, mean, sleep, uid } from './lib/math'
import {
  HOUR,
  applyBar,
  applyExit,
  examStats,
  halfLevel,
  liveExit,
  marketProblem,
  openTrade,
  readSignal,
  replay,
  riskGate,
  sellProceeds,
  signalOk,
  stopLevel,
  ticketFor,
} from './strategy'
import type { Bar, ClosedTrade, ReplayResult, Sale } from './strategy'
import { RULES, SEED_EQUITY } from './tuning'

const TICK_MS = 1000
const POLL_MS = 20_000
const POLL_GAP_MS = 5 * 60_000 // longer without quotes (sleep, closed tab) means exits may have been missed
const CLOSE_GRACE_MS = 60_000 // let the last candle settle before reading it
const LIST_LEAD_MS = 3 * 60_000 // the pool list takes up to 10 calls: read it before the close
const RETRY_MS = 60_000
const LATE_CANDLE_MS = 30_000 // wait before looking again for a candle that isn't published yet
const MAX_CANDLE_COINS = 40 // 40 calls at 5 a minute fit inside RULES.entryWindowMs
const CONTRACT_TTL_MS = HOUR
const ACTIVE_MS = 3500 // how long an agent shows as busy after doing something
const CANDLE_COUNT = 24
const SPARKLINE_LEN = 30
const LOG_MAX = 60

const hourStart = (t: number) => Math.floor(t / HOUR) * HOUR

interface Coin extends Pool {
  bars: Bar[]
  contract: { problems: string[] | null; at: number } // problems null: not read
  judgedHour: number // open time of the last closed hour this coin was judged on
  failedAt: number // last time its candles couldn't be read, 0 when they could
  candleProblem: string | null
}

const SCAN_KEY = 'packhunt:scan'

function loadScan(): { pools: Pool[]; coins: Coin[] } | null {
  try {
    const s = JSON.parse(sessionStorage.getItem(SCAN_KEY) ?? 'null')
    return s?.hour === hourStart(Date.now()) && Array.isArray(s.pools) && Array.isArray(s.coins) ? s : null
  } catch {
    return null
  }
}

class SwarmEngine {
  private sessionStart = Date.now()
  private started = false
  private scanProblem: string | undefined // pool list or candles
  private quoteProblem: string | undefined // live prices

  // What the rounds found
  private poolsSeen = 0
  private poolsOfAge = 0
  private candidates: Coin[] = []
  private listed: Pool[] | null = null // the last complete pool list
  private coins = new Map<string, Coin>() // by mint; keeps candles between rounds
  private btc = new Map<number, number>()
  private ready = false
  private notes: string[] = [] // what this round's signals led to
  private nextCloseAt = hourStart(Date.now()) + HOUR
  private progress: { done: number; total: number } | null = null
  private lastDecision = 'The desk is already running in another tab. This one takes over when that tab closes.'

  // Live quotes
  private quotes = new Map<string, Quote>()
  private liquiditySeen = new Map<string, { at: number; usd: number }[]>() // held coins, last hour
  private lastPollAt = 0
  private watchedSince = Date.now()

  // The book
  private equity = SEED_EQUITY
  private peakEquity = SEED_EQUITY
  private volume = 0
  private fills = 0
  private trades: ClosedTrade[] = []
  private positions: HeldCoin[] = []
  private log: LogEntry[] = []
  private candles: Candle[] = []
  private volumeAtHour = 0 // `volume` when the current equity candle began

  private agents = Object.fromEntries(
    AGENT_IDS.map((id) => [id, { status: 'STANDBY' as AgentStatus, until: 0, startedAt: 0, value: 0, sparkline: [0, 0] }]),
  ) as Record<AgentId, { status: AgentStatus; until: number; startedAt: number; value: number; sparkline: number[] }>

  private tickListeners = new Set<TickListener>()
  private eventListeners = new Set<EventListener>()
  private lastPersistAt = 0

  constructor() {
    this.load()
  }

  private load() {
    const saved = loadPersistedState()
    if (saved) {
      this.equity = saved.equity
      this.peakEquity = saved.peakEquity
      this.volume = saved.volume
      this.fills = saved.fills
      this.trades = saved.trades
      this.positions = saved.positions
      this.log = saved.log
      this.candles = saved.candles
    } else {
      const flat = { open: this.equity, high: this.equity, low: this.equity, close: this.equity, volume: 0 }
      this.candles = Array.from({ length: CANDLE_COUNT }, (_, i) => ({ time: hourStart(Date.now()) - (CANDLE_COUNT - 1 - i) * HOUR, ...flat }))
    }
    this.volumeAtHour = this.volume - this.candles[this.candles.length - 1].volume
  }

  start(onTick: TickListener, onEvent: EventListener) {
    this.tickListeners.add(onTick)
    this.eventListeners.add(onEvent)
    if (this.started) return
    this.started = true
    // One desk per browser: two tabs would trade twice, overwrite each other's
    // balance and share one rate limit. A second tab waits, and takes over
    // with the latest saved state when the first one closes.
    const run = () => {
      this.load()
      this.lastDecision = 'listing pump.fun coins…'
      setInterval(() => this.tick(), TICK_MS)
      this.pollLoop()
      this.roundLoop()
      window.addEventListener('pagehide', () => this.persist())
      return new Promise<void>(() => undefined) // keeps the lock until the tab closes
    }
    if (navigator.locks) navigator.locks.request('packhunt-desk', run)
    else run()
  }

  private persist() {
    const { equity, peakEquity, volume, fills, trades, positions, log, candles } = this
    savePersistedState({ equity, peakEquity, volume, fills, trades, positions, log, candles })
  }

  private tick() {
    this.tickCandle()
    if (Date.now() - this.lastPersistAt > 4000) {
      this.lastPersistAt = Date.now()
      this.persist()
    }
    this.push()
  }

  private push() {
    const state = this.snapshot()
    this.tickListeners.forEach((l) => l(state))
  }

  private emit(event: SimEvent) {
    this.eventListeners.forEach((l) => l(event))
  }

  // ---------- hourly round ----------

  private async roundLoop() {
    for (let first = true; ; ) {
      try {
        this.notes = []
        await this.listPools(first)
        if (!first) await sleep(this.nextCloseAt + CLOSE_GRACE_MS - Date.now())
        // Fixed before reading: if reading runs past the next close, the next
        // round starts right away instead of skipping that hour.
        this.nextCloseAt = hourStart(Date.now()) + HOUR
        await this.readRound()
        this.ready = true
        if (this.notes.length === 0) {
          this.lastDecision = this.whyNothing()
          this.addLog('sniper', 'SKIP', '—', this.lastDecision)
        }
        first = false
        this.scanProblem = undefined
        // Coins whose candles were refused get another try, not another hour.
        while (this.unread().length > 0 && Date.now() + RETRY_MS < this.nextCloseAt - LIST_LEAD_MS) {
          await sleep(RETRY_MS)
          await this.readRound().catch(() => undefined) // still refused: the card says why
          if (this.notes.length === 0) this.lastDecision = this.whyNothing()
        }
        this.saveScan()
        await sleep(this.nextCloseAt - LIST_LEAD_MS - Date.now())
      } catch (e) {
        this.progress = null
        this.scanProblem = e instanceof Error ? e.message : 'market data unavailable'
        this.lastDecision = `no data, retrying in a minute (${this.scanProblem})`
        await sleep(RETRY_MS)
      }
    }
  }

  private async listPools(first: boolean) {
    this.work('scout', 'SCANNING', 10 * 60_000)
    // Just opened: judge each page's coins before listing the next page.
    // Later rounds list ahead of the hourly close, so there is nothing to read yet.
    const saved = first ? loadScan() : null
    if (saved) {
      for (const c of saved.coins) this.coins.set(c.mint, c)
      this.adopt(saved.pools)
      return
    }
    const { pools, problem } = await fetchPumpPools(async (soFar) => {
      if (!first) return
      this.adopt(soFar)
      await this.readRound()
      if (this.notes.length === 0) this.lastDecision = `${soFar.length} pump.fun coins found, looking for more…`
    })
    if (pools.length === 0) throw new Error('no pump.fun pools in the list')
    this.adopt(pools)
    this.listed = problem ? null : pools
    for (const mint of this.coins.keys()) {
      if (!this.candidates.some((c) => c.mint === mint) && !this.positions.some((p) => p.mint === mint)) this.coins.delete(mint)
    }
    this.read('scout', (this.candidates.length / pools.length) * 100)
    this.work('scout', 'EXECUTING')
    this.addLog('scout', 'SCAN', '—', `${pools.length} pump.fun pools listed, ${this.candidates.length} pass age, pool size and volume${problem ? ` (list incomplete: ${problem})` : ''}`)
  }

  // A reload within the same hour picks up here instead of spending minutes of
  // the rate limit on what was just read. Tab-only storage, so it can't crowd
  // out the saved balance.
  private saveScan() {
    if (!this.listed) return
    try {
      sessionStorage.setItem(SCAN_KEY, JSON.stringify({ hour: hourStart(Date.now()), pools: this.listed, coins: [...this.coins.values()] }))
    } catch {
      // too big or storage off: a reload reads everything again
    }
  }

  private unread() {
    return this.candidates.filter((c) => c.failedAt > 0)
  }

  private adopt(pools: Pool[]) {
    const now = Date.now()
    const ageOk = pools.filter((p) => now - p.createdAt >= RULES.minAgeH * HOUR && now - p.createdAt <= RULES.maxAgeH * HOUR)
    this.poolsSeen = pools.length
    this.poolsOfAge = ageOk.length
    // A close above the previous highs is by definition an up hour, so the
    // coins rising most get their candles read first.
    this.candidates = ageOk
      .filter((p) => !marketProblem((now - p.createdAt) / HOUR, p.liquidity, p.volume24h))
      .sort((a, b) => b.changeH1 - a.changeH1)
      .slice(0, MAX_CANDLE_COINS)
      .map((p) => this.track(p))
  }

  private track(p: Pool): Coin {
    const known = this.coins.get(p.mint)
    const coin: Coin =
      known?.address === p.address
        ? { ...known, ...p }
        : { ...p, bars: [], contract: { problems: null, at: 0 }, judgedHour: 0, failedAt: 0, candleProblem: null }
    this.coins.set(p.mint, coin)
    return coin
  }

  // Reads and judges every coin that wasn't yet judged on the last closed hour.
  private async readRound() {
    const lastHour = hourStart(Date.now()) - HOUR
    if (!this.btc.has(lastHour)) {
      this.work('sentiment', 'EXECUTING')
      this.btc = await fetchBtcChange().catch(() => this.btc) // old map lacks this hour, which means no entries; exits go on
      const btcNow = this.btc.get(lastHour)
      if (btcNow !== undefined) this.read('sentiment', btcNow)
      this.addLog('sentiment', 'CHECK', 'BTC', btcNow === undefined ? 'no BTC candle from Kraken: no entries this hour' : `${btcNow.toFixed(2)}% in the last closed hour (Kraken)`)
    }

    // Coins in the book first: their exits matter more than new entries.
    const queue = [...new Set([...this.positions.map((p) => this.heldCoin(p)), ...this.candidates])].filter((c) => c.judgedHour !== lastHour && Date.now() - c.failedAt >= RETRY_MS)
    if (this.notes.length === 0) this.lastDecision = 'judging each coin as its candles come in'
    const retried = new Set<Coin>()
    let read = 0
    let done = 0
    for (const coin of queue) {
      this.progress = { done, total: queue.length }
      if (retried.size > 0 && coin === [...retried][0]) await sleep(LATE_CANDLE_MS)
      try {
        await this.readBars(coin)
        read += 1
        const late = coin.bars.length > 0 && coin.bars[coin.bars.length - 1].time < lastHour
        if (late && !retried.has(coin) && Date.now() - lastHour - HOUR < RULES.entryWindowMs) {
          retried.add(coin)
          queue.push(coin) // the last hour isn't published yet: look again at the end
        } else coin.judgedHour = lastHour
        const note = this.candidates.includes(coin) ? await this.judge(coin) : null
        if (note) {
          this.notes.push(note)
          this.lastDecision = this.notes.join(', ')
        }
      } catch (e) {
        coin.failedAt = Date.now() // keeps its old candles, which are too old to trade on
        coin.candleProblem = `${e instanceof Error ? e.message : 'no candles'}, trying again`
      }
      done += 1
      if (read === 0 && done >= 3) throw new Error('candles unavailable')
      this.work('scout', 'EXECUTING')
    }
    this.progress = null
  }

  private heldCoin(p: HeldCoin): Coin {
    return (
      this.coins.get(p.mint) ??
      this.track({ address: p.pool, mint: p.mint, symbol: p.symbol, createdAt: p.createdAt, liquidity: p.liquidity, volume24h: 0, changeH1: 0 })
    )
  }

  private async readBars(coin: Coin) {
    const bars = await fetchBars(coin.address, coin.mint)
    coin.bars = bars.filter((b) => b.time + HOUR > coin.createdAt)
    coin.failedAt = 0
    coin.candleProblem = coin.bars.length > RULES.volumeBars ? null : `${coin.bars.length} hours of trading, needs ${RULES.volumeBars + 1}`
    this.applyClosedBars(coin)
  }

  private whyNothing(): string {
    const gate = riskGate(this.trades, this.equity, Date.now())
    if (gate.blocked) return `no entries: ${gate.blocked}`
    if (this.btcProblem()) return `no entries: ${this.btcProblem()}`
    if (this.unread().length > 0) return `candles of ${this.unread().map((c) => c.symbol).join(', ')} were refused, trying again every minute`
    const best = this.buildScope().find((c) => !c.held)
    return best ? `no coin passed every check; closest was ${best.symbol} with ${best.passed} of 4` : 'no pump.fun coin passes age, pool size and volume'
  }

  private btcProblem(): string | null {
    const change = this.btc.get(hourStart(Date.now()) - HOUR)
    if (change === undefined) return 'BTC hour not read'
    return change <= -RULES.maxBtcDropPct ? 'BTC fell more than 3% in the last hour' : null
  }

  // Reads the contract (at most once an hour per coin) and buys when every
  // rule passes. Returns a line about it when there was a signal, else null.
  private async judge(coin: Coin): Promise<string | null> {
    const i = coin.bars.length - 1
    const signal = readSignal(coin.bars, i)
    if (!signal || !signal.pullbackOk) return null

    if (coin.contract.problems === null || Date.now() - coin.contract.at > CONTRACT_TTL_MS) {
      this.work('risk', 'EXECUTING')
      const problems = await fetchContractProblems(coin.mint, coin.address).catch(() => null)
      if (problems?.length && coin.contract.problems === null) this.addLog('risk', 'CHECK', coin.symbol, `refused: ${problems.join(', ')}`)
      coin.contract = { problems, at: Date.now() }
      const checked = [...this.coins.values()].filter((c) => c.contract.problems !== null)
      if (checked.length > 0) this.read('risk', (checked.filter((c) => c.contract.problems!.length === 0).length / checked.length) * 100)
    }

    if (!signalOk(signal) || coin.contract.problems?.length) return null
    if (this.positions.some((p) => p.mint === coin.mint)) return null

    const skip = (reason: string) => {
      this.addLog('sniper', 'SKIP', coin.symbol, `signal, but ${reason}`)
      return `${coin.symbol} had a signal, but ${reason}`
    }
    if (coin.contract.problems === null) return skip('RugCheck gave no answer about the contract')
    if (Date.now() - coin.bars[i].time - HOUR > RULES.entryWindowMs) return skip('it is older than 15 minutes')
    const gate = riskGate(this.trades, this.equity, Date.now())
    if (gate.blocked) return skip(gate.blocked)
    if (this.btcProblem()) return skip(this.btcProblem()!)
    if (this.positions.length >= RULES.maxOpen) return skip(`${RULES.maxOpen} trades are already open`)

    // Fill at a quote taken now, never at the candle's close.
    const quote = (await fetchQuotes([coin]).catch(() => new Map<string, Quote>())).get(coin.mint)
    if (!quote) return skip('there is no live price')
    if (quote.liquidity < RULES.minLiquidityUsd) return skip('the pool is under $50K now')
    if (Math.abs(quote.price / signal.close - 1) * 100 > RULES.maxDriftPct) return skip('the price moved more than 10% since the close')

    const ticket = ticketFor(this.equity, quote.liquidity, gate.sizeMult)
    this.quotes.set(coin.mint, quote)
    this.positions.push({
      ...openTrade(ticket, quote.price, quote.liquidity, Date.now(), coin.bars[i].time),
      mint: coin.mint,
      pool: coin.address,
      symbol: coin.symbol,
      createdAt: coin.createdAt,
      liquidity: quote.liquidity,
    })
    this.fills += 1
    this.volume += ticket
    this.work('sniper', 'EXECUTING')
    this.addLog('sniper', 'BUY', coin.symbol, `${signal.pullbackPct.toFixed(0)}% under its high, broke out on ${signal.volumeX.toFixed(1)}x volume`)
    this.persist()
    return `bought ${coin.symbol}`
  }

  // ---------- exits ----------

  // Applies candles that closed since the last look, including those that
  // closed while the tab was shut. The candle the trade was opened in also
  // holds prices from before the entry, so only its close counts.
  private applyClosedBars(coin: Coin) {
    const p = this.positions.find((x) => x.mint === coin.mint)
    if (!p) return
    for (const bar of coin.bars.filter((b) => b.time > p.lastBar)) {
      const sales = applyBar(p, bar, bar.time >= this.watchedSince || bar.time <= p.openedAt, p.liquidity)
      for (const sale of sales) this.book(p, sale, bar.time + HOUR)
      if (sales.some((s) => !s.exit.half)) return
    }
  }

  private checkLiveExits() {
    const now = Date.now()
    for (const p of [...this.positions]) {
      const q = this.quotes.get(p.mint)
      if (!q || now - q.at > POLL_MS * 3) continue // no fresh price: never sell at a stale one
      const seen = (this.liquiditySeen.get(p.mint) ?? []).filter((r) => now - r.at < HOUR)
      seen.push({ at: q.at, usd: q.liquidity })
      this.liquiditySeen.set(p.mint, seen)
      p.liquidity = q.liquidity
      const exit = liveExit(p, q.price, q.liquidity, Math.max(...seen.map((r) => r.usd)), now)
      if (exit) this.book(p, applyExit(p, exit, q.liquidity), now)
    }
  }

  private book(p: HeldCoin, { exit, proceeds, pnl }: Sale, at: number) {
    this.equity += pnl
    this.fills += 1
    this.volume += proceeds
    this.work('exit', 'EXECUTING')
    this.addLog('exit', 'SELL', p.symbol, exit.reason, pnl)
    if (!exit.half) {
      this.positions = this.positions.filter((x) => x !== p)
      this.liquiditySeen.delete(p.mint)
      this.trades.push({ symbol: p.symbol, closedAt: at, pnl: p.realized, pnlPct: (p.realized / p.fullTicket) * 100 })
      this.trades.sort((a, b) => a.closedAt - b.closedAt) // exits caught up after a gap arrive per coin, not in order
    }
    this.emit(pnl > 0 ? { type: 'profit', agentId: 'exit', pnl } : { type: 'loss', agentId: 'exit', pnl })
    if (this.equity > this.peakEquity) {
      this.peakEquity = this.equity
      this.emit({ type: 'ath', equity: this.equity })
    }
    if (riskGate(this.trades, this.equity, Date.now()).blocked) this.emit({ type: 'riskFlag', agentId: 'risk' })
    this.persist()
  }

  // ---------- quotes ----------

  private async pollLoop() {
    for (;;) {
      await this.poll().catch((e) => {
        this.quoteProblem = e instanceof Error ? e.message : 'quotes unavailable'
      })
      await sleep(POLL_MS)
    }
  }

  private async poll() {
    const watch = [...this.positions.map((p) => ({ address: p.pool, mint: p.mint })), ...this.candidates.filter((c) => !this.positions.some((p) => p.mint === c.mint))]
    if (watch.length === 0) {
      this.lastPollAt = Date.now() // nothing held, so nothing was missed
      return
    }
    const fresh = await fetchQuotes(watch)
    if (fresh.size === 0) throw new Error('DexScreener returned no prices')
    for (const [mint, q] of fresh) this.quotes.set(mint, q)
    this.quoteProblem = undefined
    if (Date.now() - this.lastPollAt > POLL_GAP_MS) {
      // First look in a while: settle what happened in between before acting
      // on today's price, or a missed stop would be booked at the wrong level.
      this.watchedSince = Date.now()
      for (const p of [...this.positions]) await this.readBars(this.heldCoin(p)).catch(() => undefined)
    }
    this.lastPollAt = Date.now()
    this.checkLiveExits()

    const quotes = [...fresh.values()]
    const buys = quotes.reduce((s, q) => s + q.buysH1, 0)
    const sells = quotes.reduce((s, q) => s + q.sellsH1, 0)
    if (buys + sells > 0) this.read('whalewatch', ((buys - sells) / (buys + sells)) * 100)
    this.read('liquidity', mean(watch.flatMap((c) => (fresh.has(c.mint) && this.coins.get(c.mint)?.liquidity ? [(fresh.get(c.mint)!.liquidity / this.coins.get(c.mint)!.liquidity - 1) * 100] : []))))
    this.read('sniper', this.buildScope().reduce((best, c) => Math.max(best, c.passed * 25), 0))
    this.read('exit', this.positions.length > 0 ? mean(this.buildPositions().map((p) => p.unrealizedPnlPct)) : 0)
    this.read('treasury', (this.equity / SEED_EQUITY - 1) * 100)
    this.work('whalewatch', 'SCANNING')
    this.work('liquidity', 'SCANNING')
    if (this.positions.length > 0) this.work('exit', 'GUARDING')
  }

  // ---------- display ----------

  private work(id: AgentId, status: AgentStatus, ms = ACTIVE_MS) {
    const a = this.agents[id]
    a.status = status
    a.until = Date.now() + ms
    if (status === 'EXECUTING') a.startedAt = Date.now()
  }

  private read(id: AgentId, value: number) {
    const a = this.agents[id]
    a.value = value
    a.sparkline = [...a.sparkline, value].slice(-SPARKLINE_LEN)
  }

  private addLog(agentId: AgentId, action: ActionType, token: string, reason: string, pnl: number | null = null) {
    this.log = [{ id: uid(), timestamp: Date.now(), agentId, action, token, reason, pnl }, ...this.log].slice(0, LOG_MAX)
  }

  // One candle per clock hour of realized equity. Hours with the tab closed
  // are filled flat.
  private tickCandle() {
    const close = this.equity
    let last = this.candles[this.candles.length - 1]
    while (last.time < hourStart(Date.now())) {
      last = { time: last.time + HOUR, open: last.close, high: last.close, low: last.close, close: last.close, volume: 0 }
      this.candles = [...this.candles, last].slice(-CANDLE_COUNT)
      this.volumeAtHour = this.volume
    }
    const volume = this.volume - this.volumeAtHour
    this.candles = [...this.candles.slice(0, -1), { ...last, close, high: Math.max(last.high, close), low: Math.min(last.low, close), volume }]
  }

  private buildScope(): ScopeCoin[] {
    const held = new Set(this.positions.map((p) => p.mint))
    const shown = [...this.coins.values()].filter((c) => held.has(c.mint) || this.candidates.includes(c))
    return shown
      .map((c): ScopeCoin => {
        const q = this.quotes.get(c.mint)
        const s = readSignal(c.bars, c.bars.length - 1)
        const problems = c.contract.problems
        const contract: ContractState = problems === null ? (c.contract.at > 0 ? 'unread' : 'pending') : problems.length > 0 ? 'refused' : 'clean'
        return {
          mint: c.mint,
          symbol: c.symbol,
          price: q?.price ?? null,
          changeH1: q?.changeH1 ?? c.changeH1,
          liquidity: q?.liquidity ?? c.liquidity,
          ageH: (Date.now() - c.createdAt) / HOUR,
          contract,
          contractProblems: problems ?? [],
          candleProblem: c.candleProblem,
          signal: s && {
            pullbackPct: s.pullbackPct,
            pullbackOk: s.pullbackOk,
            toBreakoutPct: (s.close / s.level - 1) * 100,
            breakoutOk: s.breakoutOk,
            volumeX: s.volumeX,
            volumeOk: s.volumeOk,
            closedAt: c.bars[c.bars.length - 1].time + HOUR,
          },
          passed: [contract === 'clean', s?.pullbackOk, s?.breakoutOk, s?.volumeOk].filter(Boolean).length,
          held: held.has(c.mint),
        }
      })
      .sort((a, b) => Number(b.held) - Number(a.held) || b.passed - a.passed || (b.signal?.toBreakoutPct ?? -Infinity) - (a.signal?.toBreakoutPct ?? -Infinity))
  }

  // Each step counts only coins that passed the ones before it.
  private buildFunnel(scope: ScopeCoin[]) {
    const steps: { label: string; count: number }[] = [
      { label: 'PUMP.FUN POOLS', count: this.poolsSeen },
      { label: 'AGE 1-30 DAYS', count: this.poolsOfAge },
      { label: 'POOL + VOLUME', count: this.candidates.length },
    ]
    let left = scope.filter((c) => this.candidates.some((x) => x.mint === c.mint))
    const step = (label: string, ok: (c: ScopeCoin) => boolean | undefined) => {
      left = left.filter(ok)
      steps.push({ label, count: left.length })
    }
    step('30-60% UNDER HIGH', (c) => c.signal?.pullbackOk)
    step('CLEAN CONTRACT', (c) => c.contract === 'clean')
    step('BREAKOUT', (c) => c.signal?.breakoutOk)
    step('VOLUME 2X', (c) => c.signal?.volumeOk)
    return steps
  }

  private buildPositions(): Position[] {
    return this.positions.map((p) => {
      const q = this.quotes.get(p.mint)
      const unrealizedPnl = q ? sellProceeds(p.units, q.price, q.liquidity) - p.ticket : 0
      return {
        mint: p.mint,
        token: p.symbol,
        entryPrice: p.entry,
        currentPrice: q?.price ?? null,
        quoteAgeMs: q ? Date.now() - q.at : null,
        notional: p.ticket,
        unrealizedPnl,
        unrealizedPnlPct: (unrealizedPnl / p.ticket) * 100,
        stopPrice: stopLevel(p),
        halfPrice: halfLevel(p),
        halfSold: p.halfSold,
        closesAt: p.openedAt + RULES.maxHoldH * HOUR,
      }
    })
  }

  // Runs the live rules over every candle loaded so far.
  replay(): ReplayResult {
    return replay([...this.coins.values()].filter((c) => c.bars.length > RULES.volumeBars), this.btc)
  }

  snapshot(): SimState {
    const now = Date.now()
    const scope = this.buildScope()
    const gate = riskGate(this.trades, this.equity, now)
    const series = [SEED_EQUITY]
    for (const t of this.trades.slice(0, -1)) series.push(series[series.length - 1] + t.pnl)
    series.push(this.equity)
    const totalPnl = this.equity - SEED_EQUITY
    return {
      sessionStart: this.sessionStart,
      // No live prices is worse than a missed scan: exits depend on them.
      marketStatus: this.quoteProblem ? 'error' : this.scanProblem ? (this.quotes.size > 0 ? 'degraded' : 'error') : this.quotes.size > 0 || this.ready ? 'live' : 'connecting',
      marketStatusDetail: this.quoteProblem ?? this.scanProblem,
      scan: {
        ready: this.ready,
        nextCloseAt: this.nextCloseAt,
        lastDecision: this.lastDecision,
        progress: this.progress,
        btcChange: this.btc.get(hourStart(now) - HOUR) ?? null,
        funnel: this.buildFunnel(scope),
      },
      scope,
      tickers: scope.flatMap((c) => {
        const q = this.quotes.get(c.mint)
        return q ? [{ mint: c.mint, symbol: c.symbol, price: q.price, changePct: q.changeH24 }] : []
      }),
      agents: Object.fromEntries(
        AGENT_IDS.map((id) => {
          const a = this.agents[id]
          const status = a.until > now ? a.status : id === 'risk' && gate.blocked ? 'GUARDING' : 'STANDBY'
          return [id, { id, status, value: a.value, sparkline: a.sparkline, justExecuted: now - a.startedAt < TICK_MS } satisfies AgentState]
        }),
      ) as Record<AgentId, AgentState>,
      candles: this.candles,
      movingAverage: this.candles.map((_, i) => mean(this.candles.slice(Math.max(0, i - 4), i + 1).map((c) => c.close))),
      kpis: {
        netEquity: this.equity,
        netEquitySeries: series.slice(-60),
        seedEquity: SEED_EQUITY,
        totalPnl,
        totalPnlPct: (totalPnl / SEED_EQUITY) * 100,
        pnlSeries: series.slice(-60).map((v) => v - SEED_EQUITY),
        volume: this.volume,
        fills: this.fills,
      },
      exam: examStats(this.trades),
      positions: this.buildPositions(),
      log: this.log,
      risk: {
        blocked: gate.blocked,
        halfSize: gate.sizeMult < 1,
        open: this.positions.length,
        maxOpen: RULES.maxOpen,
        exposurePct: (this.positions.reduce((s, p) => s + p.ticket, 0) / this.equity) * 100,
        dayStopUsedPct: clamp((-gate.dayPnlPct / RULES.dayStopPct) * 100, 0, 100),
      },
    }
  }
}

export const swarmEngine = new SwarmEngine()
