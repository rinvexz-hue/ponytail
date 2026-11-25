"""Signal logic shared by the backtest and the live bot (one copy, no drift).

Strategy: Donchian breakout trend-following with an ATR chandelier trailing stop,
a 200-day trend (regime) filter and a regime-switch trigger:
  - long entry : close breaks the highest high of `entry_n` bars AND regime is bull
  - short entry: close breaks the lowest low of `entry_n` bars AND regime is bear (optional)
  - exit       : trailing stop (highest close since entry - atr_mult*ATR), resting on the exchange
  - switch     : regime flips against the position -> close at next open (and, if shorts are
                 enabled, the opposite breakout can open the other side)
All decisions use CLOSED candles only; orders fill at the next candle's open.
"""
from dataclasses import dataclass

import numpy as np
import pandas as pd

@dataclass(frozen=True)
class Params:
    entry_n: int = 55          # breakout lookback (bars)
    atr_n: int = 14
    atr_mult: float = 4.0      # trailing-stop distance in ATRs
    regime_days: int = 200     # trend filter: SMA of close over N days
    regime_exit: bool = True   # regime-switch trigger: exit when trend flips
    shorts: bool = False       # trade the bear side too (needs margin, see README)


def indicators(df: pd.DataFrame, p: Params, daily_close: pd.Series | None = None) -> pd.DataFrame:
    """`daily_close`: closed daily candles (UTC). Derived from df when not given (backtest);
    the live bot passes the exchange's daily candles because Kraken only serves 720 bars per call."""
    h, l, c = df["high"], df["low"], df["close"]
    tr = pd.concat([h - l, (h - c.shift()).abs(), (l - c.shift()).abs()], axis=1).max(axis=1)
    out = pd.DataFrame(index=df.index)
    out["atr"] = tr.ewm(alpha=1 / p.atr_n, adjust=False).mean()
    out["hh"] = h.rolling(p.entry_n).max().shift(1)  # previous N bars, excludes current
    out["ll"] = l.rolling(p.entry_n).min().shift(1)
    if daily_close is None:
        daily_close = c.resample("1D").last()
    sma_d = daily_close.rolling(p.regime_days).mean()
    sma_d.index = sma_d.index + pd.Timedelta("1D")  # a day's value is known only after it closed
    sma = sma_d.reindex(df.index, method="ffill")
    out["bull"] = (c > sma) & sma.notna()
    out["bear"] = (c < sma) & sma.notna()
    out["long_sig"] = (c > out["hh"]) & out["bull"]
    out["short_sig"] = (c < out["ll"]) & out["bear"] & p.shorts
    return out


def initial_stop(side: int, entry: float, atr: float, p: Params) -> float:
    return entry - side * p.atr_mult * atr


def trail(side: int, stop: float, close: float, atr: float, p: Params) -> float:
    """Ratchet the stop toward price; never loosen it."""
    new = close - side * p.atr_mult * atr
    return max(stop, new) if side > 0 else min(stop, new)


def position_size(equity: float, risk_frac: float, entry: float, stop: float,
                  max_notional: float) -> float:
    """Units such that hitting the stop loses `risk_frac` of equity, capped by notional."""
    dist = abs(entry - stop)
    if dist <= 0 or not np.isfinite(dist):
        return 0.0
    return min(equity * risk_frac / dist, max_notional / entry)


# ---------------------------------------------------------------- Shield (risk rules)
@dataclass
class RiskRules:
    risk: float = 0.01         # equity risked per trade
    heat: float = 0.03         # max total open risk
    max_alloc: float = 0.5     # max notional per asset as fraction of equity
    max_gross: float = 1.0     # no leverage
    day_stop: float = 0.03
    week_stop: float = 0.06
    max_losses_in_row: int = 3
    kill_dd: float | None = 0.20


def size_order(r: RiskRules, equity: float, px: float, stop: float, gross: float,
               open_risk: float) -> float:
    """Units to buy, after per-trade risk, per-asset cap, no-leverage cap and portfolio heat."""
    room = max(0.0, min(equity * r.max_alloc, equity * r.max_gross - gross))
    qty = position_size(equity, r.risk, px, stop, room)
    dist = abs(px - stop)
    if dist > 0 and open_risk + qty * dist > equity * r.heat:
        qty = max(0.0, (equity * r.heat - open_risk) / dist)
    return qty


@dataclass
class Breakers:
    """Daily/weekly circuit breakers and the drawdown kill switch. State is JSON-serialisable."""
    rules: RiskRules
    peak: float = 0.0
    day: str = ""
    week: str = ""
    day_eq: float = 0.0
    week_eq: float = 0.0
    block_day: str = ""
    block_week: str = ""
    losses_row: int = 0
    killed: bool = False

    def on_trade_closed(self, pnl: float):
        self.losses_row = self.losses_row + 1 if pnl < 0 else 0

    def update(self, t: pd.Timestamp, equity: float) -> bool:
        """Call on every candle close. Returns True the moment the kill switch fires."""
        d, w = str(t.date()), "%d-W%02d" % t.isocalendar()[:2]
        self.peak = max(self.peak, equity)
        if d != self.day:
            self.day, self.day_eq = d, equity
        if w != self.week:
            self.week, self.week_eq = w, equity
        if self.killed:
            return False
        r = self.rules
        if r.kill_dd and equity <= self.peak * (1 - r.kill_dd):
            self.killed = True
            return True
        if equity <= self.day_eq * (1 - r.day_stop) or self.losses_row >= r.max_losses_in_row:
            self.block_day, self.losses_row = d, 0
        if equity <= self.week_eq * (1 - r.week_stop):
            self.block_week = w
        return False

    def can_enter(self) -> bool:
        return not self.killed and self.block_day != self.day and self.block_week != self.week
