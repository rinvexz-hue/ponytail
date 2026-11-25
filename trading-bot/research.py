"""Parameter research: grid on TRAIN only, robustness check, then one look at TEST.

Usage: python3 research.py            -> writes results/grid_train.csv and prints the summary
"""
import itertools
from pathlib import Path

import pandas as pd

import backtest as B
import strategy as S

SYMBOLS = ["BTCUSDT", "ETHUSDT", "SOLUSDT"]
TRAIN = (None, "2023-01-01")   # ~70% of the history
TEST = ("2023-01-01", None)    # never used for choosing parameters
GRID = dict(entry_n=[20, 40, 55, 90, 120, 180], atr_mult=[2, 3, 4, 5, 6],
            regime_exit=[True, False], shorts=[False, True])


def grid(data, period, risk=B.Risk()):
    rows = []
    for vals in itertools.product(*GRID.values()):
        p = S.Params(**dict(zip(GRID, vals)))
        m = B.metrics(B.run(data, p, risk, start=period[0], end=period[1]))
        rows.append({**dict(zip(GRID, vals)), **m})
    return pd.DataFrame(rows)


def robustness(df):
    """Mean Sharpe of each cell's grid neighbours (adjacent entry_n / atr_mult, same flags)."""
    en, am = GRID["entry_n"], GRID["atr_mult"]
    out = []
    for _, r in df.iterrows():
        i, j = en.index(r.entry_n), am.index(r.atr_mult)
        nb = df[(df.regime_exit == r.regime_exit) & (df.shorts == r.shorts)
                & df.entry_n.isin(en[max(0, i - 1):i + 2]) & df.atr_mult.isin(am[max(0, j - 1):j + 2])]
        out.append(nb.sharpe.mean())
    return out


if __name__ == "__main__":
    data = B.load(SYMBOLS)
    g = grid(data, TRAIN)
    g["neighbour_sharpe"] = robustness(g)
    Path("results").mkdir(exist_ok=True)
    g.to_csv("results/grid_train.csv", index=False)
    pd.set_option("display.width", 200)
    cols = ["entry_n", "atr_mult", "regime_exit", "shorts", "cagr", "max_dd", "sharpe",
            "neighbour_sharpe", "trades", "winrate", "avg_R"]
    print(f"{len(g)} variants tested on TRAIN\n")
    print(g[g.trades >= 60].sort_values("neighbour_sharpe", ascending=False)[cols].head(15).round(3))
    print("\nshorts on vs off (mean sharpe):", g.groupby("shorts").sharpe.mean().round(3).to_dict())
    print("regime_exit on vs off (mean sharpe):", g.groupby("regime_exit").sharpe.mean().round(3).to_dict())
