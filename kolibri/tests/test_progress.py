"""Progress view: direction verdict, metric progress, standalone dashboard."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from conftest import T0
from fastapi.testclient import TestClient

from kolibri.auditor.progress import MIN_JUDGE, _check_progress, build_progress, judge
from kolibri.core.config import Config, with_overrides
from kolibri.core.journal import Journal
from kolibri.dashboard.app import create_app


def test_judge_levels() -> None:
    assert judge([1.0] * (MIN_JUDGE - 1), 0.3)["level"] == "wait"
    assert judge([0.5, -0.2] * 10, 0.3)["level"] == "good"  # +0.15 R vs 0.3 baseline: >= half
    assert judge([0.1, -0.05] * 10, 0.3)["level"] == "warn"  # positive but < half of the backtest
    assert judge([-0.5, 0.3] * 10, 0.3)["level"] == "bad"  # negative over >= 20 trades
    assert judge([-0.5, 0.3] * 6, 0.3)["level"] == "warn"  # negative but still few trades
    fading = [1.0] * 20 + [0.3, -0.3] * 10  # strong start, flat last 20 trades
    assert judge(fading, 0.3)["title"].startswith("Let op")


def test_check_progress_direction() -> None:
    assert _check_progress({"pass": True, "value": 1, "op": ">=", "threshold": 2}) == 1.0
    assert _check_progress({"pass": False, "value": 150, "op": ">=", "threshold": 300}) == pytest.approx(0.5)
    assert _check_progress({"pass": False, "value": 16, "op": "<=", "threshold": 8}) == pytest.approx(0.5)
    assert _check_progress({"pass": False, "value": "inf", "op": "<", "threshold": 0.4}) == 0.0


def _journal(path: str, rs: list[float]) -> None:
    j = Journal(path)
    for i, r in enumerate(rs):
        ts = T0 + i * 3_600_000
        j.emit("trade", ts, "BTCEUR", trade={"r": str(r), "closed_ts": ts, "opened_ts": ts - 600_000, "pnl": str(r)})
    j.close()


def test_build_progress_and_standalone_dashboard(cfg: Config, tmp_path: Path,
                                                 monkeypatch: pytest.MonkeyPatch) -> None:
    c = with_overrides(cfg, {"state_db": str(tmp_path / "k-{mode}.sqlite"), "data_dir": str(tmp_path / "h"),
                             "graduation.report_path": str(tmp_path / "g.json")})
    _journal(str(tmp_path / "k-paper.sqlite"), [0.4, -0.2] * 8)
    p = build_progress(c)
    assert [x["cum_r"] for x in p["paper"]][-1] == pytest.approx(1.6) and p["live"] == []
    assert p["direction"]["level"] == "good" and p["direction"]["source"] == "paper"
    assert p["phases"][0]["status"] == "todo" and p["next_step"].startswith("kolibri download")
    # good trades never read as a release: only a graduation report for this exact config changes the title
    assert p["direction"]["title"] == "Op koers, nog niet klaar voor echt geld"
    report = Path(c.graduation.report_path)
    for stage, fingerprint, title in (("live", "old", "Op koers, nog niet klaar voor echt geld"),
                                      ("canary", c.fingerprint(), "Op koers, nu alleen kleine orders"),
                                      ("live", c.fingerprint(), "Op koers")):
        report.write_text(json.dumps({"stage": stage, "config_fingerprint": fingerprint}))
        assert build_progress(c)["direction"]["title"] == title
    report.unlink()
    monkeypatch.setenv("DASHBOARD_TOKEN", "x" * 32)
    client = TestClient(create_app(None, c))
    ok = {"Authorization": "Bearer " + "x" * 32}
    assert client.get("/api/progress").status_code == 401
    assert client.get("/api/progress", headers=ok).json()["direction"]["level"] == "good"
    assert client.get("/api/state", headers=ok).status_code == 409  # no desk running
    assert client.post("/api/kill", headers=ok).status_code == 409
    assert client.get("/api/market", headers=ok).status_code == 409  # market data needs the running desk
    assert client.get("/api/market").status_code == 401
    q = p["quant"]  # the casino view of the same 16 paper trades
    assert q["n"] == 16 and q["win_rate"] == 0.5 and q["ev_r"] == pytest.approx(0.1)
    assert q["breakeven"] == pytest.approx(0.2 / 0.6) and len(q["monte_carlo"]) == 100
    assert len(q["checklist"]) == 9 and q["checklist"][0]["pass"]  # EV > 0
    assert not q["checklist"][2]["pass"]  # 16 trades cannot rule out luck (t-score bar)


def test_drift_flags_live_worse_than_backtest() -> None:
    from kolibri.auditor.auditor import drift

    j = Journal()
    for i in range(40):
        j.emit("trade", T0 + i, "BTCEUR", trade={"r": "-0.2" if i % 2 else "0.1"})
    flags = drift(j, {"expectancy_r": 0.3, "win_rate": 0.7})
    assert len(flags) == 3 and "backtest" in flags[0] and "gehalveerd" in flags[1]
    j2 = Journal()  # a small live edge: inside the 0.15R band, but less than half of the backtest
    for i in range(40):
        j2.emit("trade", T0 + i, "BTCEUR", trade={"r": "0.15" if i % 2 else "-0.05"})
    assert [f[:16] for f in drift(j2, {"expectancy_r": 0.12, "win_rate": 0.5})] == ["edge gehalveerd:"]
    assert drift(j, {"expectancy_r": -0.5, "win_rate": 0.4}) == []
