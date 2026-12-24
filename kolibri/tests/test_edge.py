"""The edge maths reproduces every worked number in the trading guide the formulas come from
(risk $100, win 45 % for $150, lose $100, $5 cost per trade)."""

from __future__ import annotations

import pytest

from kolibri.auditor import edge
from kolibri.core.config import Config

P, WIN, LOSS, COST = 0.45, 1.5, 1.0, 0.05  # in R: $150 / $100 / $5 on $100 risked


def test_expected_value_and_break_even() -> None:
    assert edge.ev(P, WIN, LOSS, COST) == pytest.approx(0.075)  # +$7.50
    assert edge.ev(0.9, 0.1, 1.0, 0.05) == pytest.approx(-0.06)  # the 90 % win-rate trap: -$6
    assert edge.breakeven_winrate(WIN, LOSS, COST) == pytest.approx(0.42)
    assert edge.breakeven_winrate(3, 1, COST) == pytest.approx(0.2625, abs=1e-3)
    assert edge.breakeven_winrate(0.1, 1, COST) == pytest.approx(0.955, abs=1e-3)


def test_how_sure_and_how_many_trades() -> None:
    lo, hi = edge.winrate_ci(P, 50)
    assert (round(lo, 2), round(hi, 2)) == (0.31, 0.59)
    assert edge.trades_needed(P, 0.42) == 1057
    assert edge.trades_needed(0.40, 0.42) is None  # below break-even: never
    assert edge.prob_down_after(10, P, WIN, LOSS, COST) == pytest.approx(0.504, abs=1e-3)


def test_luck_bar_grows_with_ideas_tried() -> None:
    assert [round(edge.expected_max_t(n), 1) for n in (10, 100, 1000)] == [1.5, 2.5, 3.2]
    assert edge.expected_max_t(10_000) == pytest.approx(3.9, abs=0.1)
    assert edge.required_t(50) == 3.0 and edge.required_t(1000) > 3.2
    assert edge.t_score([1.0, -1.0] * 10) == 0.0 and edge.t_score([0.5, 0.7, 0.6]) > 3


def test_kelly_streaks_drawdown_correlation() -> None:
    payoff = 1.45 / 1.05  # after fees: win $145 for every $105 lost
    assert edge.kelly(P, payoff) == pytest.approx(0.052, abs=1e-3)
    assert edge.kelly(0.43, payoff) == pytest.approx(0.017, abs=1e-3)  # 2 points lower: a third of the bet
    assert edge.prob_losing_streak(500, 0.55, 10) == pytest.approx(0.43, abs=0.02)
    assert edge.prob_losing_streak(500, 0.55, 8) == pytest.approx(0.85, abs=0.02)
    assert edge.drawdown_after_losses(10, 0.05) == pytest.approx(0.401, abs=1e-3)
    assert edge.drawdown_after_losses(10, 0.01) == pytest.approx(0.096, abs=1e-3)
    assert edge.recovery_gain(0.5) == pytest.approx(1.0) and edge.recovery_gain(0.75) == pytest.approx(3.0)
    assert [round(edge.effective_bets(5, r), 2) for r in (0, 0.3, 0.6, 0.9)] == [5, 2.27, 1.47, 1.09]


def test_half_kelly_keeps_most_growth_and_breadth_adds_up() -> None:
    payoff = 1.45 / 1.05
    full = edge.kelly(P, payoff)
    g = [edge.growth(P, payoff, full * m) for m in (0.25, 0.5, 1, 2, 2.4)]
    assert g[0] / g[2] == pytest.approx(0.44, abs=0.01) and g[1] / g[2] == pytest.approx(0.75, abs=0.01)
    assert abs(g[3]) < 0.02 * g[2] and g[4] < 0  # twice Kelly: growth gone; beyond it the account shrinks
    assert edge.quality(0.03, 250) == pytest.approx(0.47, abs=0.01)
    assert edge.quality(0.03, 5000) == pytest.approx(2.12, abs=0.01)
    assert [round(edge.prob_down_after(n, P, WIN, LOSS, COST), 3) for n in (100, 500, 1000, 2000)] == [
        0.241, 0.082, 0.026, 0.003]


def test_every_new_idea_is_logged_once_and_raises_the_bar(cfg: Config) -> None:
    from kolibri.auditor.ideas import _path, ideas_tested, log_ideas
    from kolibri.core.config import with_overrides

    base = cfg.graduation.ideas_tested
    assert ideas_tested(cfg) == base
    variants = [with_overrides(cfg, {"gates.score_threshold": s}) for s in (60, 61, 62)]
    for _ in range(2):  # re-running the same ideas is not a new idea
        log_ideas(cfg, "optimize", [(c, "", []) for c in variants] + [(cfg, "A_pullback", [])])
    assert ideas_tested(cfg) == base + 4
    with _path(cfg).open("a") as f:
        f.write("{damaged\n")
    assert ideas_tested(cfg) == base + 5  # an unreadable line never lowers the bar
    assert edge.required_t(ideas_tested(cfg) + 5000) > edge.required_t(ideas_tested(cfg))


def test_monte_carlo_bands_are_ordered_and_repeatable() -> None:
    rs = [1.5, -1.05, -1.05, 1.5, -1.05]
    bands = edge.monte_carlo(rs, horizon=50, paths=300)
    assert len(bands) == 50 and all(list(b) == sorted(b) and len(b) == 5 for b in bands)
    assert bands == edge.monte_carlo(rs, horizon=50, paths=300)  # seeded: same picture every refresh


def test_graduation_casino_checks_on_the_guides_own_trade(cfg: Config) -> None:
    from decimal import Decimal as D

    from kolibri.auditor.graduation import _edge_checks
    from kolibri.core.models import ClosedTrade, Direction

    def trade(r: str) -> ClosedTrade:  # $100 risked, $5 fees inside the net result
        return ClosedTrade("BTCEUR", "A_pullback", Direction.LONG, 0, 1, D(100), D(1), D(r) * 100, D(5), D(r),
                           "x", D(10000))

    trades = [trade("1.45") if i % 20 < 9 else trade("-1.05") for i in range(1000)]  # 45 % wins
    got = {c["name"]: c for c in _edge_checks(trades, cfg)}
    # +0.075R a trade after fees: survives a halved edge and sizes well above 0.25 %, but 1 000 trades
    # are still only t = 1.9: luck is not ruled out at the 3.0 bar (that needs ~2 500 trades)
    assert got["oos.edge_after_haircut_r"]["pass"] and got["oos.half_kelly_pct"]["pass"]
    assert not got["oos.t_score"]["pass"] and 1.8 < got["oos.t_score"]["value"] < 2.0
    assert got["oos.half_kelly_pct"]["stage"] == "live" and got["oos.t_score"]["stage"] == "canary"
    assert not any(c["pass"] for c in _edge_checks([], cfg) if c["name"] != "oos.half_kelly_pct")
