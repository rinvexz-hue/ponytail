"""`kolibri research`: the go / stop rule and the report a human reads."""

from __future__ import annotations

from pathlib import Path

import pytest

from kolibri.auditor.research import MIN_TRADES, render, verdict
from kolibri.core.config import Config, with_overrides


def test_verdict_follows_the_phase_2_stop_rule() -> None:
    assert verdict({"trades": MIN_TRADES - 1, "expectancy_r": 0.5}, "live")[0] == "stop"  # too few trades
    level, text = verdict({"trades": 200, "expectancy_r": -0.04}, None)
    assert level == "stop" and "−0,040 R" in text  # negative after costs: stop, in Dutch number format
    assert verdict({"trades": 200, "expectancy_r": 0.08}, "none")[0] == "paper"
    assert verdict({"trades": 200, "expectancy_r": 0.08}, "canary")[0] == "go"


def test_report_renders_every_section() -> None:
    r = {"verdict_text": "STOP: x", "days": 120, "symbols": ["BTCEUR"], "fees": [0.004, 0.008],
         "gated_trades": 3,
         "by_setup": {"E_gm": {"trades": 40, "gross_r": 0.3, "cost_r": 0.5, "expectancy_r": -0.2, "t_score": -1.1}},
         "gm_raw": {"trades": 75, "gross_r": 0.1, "cost_r": 1.4, "expectancy_r": -1.3, "t_score": -9.0},
         "optimizer": "Advies: houden.", "ideas": 177,
         "stage": "none", "casino": {"checklist": [{"q": "EV", "pass": False, "value": "−0,2 R", "rule": "> 0"}]}}
    md = render(r)
    for part in ("**STOP: x**", "| E_gm | 40 | +0,300 R | 0,500 R | −0,200 R | −1,10 | niet te noemen",
                 "Geteste ideeën tot nu toe: 177",
                 "75 trades: bruto +0,100 R, kosten 1,400 R, netto −1,300 R", "❌ EV", "Fase: **none**"):
        assert part in md, part


def test_stop_verdict_blocks_the_road_to_live(cfg: Config, tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import json

    from kolibri.auditor.preflight import Item, checklist

    monkeypatch.chdir(tmp_path)

    def research_item() -> Item:
        items = dict(checklist(cfg))["2. Instellingen"]
        return next(i for i in items if i.text.startswith("research"))

    assert research_item().ok is None  # not run yet: a warning, not a block
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "research_report.json").write_text(json.dumps({"verdict": "stop", "verdict_text": "STOP: x"}))
    assert research_item().ok is False  # the phase-2 stop rule blocks every later phase


def test_backtest_resumes_after_a_manual_stop(cfg: Config) -> None:
    """Regression: a weekly stop waits for a human, so one bad week silently ended every backtest."""
    from kolibri.backtest.data import synthetic
    from kolibri.backtest.engine import run

    c = with_overrides(cfg, {"risk.weekly_loss_pct": "0.02", "risk.daily_loss_pct": "0.01", "warmup_days": 2,
                             "strategy.raw_setups": ["E_gm"], "strategy.enabled_setups": ["E_gm"]})
    start = 1_780_012_800_000
    r = run(c, synthetic(c, start, 24 * 1440))
    assert r.stats["manual_rearms"] >= 1
    assert len({(t.opened_ts - start) // (7 * 86_400_000) for t in r.trades}) >= 2  # trades in more than one week


def test_calibration_measures_the_gross_edge(cfg: Config) -> None:
    from decimal import Decimal as D

    from kolibri.auditor.optimize import calibrate
    from kolibri.core.models import ClosedTrade, Direction

    def trades(win: str, loss: str) -> list[ClosedTrade]:  # 1R = 100, fees 0.5R per trade
        return [ClosedTrade("BTCEUR", "E_gm", Direction.LONG, i, i + 1, D(1), D(1), D(r) * 100, D(50), D(r), "x", D(1))
                for i in range(100) for r in [win if i % 2 else loss]]

    s = {"E_gm": [float(cfg.gates.score_threshold)]}
    assert calibrate(cfg, trades("0.5", "-1.5"), s) == {"E_gm": "0.500"}  # gross +1 / -1: a coin flip
    assert float(calibrate(cfg, trades("0.9", "-1.1"), s)["E_gm"]) > 0.6  # gross +0.4R: a real edge
