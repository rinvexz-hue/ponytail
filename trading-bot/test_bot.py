"""Stress tests for the bot, offline, on the real historical candles in data/.
Run: python3 test_bot.py     (no exchange, no keys, no network)
"""
import tempfile

import pandas as pd
import yaml

import backtest as B
import bot
import strategy as S

CFG = yaml.safe_load(open("config.yaml"))
MAP = {"BTC/EUR": "BTCUSDT", "ETH/EUR": "ETHUSDT", "SOL/EUR": "SOLUSDT"}
DATA = B.load(MAP.values())


class FakeExchange:
    """Serves historical candles up to `now`, like Kraken's OHLC endpoint (max 720)."""

    def __init__(self):
        self.now, self.data, self.fail = None, {k: v.copy() for k, v in DATA.items()}, False

    def fetch_ohlcv(self, symbol, tf, limit=720):
        if self.fail:
            raise TimeoutError("simulated API timeout")
        df = self.data[MAP[symbol]]
        if tf == "1d":
            df = df.resample("1D").agg(dict(open="first", high="max", low="min", close="last", volume="sum"))
        df = df[df.index < self.now].tail(limit)
        return [[int(t.value // 10**6), *r] for t, r in zip(df.index, df.to_numpy().tolist())]


def new_bot(ex, db=None):
    j = bot.Journal(db or tempfile.mktemp(suffix=".sqlite"))
    return bot.Bot(CFG, ex, j), j


def run(b, ex, start, end):
    for now in pd.date_range(start, end, freq="4h", tz="UTC"):
        ex.now = now + pd.Timedelta(minutes=1)
        b.step(ex.now)


def closed(j):
    return [r for r in j.db.execute("select symbol, data from events where kind='trade_closed'")]


bot.notify = lambda text: None  # keep test output quiet

# 1. live loop == backtest: same trades over a 1-year window
ex = FakeExchange()
b, j = new_bot(ex)
run(b, ex, "2024-01-01", "2024-12-31")
bt = B.run(DATA, b.p, b.rules, start="2024-01-01", end="2024-12-31 04:00").trades
live_n = len(closed(j)) + len(b.positions)
print(f"bot trades {live_n} vs backtest {len(bt) + 0}")
assert abs(live_n - len(bt)) <= 2, "bot and backtest disagree"

# 2. duplicate order: running the same cycle twice must not buy twice
ex = FakeExchange()
b, j = new_bot(ex)
t = next(t for t in DATA["BTCUSDT"].index[15000:] if S.indicators(DATA["BTCUSDT"].loc[:t], b.p)["long_sig"].iloc[-1])
ex.now = t + pd.Timedelta(hours=4, minutes=1)
b.step(ex.now)
b.positions.clear()  # pretend state was lost mid-cycle
b.step(ex.now)
n = j.db.execute("select count(*) from events where kind='trade_opened'").fetchone()[0]
assert n == 1, f"duplicate entry: {n}"

# 3. restart mid-trade: a fresh process picks up the open position from the journal
ex = FakeExchange()
db = tempfile.mktemp(suffix=".sqlite")
b, j = new_bot(ex, db)
run(b, ex, "2024-02-01", "2024-03-01")
assert b.positions, "expected an open position in Feb 2024 (BTC breakout)"
b2, _ = new_bot(ex, db)
assert b2.positions == b.positions and b2.broker.cash() == b.broker.cash()

# 4. flash crash -20% gap through the stop: fill at the (bad) open, not at the stop
sym, pos = next(iter(b2.positions.items()))
c = DATA[MAP[sym]]
t_next = c.index[c.index > pd.Timestamp(pos["checked"])][0]
ex.data[MAP[sym]].loc[t_next, ["open", "low", "close"]] = pos["stop"] * 0.8
ex.now = t_next + pd.Timedelta(hours=4, minutes=1)
b2.step(ex.now)
last = closed(b2.j)[-1]
assert sym not in b2.positions and '"reason": "stop"' in last[1]
assert abs(yaml.safe_load(last[1])["exit"] / (pos["stop"] * 0.8) - 1) < 0.001

# 5. stale feed: data 12h old -> no trading
ex = FakeExchange()
b, j = new_bot(ex)
ex.now = pd.Timestamp("2024-03-01", tz="UTC")
b.step(ex.now + pd.Timedelta(hours=12))
assert not b.positions and j.get("equity")["eq"] == CFG["paper_capital_eur"]

# 6. API timeout: step raises, nothing half-written
ex.fail = True
try:
    b.step(ex.now)
    raise AssertionError("timeout not raised")
except TimeoutError:
    pass
assert not b.positions

# 7. Shield: size never exceeds 50% of equity, total open risk never over 3%
r = S.RiskRules()
q = S.size_order(r, 10_000, 100, 99.9, 0, 0)  # absurdly tight stop would mean 1000 units
assert q * 100 <= 5_000 + 1e-6
q = S.size_order(r, 10_000, 100, 90, 0, open_risk=250)
assert q * 10 + 250 <= 300 + 1e-6

# 8. kill switch: -20% from peak flattens everything and stops trading
ex = FakeExchange()
b, j = new_bot(ex)
run(b, ex, "2024-02-01", "2024-02-20")
assert b.positions
b.broker._add_cash(-0.3 * b.brk.peak)  # simulate a loss
ex.now += pd.Timedelta(hours=4)
b.step(ex.now)
assert b.brk.killed and not b.positions

# 9. partial fill on the live broker: only the filled amount is protected by the stop
class FakeKraken:
    markets = {}
    def amount_to_precision(self, s, q): return q
    def price_to_precision(self, s, p): return p
    def create_order(self, *a, **k):
        self.last = (a, k)
        return {"id": "o1"}
    def fetch_order(self, oid, s): return {"status": "closed", "filled": 0.5, "average": 100.0, "fee": {"cost": 0.2}}
kb = bot.KrakenBroker(FakeKraken())
filled, avg, fee = kb.buy("BTC/EUR", 1.0, 100.0, "cid")
assert filled == 0.5
kb.place_stop("BTC/EUR", filled, 90, "cid2")
args = kb.ex.last[0]  # create_order(symbol, type, side, amount, price, params)
assert args[3] == 0.5 and args[5]["stopLossPrice"] == 90

print("all stress tests passed")
