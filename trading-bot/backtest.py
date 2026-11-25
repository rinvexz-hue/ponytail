"""Portfolio backtester: same signal code as live (strategy.py), realistic fills and costs.

Fill model
- Signals on candle close; market orders fill at the NEXT candle open (+slippage, taker fee).
- Stops rest on the exchange: filled intrabar at the stop, or at the open if price gapped through.
- Shorts (optional) pay a margin borrow fee per 4h bar on their notional.

Risk rules (Shield): strategy.RiskRules / size_order / Breakers -- the same code the live bot runs.
"""
from dataclasses import dataclass

import numpy as np
import pandas as pd

import strategy as S


@dataclass
class Costs:
    fee: float = 0.0040        # Kraken Pro taker, lowest volume tier (verify on kraken.com/features/fee-schedule)
    slippage: float = 0.0005   # per side
    borrow_per_bar: float = 0.0002  # margin rollover per 4h, shorts only (verify)


Risk = S.RiskRules  # one definition of the risk rules, shared with the live bot


@dataclass
class Result:
    equity: pd.Series
    trades: pd.DataFrame
    killed_at: pd.Timestamp | None = None
    breakers: S.Breakers | None = None


def load(symbols, data_dir="data") -> dict[str, pd.DataFrame]:
    out = {}
    for s in symbols:
        df = pd.read_csv(f"{data_dir}/{s}_4h.csv")
        df.index = pd.to_datetime(df.pop("ts"), unit="ms", utc=True)
        out[s] = df.astype(float)
    return out


def run(data: dict[str, pd.DataFrame], p: S.Params, risk: Risk = Risk(), costs: Costs = Costs(),
        start=None, end=None, capital=10_000.0) -> Result:
    idx = sorted(set().union(*[d.index for d in data.values()]))
    idx = pd.DatetimeIndex(idx)
    feats = {}
    for s, d in data.items():
        f = S.indicators(d, p).join(d).reindex(idx)  # indicators computed on full history (no gaps)
        feats[s] = {k: f[k].to_numpy() for k in ["open", "high", "low", "close", "atr", "long_sig",
                                                  "short_sig", "bull", "bear"]}
    lo = idx.searchsorted(pd.Timestamp(start, tz="UTC")) if start else 0
    hi = idx.searchsorted(pd.Timestamp(end, tz="UTC")) if end else len(idx)

    cash, pos, pending = capital, {}, {}
    trades, eq_curve = [], np.full(hi - lo, np.nan)
    brk = S.Breakers(risk)
    killed_at = None

    def mark(s, i):
        c = feats[s]["close"][i]
        return c if np.isfinite(c) else pos[s]["last"]

    def equity(i):
        return cash + sum(ps["side"] * ps["qty"] * mark(s, i) for s, ps in pos.items())

    def close_pos(s, px_raw, t, reason):
        nonlocal cash
        ps = pos.pop(s)
        side = ps["side"]
        px = px_raw * (1 - side * costs.slippage)
        cash += side * ps["qty"] * px - ps["qty"] * px * costs.fee
        pnl = side * ps["qty"] * (px - ps["entry"]) - ps["fees"] - ps["qty"] * px * costs.fee - ps["borrow"]
        trades.append(dict(asset=s, side=side, entry_t=ps["t"], exit_t=t, entry=ps["entry"], exit=px,
                           pnl=pnl, R=pnl / ps["risk_amt"], reason=reason, bars=ps["bars"]))
        brk.on_trade_closed(pnl)

    for k, i in enumerate(range(lo, hi)):
        t = idx[i]
        # --- open: execute pending orders from last close
        for s, order in list(pending.items()):
            o = feats[s]["open"][i]
            if not np.isfinite(o):
                continue
            if order[0] == "exit" and s in pos:
                close_pos(s, o, t, order[1])
            if order[0] == "enter" and s not in pos and killed_at is None:
                side, atr = order[1], order[2]
                eq = equity(i - 1)
                px = o * (1 + side * costs.slippage)
                stop = S.initial_stop(side, px, atr, p)
                gross = sum(ps["qty"] * mark(s2, i - 1) for s2, ps in pos.items())
                open_risk = sum(abs(ps["entry"] - ps["stop"]) * ps["qty"] for ps in pos.values()
                                if (ps["stop"] - ps["entry"]) * ps["side"] < 0)
                qty = S.size_order(risk, eq, px, stop, gross, open_risk)
                if qty * px > 10:  # exchange minimum order ~10 EUR
                    fee = qty * px * costs.fee
                    cash -= side * qty * px + fee
                    pos[s] = dict(side=side, qty=qty, entry=px, stop=stop, t=t, fees=fee, borrow=0.0,
                                  risk_amt=qty * abs(px - stop) + 2 * fee, bars=0, last=px)
            pending.pop(s)
        # --- intrabar: resting stops
        for s in list(pos):
            f, ps = feats[s], pos[s]
            if not np.isfinite(f["open"][i]):
                continue
            if ps["side"] > 0 and f["low"][i] <= ps["stop"]:
                close_pos(s, min(f["open"][i], ps["stop"]), t, "stop")
            elif ps["side"] < 0 and f["high"][i] >= ps["stop"]:
                close_pos(s, max(f["open"][i], ps["stop"]), t, "stop")
        # --- close: mark, risk checks, new signals
        for s, ps in pos.items():
            c = feats[s]["close"][i]
            if np.isfinite(c):
                ps["last"] = c
                ps["bars"] += 1
                if ps["side"] < 0:
                    ps["borrow"] += ps["qty"] * c * costs.borrow_per_bar
                    cash -= ps["qty"] * c * costs.borrow_per_bar
        eq = equity(i)
        eq_curve[k] = eq
        if brk.update(t, eq):
            killed_at = t
            for s in pos:
                pending[s] = ("exit", "kill")
        if brk.killed:
            continue
        can_enter = brk.can_enter()
        for s, f in feats.items():
            c = f["close"][i]
            if not np.isfinite(c):
                continue
            if s in pos:
                ps = pos[s]
                ps["stop"] = S.trail(ps["side"], ps["stop"], c, f["atr"][i], p)
                flipped = (ps["side"] > 0 and not f["bull"][i]) or (ps["side"] < 0 and not f["bear"][i])
                if p.regime_exit and flipped:
                    pending[s] = ("exit", "regime")
            elif can_enter:
                if f["long_sig"][i]:
                    pending[s] = ("enter", 1, f["atr"][i])
                elif f["short_sig"][i]:
                    pending[s] = ("enter", -1, f["atr"][i])

    eqs = pd.Series(eq_curve, index=idx[lo:hi]).ffill()
    return Result(eqs, pd.DataFrame(trades), killed_at, brk)


def metrics(r: Result) -> dict:
    eq = r.equity.resample("1D").last().dropna()
    years = (eq.index[-1] - eq.index[0]).days / 365.25
    ret = eq.pct_change().dropna()
    cagr = (eq.iloc[-1] / eq.iloc[0]) ** (1 / years) - 1 if years > 0 else 0
    dd = (eq / eq.cummax() - 1).min()
    t = r.trades
    out = dict(cagr=cagr, max_dd=dd, sharpe=ret.mean() / ret.std() * np.sqrt(365) if ret.std() > 0 else 0,
               calmar=cagr / abs(dd) if dd < 0 else np.nan, final=eq.iloc[-1], trades=len(t))
    if len(t):
        wins = t[t.pnl > 0]
        streak = (t.pnl < 0).astype(int)
        out.update(winrate=len(wins) / len(t), avg_R=t.R.mean(),
                   avg_win_R=wins.R.mean() if len(wins) else 0,
                   avg_loss_R=t[t.pnl <= 0].R.mean() if len(wins) < len(t) else 0,
                   max_loss_streak=int(streak.groupby((streak == 0).cumsum()).sum().max()))
    return out


def buy_hold(data, symbols, start=None, end=None):
    """Equal-weight buy & hold of `symbols` (each from its own first candle in the window)."""
    curves = []
    for s in symbols:
        c = data[s]["close"]
        c = c[(c.index >= pd.Timestamp(start, tz="UTC")) if start else slice(None)]
        if end:
            c = c[c.index < pd.Timestamp(end, tz="UTC")]
        curves.append(c / c.iloc[0])
    eq = pd.concat(curves, axis=1).ffill().fillna(1).mean(axis=1) * 10_000
    return metrics(Result(eq, pd.DataFrame()))


def monte_carlo_dd(trades: pd.DataFrame, risk: float, n=1000, seed=0) -> float:
    """95th-percentile drawdown when the realised R-multiples come in a random order."""
    rng = np.random.default_rng(seed)
    R = trades.R.to_numpy()
    dds = []
    for _ in range(n):
        eq = np.cumprod(1 + rng.permutation(R) * risk)
        dds.append((eq / np.maximum.accumulate(eq) - 1).min())
    return float(np.percentile(dds, 5))
