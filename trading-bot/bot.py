"""24/7 trading bot: Scout (signals) -> Shield (risk) -> Pilot (orders) -> Journal (SQLite) -> report.

Runs once per closed 4h candle. Signal and risk code are the exact functions the backtest uses.
Usage:  python3 bot.py            (loop forever)
        python3 bot.py --once     (one cycle, for testing)
Secrets come from the environment (.env): KRAKEN_API_KEY, KRAKEN_API_SECRET,
TELEGRAM_TOKEN, TELEGRAM_CHAT_ID. Never put them in config.yaml.
"""
import json
import logging
import os
import sqlite3
import sys
import time
import urllib.parse
import urllib.request
import uuid
from dataclasses import asdict
from pathlib import Path

import pandas as pd
import yaml

import strategy as S

HERE = Path(__file__).parent
STATE = HERE / "state"  # journal + heartbeat; a docker volume so it survives restarts
log = logging.getLogger("bot")
TF_MS = {"4h": 4 * 3600_000, "1d": 86400_000}


# ------------------------------------------------------------------ Journal
class Journal:
    def __init__(self, path):
        self.db = sqlite3.connect(path)
        self.db.execute("create table if not exists events(ts text, kind text, symbol text, data text)")
        self.db.execute("create table if not exists kv(key text primary key, value text)")

    def log(self, kind, symbol="", **data):
        self.db.execute("insert into events values(?,?,?,?)",
                        (pd.Timestamp.now(tz="UTC").isoformat(), kind, symbol, json.dumps(data, default=str)))
        self.db.commit()
        log.info("%s %s %s", kind, symbol, data)

    def get(self, key, default=None):
        row = self.db.execute("select value from kv where key=?", (key,)).fetchone()
        return json.loads(row[0]) if row else default

    def put(self, key, value):
        self.db.execute("insert or replace into kv values(?,?)", (key, json.dumps(value, default=str)))
        self.db.commit()

    def since(self, kind, hours=24):
        t = (pd.Timestamp.now(tz="UTC") - pd.Timedelta(hours=hours)).isoformat()
        return [(r[0], r[1], json.loads(r[2])) for r in
                self.db.execute("select ts, symbol, data from events where kind=? and ts>=?", (kind, t))]


# ------------------------------------------------------------------ Brokers (Pilot)
def cid(*parts):
    """Deterministic client order id: retrying the same decision can never create a 2nd order."""
    return str(uuid.uuid5(uuid.NAMESPACE_URL, "/".join(map(str, parts))))


class PaperBroker:
    """Simulated fills on real prices, same cost model as the backtest."""

    def __init__(self, journal, capital, fee, slippage):
        self.j, self.fee, self.slip = journal, fee, slippage
        if self.j.get("paper_cash") is None:
            self.j.put("paper_cash", capital)

    def cash(self):
        return self.j.get("paper_cash")

    def _add_cash(self, x):
        self.j.put("paper_cash", self.cash() + x)

    def buy(self, symbol, qty, price, client_id):
        px = price * (1 + self.slip)
        fee = qty * px * self.fee
        self._add_cash(-(qty * px + fee))
        return qty, px, fee

    def sell(self, symbol, pos, price):
        px = price * (1 - self.slip)
        fee = pos["qty"] * px * self.fee
        self._add_cash(pos["qty"] * px - fee)
        return px, fee

    def place_stop(self, symbol, qty, stop, client_id):
        return "paper"

    def move_stop(self, symbol, pos, stop):
        return "paper"

    def cancel_stop(self, symbol, pos):
        pass

    def stop_fill(self, symbol, pos, candles):
        """Resting stop: fills at the stop, or at the open if a candle gapped through it."""
        after = candles[candles.index > pd.Timestamp(pos["checked"])]
        for _, c in after.iterrows():
            if c["low"] <= pos["stop"]:
                return self.sell(symbol, pos, min(c["open"], pos["stop"]))
        return None

    def reconcile(self, positions):
        return []


class KrakenBroker:
    """Real orders. API key must have: query funds, query/create/cancel orders. NO withdrawals."""

    def __init__(self, ex):
        self.ex = ex

    def cash(self):
        return float(self.ex.fetch_balance()["free"].get("EUR", 0.0))

    def buy(self, symbol, qty, price, client_id):
        qty = float(self.ex.amount_to_precision(symbol, qty))
        o = self.ex.create_order(symbol, "market", "buy", qty, None, {"clientOrderId": client_id})
        o = self._wait(o["id"], symbol)
        fee = float((o.get("fee") or {}).get("cost") or 0)
        return float(o["filled"] or 0), float(o["average"] or price), fee  # partial fills: use what filled

    def sell(self, symbol, pos, price):
        self.cancel_stop(symbol, pos)
        o = self.ex.create_order(symbol, "market", "sell", pos["qty"])
        o = self._wait(o["id"], symbol)
        return float(o["average"]), float((o.get("fee") or {}).get("cost") or 0)

    def place_stop(self, symbol, qty, stop, client_id):
        stop = float(self.ex.price_to_precision(symbol, stop))
        o = self.ex.create_order(symbol, "market", "sell", qty, None,
                                 {"stopLossPrice": stop, "clientOrderId": client_id})
        return o["id"]

    def move_stop(self, symbol, pos, stop):
        # ponytail: cancel+replace leaves a sub-second window without a stop; Kraken AmendOrder would close it
        self.cancel_stop(symbol, pos)
        return self.place_stop(symbol, pos["qty"], stop, cid(symbol, pos["entry_t"], "stop", stop))

    def cancel_stop(self, symbol, pos):
        try:
            self.ex.cancel_order(pos["stop_id"], symbol)
        except Exception as e:  # already filled/cancelled: stop_fill() will see it
            log.warning("cancel stop %s: %s", symbol, e)

    def stop_fill(self, symbol, pos, candles):
        o = self.ex.fetch_order(pos["stop_id"], symbol)
        if o["status"] == "closed":
            return float(o["average"]), float((o.get("fee") or {}).get("cost") or 0)
        if o["status"] == "canceled":  # someone/something removed our protection: put it back
            pos["stop_id"] = self.place_stop(symbol, pos["qty"], pos["stop"], cid(symbol, time.time()))
            raise RuntimeError(f"stop for {symbol} was cancelled outside the bot; re-placed")
        return None

    def reconcile(self, positions):
        """Exchange holdings must match the journal, else stop trading and ask the human."""
        bal = self.ex.fetch_balance()["total"]
        problems = []
        for sym in {s for s in self.ex.markets if s.endswith("/EUR")} & set(SYMBOLS):
            base = sym.split("/")[0]
            held = float(bal.get(base, 0) or 0)
            want = positions.get(sym, {}).get("qty", 0.0)
            min_amt = (self.ex.markets[sym]["limits"]["amount"] or {}).get("min") or 0
            if abs(held - want) > max(min_amt, 0.01 * want):
                problems.append(f"{sym}: beurs {held}, journaal {want}")
        return problems

    def _wait(self, oid, symbol, tries=10):
        for _ in range(tries):
            o = self.ex.fetch_order(oid, symbol)
            if o["status"] in ("closed", "canceled"):
                return o
            time.sleep(1)
        return o


# ------------------------------------------------------------------ Messages
def notify(text):
    tok, chat = os.getenv("TELEGRAM_TOKEN"), os.getenv("TELEGRAM_CHAT_ID")
    log.info("MSG: %s", text.replace("\n", " | "))
    if tok and chat:
        try:
            data = urllib.parse.urlencode({"chat_id": chat, "text": text}).encode()
            urllib.request.urlopen(f"https://api.telegram.org/bot{tok}/sendMessage", data, timeout=15)
        except Exception as e:
            log.error("telegram failed: %s", e)


# ------------------------------------------------------------------ Bot
SYMBOLS: list[str] = []


class Bot:
    def __init__(self, cfg, exchange, journal):
        global SYMBOLS
        SYMBOLS = cfg["symbols"]
        self.cfg, self.ex, self.j = cfg, exchange, journal
        self.p = S.Params(**cfg["strategy"])
        self.rules = S.RiskRules(**cfg["risk"])
        self.live = cfg["mode"] == "live"
        if self.live and cfg.get("go_live") != "go live":
            raise SystemExit('mode: live vereist go_live: "go live" in config.yaml')
        self.broker = KrakenBroker(exchange) if self.live else PaperBroker(
            journal, cfg["paper_capital_eur"], cfg["costs"]["fee"], cfg["costs"]["slippage"])
        self.positions = journal.get("positions", {})
        self.brk = S.Breakers(self.rules, **journal.get("breakers", {}))

    # -- Scout
    def candles(self, symbol, tf, now):
        rows = self.ex.fetch_ohlcv(symbol, tf, limit=720)
        df = pd.DataFrame(rows, columns=["ts", "open", "high", "low", "close", "volume"])
        df = df[df.ts + TF_MS[tf] <= now.value // 10**6]  # closed candles only
        df.index = pd.to_datetime(df.pop("ts"), unit="ms", utc=True)
        return df.astype(float)

    def save(self):
        self.j.put("positions", self.positions)
        b = asdict(self.brk)
        b.pop("rules")
        self.j.put("breakers", b)

    def equity(self, last):
        return self.broker.cash() + sum(p["qty"] * last[s] for s, p in self.positions.items())

    def close(self, sym, px, fee, reason):
        pos = self.positions.pop(sym)
        pnl = pos["qty"] * (px - pos["entry"]) - pos["fee"] - fee
        self.brk.on_trade_closed(pnl)
        self.j.log("trade_closed", sym, reason=reason, entry=pos["entry"], exit=px, qty=pos["qty"],
                   pnl=round(pnl, 2), R=round(pnl / pos["risk_amt"], 2))

    def step(self, now=None):
        now = now or pd.Timestamp.now(tz="UTC")
        if self.brk.killed:
            log.warning("kill switch active; waiting for a human (delete kv 'breakers' to reset)")
            return
        issues = self.broker.reconcile(self.positions)
        if issues:
            notify("STOP: beurs en journaal kloppen niet:\n" + "\n".join(issues) + "\nGeen nieuwe trades tot jij dit oplost.")
            return

        data, last = {}, {}
        for sym in SYMBOLS:
            c4 = self.candles(sym, self.cfg["timeframe"], now)
            d1 = self.candles(sym, "1d", now)["close"]
            age = now - (c4.index[-1] + pd.Timedelta(milliseconds=TF_MS["4h"])) if len(c4) else pd.Timedelta.max
            if age > pd.Timedelta(hours=8):  # older than 2 candles: feed is stale, do nothing
                notify(f"Let op: koersdata {sym} is {age} oud. Geen trades voor deze munt.")
                continue
            data[sym] = (c4, S.indicators(c4, self.p, d1))
            last[sym] = c4["close"].iloc[-1]

        # resting stops that were hit since the last cycle
        for sym in list(self.positions):
            if sym in data:
                fill = self.broker.stop_fill(sym, self.positions[sym], data[sym][0])
                if fill:
                    self.close(sym, *fill, reason="stop")

        eq = self.equity({s: last.get(s, p["entry"]) for s, p in self.positions.items()} | last)
        if self.brk.update(now, eq):
            for sym in list(self.positions):
                self.close(sym, *self.broker.sell(sym, self.positions[sym], last[sym]), reason="kill")
            self.save()
            notify(f"NOODSTOP: vermogen {eq:.0f} EUR is {self.rules.kill_dd:.0%} onder de top. "
                   "Alles verkocht, bot staat stil. Jij beslist wat er nu gebeurt.")
            return

        for sym, (c4, f) in data.items():
            bar_t, row = f.index[-1], f.iloc[-1]
            if sym in self.positions:
                pos = self.positions[sym]
                new = S.trail(1, pos["stop"], c4["close"].iloc[-1], row["atr"], self.p)
                if self.p.regime_exit and not row["bull"]:
                    self.close(sym, *self.broker.sell(sym, pos, last[sym]), reason="regime")
                    continue
                if new > pos["stop"]:
                    pos["stop_id"] = self.broker.move_stop(sym, pos, new)
                    pos["stop"] = new
                pos["checked"] = str(bar_t)
            elif row["long_sig"] and self.brk.can_enter():
                px = last[sym]
                stop = S.initial_stop(1, px, row["atr"], self.p)
                gross = sum(p["qty"] * last.get(s, p["entry"]) for s, p in self.positions.items())
                open_risk = sum(max(0.0, p["entry"] - p["stop"]) * p["qty"] for p in self.positions.values())
                qty = S.size_order(self.rules, eq, px, stop, gross, open_risk)
                if qty * px < 10:
                    self.j.log("skip", sym, why="Shield: te klein na risicolimieten", qty=qty)
                    continue
                key = cid(sym, bar_t, "entry")
                if self.j.get("done_" + key):  # idempotent: this decision was already executed
                    continue
                filled, avg, fee = self.broker.buy(sym, qty, px, key)
                self.j.put("done_" + key, True)
                if filled <= 0:
                    continue
                stop = S.initial_stop(1, avg, row["atr"], self.p)
                self.positions[sym] = dict(qty=filled, entry=avg, stop=stop, fee=fee, entry_t=str(bar_t),
                                           checked=str(bar_t), risk_amt=filled * (avg - stop) + 2 * fee,
                                           stop_id=self.broker.place_stop(sym, filled, stop, cid(key, "stop")))
                self.j.log("trade_opened", sym, qty=filled, entry=avg, stop=round(stop, 2),
                           risk_eur=round(filled * (avg - stop), 2), reason="breakout + bull regime")
            elif row["long_sig"]:
                self.j.log("blocked", sym, why="Shield: dag/week-stop actief")
        self.save()
        self.j.put("equity", {"ts": str(now), "eq": eq})
        if now.hour == self.cfg["report_hour_utc"]:
            self.report(eq, last, data)

    def report(self, eq, last, data):
        lines = [f"Dagrapport ({'LIVE' if self.live else 'OEFEN'})",
                 f"Vermogen: {eq:,.0f} EUR | top: {max(self.brk.peak, eq):,.0f} | daling vanaf top: {eq / max(self.brk.peak, eq) - 1:.1%}"]
        for sym, (c4, f) in data.items():
            ch = c4["close"].iloc[-1] / c4["close"].iloc[-7] - 1
            lines.append(f"{sym}: {last[sym]:,.2f} ({ch:+.1%} 24u) markt: {'stijgend' if f['bull'].iloc[-1] else 'dalend: geen aankopen'}")
        for sym, p in self.positions.items():
            lines.append(f"Open {sym}: {p['qty']:.5f} @ {p['entry']:,.2f}, stop {p['stop']:,.2f}, "
                         f"P&L {p['qty'] * (last.get(sym, p['entry']) - p['entry']):+,.0f} EUR")
        for ts, sym, d in self.j.since("trade_closed"):
            lines.append(f"Gesloten {sym}: {d['pnl']:+,.0f} EUR ({d['R']:+.1f}R, {d['reason']})")
        blocked = self.j.since("blocked")
        if blocked:
            lines.append(f"Shield blokkeerde {len(blocked)} aankoop(en).")
        lines.append("Nodig van jou: niets." if not self.brk.killed else "Nodig van jou: beslissing na noodstop.")
        notify("\n".join(lines))


def make_exchange(cfg):
    import ccxt
    ex = getattr(ccxt, cfg["exchange"])({"apiKey": os.getenv("KRAKEN_API_KEY"),
                                          "secret": os.getenv("KRAKEN_API_SECRET"),
                                          "enableRateLimit": True, "timeout": 20000})
    if os.getenv("HTTPS_PROXY"):  # ccxt ignores proxy env vars; only relevant behind a corporate/sandbox proxy
        ex.httpsProxy = os.getenv("HTTPS_PROXY")
        ex.verify = os.getenv("REQUESTS_CA_BUNDLE", True)
    ex.load_markets()
    return ex


def main():
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    cfg = yaml.safe_load((HERE / "config.yaml").read_text())
    STATE.mkdir(exist_ok=True)
    bot = Bot(cfg, make_exchange(cfg), Journal(STATE / "journal.sqlite"))
    notify(f"Bot gestart ({cfg['mode']}).")
    errors = 0
    while True:
        try:
            bot.step()
            errors = 0
            (STATE / "heartbeat").write_text(pd.Timestamp.now(tz="UTC").isoformat())
        except Exception as e:  # API timeout, exchange maintenance, ...: log, tell, retry next cycle
            errors += 1
            log.exception("cycle failed")
            if errors in (1, 3, 10):
                notify(f"Fout in cyclus ({errors}x): {e}")
            if errors < 10:
                time.sleep(60 * errors)
                continue
        if "--once" in sys.argv:
            return
        period = TF_MS["4h"] / 1000
        time.sleep(period - time.time() % period + 60)  # wake 1 min after each 4h candle closes


if __name__ == "__main__":
    main()
