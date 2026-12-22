"""`kolibri research`: the go / stop rule and the report a human reads."""

from __future__ import annotations

from kolibri.auditor.research import MIN_TRADES, render, verdict


def test_verdict_follows_the_phase_2_stop_rule() -> None:
    assert verdict({"trades": MIN_TRADES - 1, "expectancy_r": 0.5}, "live")[0] == "stop"  # too few trades
    level, text = verdict({"trades": 200, "expectancy_r": -0.04}, None)
    assert level == "stop" and "−0,040 R" in text  # negative after costs: stop, in Dutch number format
    assert verdict({"trades": 200, "expectancy_r": 0.08}, "none")[0] == "paper"
    assert verdict({"trades": 200, "expectancy_r": 0.08}, "canary")[0] == "go"


def test_report_renders_every_section() -> None:
    r = {"verdict_text": "STOP: x", "days": 120, "symbols": ["BTCEUR"], "fees": [0.004, 0.008],
         "by_setup": {"E_gm": {"trades": 40, "expectancy_r": -0.2, "t_score": -1.1}},
         "gm_raw": {"trades": 75, "expectancy_r": -1.3, "t_score": -9.0}, "optimizer": "Advies: houden.",
         "stage": "none", "casino": {"checklist": [{"q": "EV", "pass": False, "value": "−0,2 R", "rule": "> 0"}]}}
    md = render(r)
    for part in ("**STOP: x**", "| E_gm | 40 | −0,200 R | −1,10 |", "75 trades, −1,300 R", "❌ EV", "Fase: **none**"):
        assert part in md, part


def test_stop_verdict_blocks_the_road_to_live(cfg, tmp_path, monkeypatch) -> None:  # type: ignore[no-untyped-def]
    import json

    from kolibri.auditor.preflight import checklist

    monkeypatch.chdir(tmp_path)

    def research_item() -> object:
        items = dict(checklist(cfg))["2. Instellingen"]
        return next(i for i in items if i.text.startswith("research"))

    assert research_item().ok is None  # not run yet: a warning, not a block
    (tmp_path / "data").mkdir()
    (tmp_path / "data" / "research_report.json").write_text(json.dumps({"verdict": "stop", "verdict_text": "STOP: x"}))
    assert research_item().ok is False  # the phase-2 stop rule blocks every later phase
