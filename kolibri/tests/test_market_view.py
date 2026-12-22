"""Dashboard market view: candles with order flow, book, tape, correlation and volatility."""

from __future__ import annotations

import math
from decimal import Decimal as D

from conftest import T0

from kolibri.adapters.sim import SimBroker
from kolibri.core.config import Config
from kolibri.core.journal import Journal
from kolibri.core.models import Bar, Book
from kolibri.dashboard.market import market_view
from kolibri.desk import Desk


def test_market_view_shapes_and_statistics(cfg: Config) -> None:
    d = Desk(cfg, SimBroker(cfg, D("10000")), Journal(), D("10000"))
    syms = list(cfg.symbols)
    assert market_view(d, {})["corr"] is None  # too few candles: no fake statistics
    for i in range(30):
        ts = T0 + i * 900_000
        for k, s in enumerate(syms):
            ret = math.sin(i + k * 0.4) * 0.01  # related but not identical paths
            d.engines[s].returns.append(ret)
            px = D(100) * D(repr(1 + ret))
            d.engines[s].bars.append(Bar(s, ts, ts + 900_000, px, px + 1, px - 1, px, D(10), D(7)))
    d.books["BTCEUR"] = Book(T0, D("99.9"), D("100.1"), 0.5, 0.5, D(1), D(1),
                             ((D("99.9"), D(2)),), ((D("100.1"), D(3)),))
    m = market_view(d, {"BTCEUR": [(T0, 100.0, 0.5, True)]})
    b = m["data"]["BTCEUR"]
    assert len(b["bars"]) == 30 and b["bars"][0][6] == 4.0  # delta = 2 x 7 taker-buy - 10 volume
    assert b["book"]["bids"] == [[99.9, 2.0]] and round(b["book"]["spread_bps"], 1) == 20.0
    assert b["tape"] == [[T0, 100.0, 0.5, True]] and m["data"]["ETHEUR"]["book"] is None
    c = m["corr"]
    assert all(c[i][i] == 1.0 and c[i][j] == c[j][i] for i in range(4) for j in range(4))
    assert all(v > 0 for v in m["vol"].values()) and m["max_spread_bps"] == float(cfg.gates.max_spread_bps)
