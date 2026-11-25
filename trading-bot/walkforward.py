"""Walk-forward test: every year, re-pick parameters using ONLY data before that year,
then trade that year with them. The stitched out-of-sample curve is the honest estimate.

Usage: python3 walkforward.py [risk_per_trade] [heat]
"""
import itertools
import sys

import numpy as np
import pandas as pd

import backtest as B
import strategy as S
from research import SYMBOLS

GRID = dict(entry_n=[20, 55, 90, 180], atr_mult=[3, 4, 5, 6], shorts=[False, True])
YEARS = range(2020, 2027)


def pick(data, end, risk):
    rows = []
    for vals in itertools.product(*GRID.values()):
        p = S.Params(**{"regime_exit": True, **dict(zip(GRID, vals))})
        m = B.metrics(B.run(data, p, risk, end=end))
        rows.append((p, m["sharpe"], m["trades"]))
    df = pd.DataFrame(rows, columns=["p", "sharpe", "trades"])
    en, am = GRID["entry_n"], GRID["atr_mult"]
    def nb(p):  # mean sharpe of the cell and its grid neighbours -> prefer plateaus over spikes
        i, j = en.index(p.entry_n), am.index(p.atr_mult)
        m = df[df.p.map(lambda q: q.shorts == p.shorts and abs(en.index(q.entry_n) - i) <= 1
                        and abs(am.index(q.atr_mult) - j) <= 1)]
        return m.sharpe.mean()
    df["score"] = df.p.map(nb)
    ok = df[df.trades >= 30]
    return (ok if len(ok) else df).sort_values("score", ascending=False).p.iloc[0]


def walk_forward(data, risk=B.Risk(), costs=B.Costs()):
    rets, trades, chosen = [], [], []
    for y in YEARS:
        p = pick(data, f"{y}-01-01", risk)
        r = B.run(data, p, risk, costs, start=f"{y}-01-01", end=f"{y + 1}-01-01")
        rets.append(r.equity.resample("1D").last().pct_change().dropna())
        trades.append(r.trades)
        chosen.append((y, p.entry_n, p.atr_mult, p.shorts, round(B.metrics(r)["cagr"], 3)))
    eq = (1 + pd.concat(rets)).cumprod() * 10_000
    return B.Result(eq, pd.concat(trades, ignore_index=True)), chosen


if __name__ == "__main__":
    risk = B.Risk(risk=float(sys.argv[1]) if len(sys.argv) > 1 else 0.01,
                  heat=float(sys.argv[2]) if len(sys.argv) > 2 else 0.03)
    data = B.load(SYMBOLS)
    r, chosen = walk_forward(data, risk)
    print("year, entry_n, atr_mult, shorts, year_return")
    for c in chosen:
        print(c)
    m = B.metrics(r)
    print({k: round(float(v), 3) for k, v in m.items()})
    print("MC 95% worst DD:", round(B.monte_carlo_dd(r.trades, risk.risk), 3))
    print("B&H BTC same window:", {k: round(float(v), 3) for k, v in B.buy_hold(data, ["BTCUSDT"], "2020-01-01").items()})
    r.equity.to_csv("results/walkforward_equity.csv")
