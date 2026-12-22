"""Market view for the dashboard: signal-timeframe candles with order flow, the order book, the
trade tape, cross-coin correlation and realised volatility. Read-only over the running desk."""

from __future__ import annotations

import math
import statistics
from collections.abc import Iterable, Mapping
from typing import Any

from kolibri.desk import Desk

MIN_RETURNS = 10  # fewer aligned bar returns than this: correlation / volatility are not shown


def _corr(a: list[float], b: list[float]) -> float | None:
    try:
        return round(statistics.correlation(a, b), 3)
    except statistics.StatisticsError:  # constant series (no trades yet): undefined, not zero
        return None


def market_view(desk: Desk, tape: Mapping[str, Iterable[tuple[int, float, float, bool]]]) -> dict[str, Any]:
    cfg = desk.cfg
    syms = list(cfg.symbols)
    data: dict[str, Any] = {}
    for s in syms:
        bars = [[b.open_ts, float(b.open), float(b.high), float(b.low), float(b.close), float(b.volume),
                 float(2 * b.taker_buy_volume - b.volume)] for b in desk.engines[s].bars]
        book = desk.books.get(s)
        data[s] = {
            "bars": bars,
            "book": None if book is None else {
                "bids": [[float(p), float(q)] for p, q in book.bids],
                "asks": [[float(p), float(q)] for p, q in book.asks],
                "spread_bps": float(book.spread_bps)},
            "tape": [list(t) for t in tape.get(s, ())],
        }
    rets = {s: list(desk.engines[s].returns) for s in syms}
    m = min(len(r) for r in rets.values())
    per_year = 365 * 24 * 60 / cfg.timeframes.signal_minutes
    corr = vol = None
    if m >= MIN_RETURNS:
        al = {s: r[-m:] for s, r in rets.items()}
        corr = [[1.0 if a == b else _corr(al[a], al[b]) for b in syms] for a in syms]
        vol = {s: round(statistics.pstdev(al[s]) * math.sqrt(per_year) * 100, 1) for s in syms}
    return {"symbols": syms, "quote": cfg.quote, "signal_minutes": cfg.timeframes.signal_minutes,
            "max_spread_bps": float(cfg.gates.max_spread_bps),
            "data": data, "corr": corr, "vol": vol, "returns_used": m}
