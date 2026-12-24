"""Progress view: are we moving toward live, and is performance heading the right way? Read-only.

Combines the preflight checklist (where on the road to live), the latest graduation report (how far
each metric is from its bar) and the paper / canary journals (cumulative and rolling R vs the
backtest baseline) into one verdict a human can read in five seconds."""

from __future__ import annotations

import json
import statistics
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from kolibri.auditor import edge
from kolibri.auditor.preflight import checklist
from kolibri.core.config import Config, with_overrides
from kolibri.core.journal import Journal

ROLLING = 20  # trades in the rolling expectancy window
MIN_JUDGE = 10  # fewer trades than this: too early to call a direction
# The setups and parameters were designed with an AI whose training data runs to mid-2026: only market
# data after this date can be a fair out-of-sample test of them (the AI may "remember" older moves).
AI_DESIGN_CUTOFF_MS = int(datetime(2026, 7, 1, tzinfo=UTC).timestamp() * 1000)


def _trades(path: str) -> list[dict[str, Any]]:
    if not Path(path).exists():
        return []
    j = Journal(path)
    out = [e.data["trade"] for e in j.query("trade")]
    j.close()
    return sorted(out, key=lambda t: int(t["closed_ts"]))


def _series(trades: list[dict[str, Any]]) -> list[dict[str, float | None]]:
    cum, out = 0.0, []
    rs = [float(t["r"]) for t in trades]
    for i, t in enumerate(trades):
        cum += rs[i]
        window = rs[max(0, i + 1 - ROLLING): i + 1]
        out.append({"ts": int(t["closed_ts"]), "r": rs[i], "cum_r": round(cum, 4),
                    "rolling": round(statistics.mean(window), 4) if len(window) >= min(ROLLING, 5) else None})
    return out


def judge(rs: list[float], baseline: float | None) -> dict[str, str]:
    """Plain-language direction call from closed-trade R multiples."""
    n = len(rs)
    if n < MIN_JUDGE:
        return {"level": "wait", "title": "Nog te vroeg om te oordelen",
                "text": f"{n} van minimaal {MIN_JUDGE} trades. Laat het systeem draaien en verander niets."}
    exp = statistics.mean(rs)
    recent = statistics.mean(rs[-ROLLING:])
    base = f" (backtest: {baseline:+.2f} R)" if baseline is not None else ""
    if exp <= 0 and n >= 2 * MIN_JUDGE:
        return {"level": "bad", "title": "Niet op koers",
                "text": f"Gemiddeld {exp:+.2f} R per trade over {n} trades{base}. Niet doorgaan naar de volgende fase;"
                        " zoek uit waarom (fees? slippage? andere markt?)."}
    if exp <= 0 or (baseline is not None and exp < 0.5 * baseline):
        return {"level": "warn", "title": "Twijfelachtig",
                "text": f"Gemiddeld {exp:+.2f} R per trade{base}; laatste {min(n, ROLLING)}: {recent:+.2f} R."
                        " Nog niet doorgaan; meer trades verzamelen."}
    if baseline is not None and n >= ROLLING and recent < 0.5 * baseline:
        return {"level": "warn", "title": "Let op: recente trades zwakker",
                "text": f"Over alle {n} trades gemiddeld {exp:+.2f} R{base}, maar de laatste {ROLLING} maar"
                        f" {recent:+.2f} R. Nog niet naar de volgende fase; kijk of de markt veranderd is."}
    return {"level": "good", "title": "Op koers",
            "text": f"Gemiddeld {exp:+.2f} R per trade over {n} trades{base}; laatste {min(n, ROLLING)}:"
                    f" {recent:+.2f} R. Ga door volgens het stappenplan."}


def _check_progress(c: dict[str, Any]) -> float:
    """0..1: how far a metric is toward its bar (1 = passed)."""
    if c.get("pass"):
        return 1.0
    try:
        v, t = float(c["value"]), float(c["threshold"])
    except (TypeError, ValueError):
        return 0.0
    if c["op"] in (">=", ">"):
        return max(0.0, min(0.99, v / t)) if t > 0 else 0.0
    return max(0.0, min(0.99, t / v)) if v > 0 else 0.0  # "<=" / "<": lower is better


def _nl(x: float, d: int = 2, sign: bool = False) -> str:
    """Dutch number format for the dashboard: 1.234,56 (dot for thousands, comma for decimals)."""
    s = f"{x:+,.{d}f}" if sign else f"{x:,.{d}f}"
    return s.translate(str.maketrans(",.", ".,")).replace("-", "−")


def quant(trades: list[dict[str, Any]], cfg: Config, rep: dict[str, Any]) -> dict[str, Any]:
    """The casino view of a trade history: EV after costs, how sure, how big to bet, what streaks cost."""
    rs = [float(t["r"]) for t in trades]
    costs = [float(t.get("fees") or 0) * float(t["r"]) / float(t["pnl"]) for t in trades
             if float(t.get("pnl") or 0) and float(t["r"])]  # fees in R
    risk = float(cfg.risk.risk_per_trade_pct) / 100
    n = len(rs)
    wins, losses = [r for r in rs if r > 0], [-r for r in rs if r < 0]
    p = len(wins) / n if n else 0.0
    avg_win = statistics.mean(wins) if wins else 0.0
    avg_loss = statistics.mean(losses) if losses else 0.0
    # net win / loss already contain the costs, so break-even = loss / (win + loss) with cost 0
    be = edge.breakeven_winrate(avg_win, avg_loss, 0.0) if wins and losses else None
    ci = edge.winrate_ci(p, n)
    half_kelly = max(0.0, edge.kelly(p - 0.02, avg_win / avg_loss)) / 2 if wins and losses else 0.0
    streak = run = 0
    for r in rs:
        run = run + 1 if r < 0 else 0
        streak = max(streak, run)
    cum = peak = dd_r = 0.0
    for r in rs:
        cum += r
        peak = max(peak, cum)
        dd_r = max(dd_r, peak - cum)
    dd = min(0.99, dd_r * risk)  # each R is ~risk of the account
    ev_r = statistics.mean(rs) if rs else 0.0
    cost_r = statistics.mean(costs) if costs else 0.0
    t = edge.t_score(rs)
    req_t = edge.required_t(cfg.graduation.ideas_tested, float(cfg.graduation.min_t_score))
    needed = edge.trades_needed(p, be) if be is not None else None
    wf = rep.get("walk_forward", [])
    unseen = bool(wf) and min(int(w["start"]) for w in wf) >= AI_DESIGN_CUTOFF_MS
    pos_windows = next((c["pass"] for c in rep.get("checks", []) if c["name"] == "oos.positive_windows"), False)

    def item(q: str, ok: bool, value: str, rule: str) -> dict[str, Any]:
        return {"q": q, "pass": bool(ok), "value": value, "rule": rule}

    checklist_ = [
        item("Verwachte winst per trade na alle kosten", n > 0 and ev_r > 0,
             f"{_nl(ev_r, 3, True)} R" if n else "geen trades", "boven 0"),
        item("Genoeg trades om de winkans te vertrouwen", needed is not None and n >= needed,
             f"{_nl(n, 0)} van {_nl(needed, 0)}" if needed else f"{_nl(n, 0)} · winkans onder break-even",
             "hele 95 %-band boven break-even"),
        item("Geen geluk: t-score", t >= req_t, _nl(t),
             f"minstens {_nl(req_t, 1)} ({cfg.graduation.ideas_tested} ideeën geteld)"),
        item("Getest op data die het ontwerp niet kende", unseen and bool(pos_windows),
             "geen rapport" if not wf else "deels vóór de AI-trainingsgrens" if not unseen
             else "ja" if pos_windows else "te weinig winstgevende tijdvakken",
             "walk-forward, na juli 2026, ≥ 3 winstgevende tijdvakken"),
        item("Inzet per trade ≤ halve Kelly", n > 0 and risk <= half_kelly,
             f"{_nl(risk * 100)} % vs {_nl(half_kelly * 100)} %", "Kelly met 2 punten lagere winkans, gehalveerd"),
        item("Edge als die live maar de helft is", n > 0 and ev_r > cost_r, f"{_nl((ev_r - cost_r) / 2, 3, True)} R",
             "halve bruto edge min volle kosten > 0"),
        item("Munten die samen bewegen als één bet", True, "actief", "risk officer: effectief aantal bets"),
        item("Wie plaatst de orders", True, "code", "nooit een denkend model tussen signaal en order"),
    ]
    return {
        "n": n, "win_rate": p, "ci": ci, "avg_win_r": avg_win, "avg_loss_r": avg_loss, "cost_r": cost_r,
        "ev_r": ev_r, "breakeven": be, "trades_needed": needed, "t_score": t, "required_t": req_t,
        "half_kelly": half_kelly, "risk": risk, "longest_streak": streak,
        "p_streak10_500": edge.prob_losing_streak(500, 1 - p, 10) if n else None,
        "streak_cost": [[x, edge.drawdown_after_losses(10, x / 100)] for x in (0.25, 0.5, 1, 2, 5)],
        "max_dd_pct": dd * 100, "recovery_pct": edge.recovery_gain(dd) * 100,
        "monte_carlo": edge.monte_carlo(rs, horizon=100, paths=300) if n >= 5 else [],
        "returns": rs, "checklist": checklist_, "passed": sum(c["pass"] for c in checklist_),
    }


def build_progress(cfg: Config) -> dict[str, Any]:
    phases: list[dict[str, Any]] = []
    for title, items in checklist(cfg):
        done = sum(1 for i in items if i.ok)
        blocking = [i for i in items if i.ok is False]
        phases.append({"title": title, "done": done, "total": len(items),
                       "status": "done" if not blocking else ("partial" if done else "todo"),
                       "items": [{"ok": i.ok, "text": i.text, "fix": i.fix} for i in items]})
    current = next((i for i, p in enumerate(phases) if p["status"] != "done"), len(phases))
    next_fix = next((it["fix"] for p in phases for it in p["items"] if it["ok"] is False), "")

    rp = Path(cfg.graduation.report_path)
    rep: dict[str, Any] = json.loads(rp.read_text()) if rp.exists() else {}
    baseline = rep.get("oos_stats", {}).get("expectancy_r") if rep else None
    checks = [{**c, "progress": _check_progress(c)} for c in rep.get("checks", [])]

    paper = _trades(with_overrides(cfg, {"mode": "paper"}).state_path)
    live = _trades(with_overrides(cfg, {"mode": "live"}).state_path)
    # judge on canary/live once it has enough trades; until then paper is the better evidence
    use_live = len(live) >= MIN_JUDGE or not paper
    active = live if use_live else paper
    return {
        "phases": phases,
        "current_phase": current,
        "next_step": next_fix,
        "stage": rep.get("stage", "none") if rep else "geen rapport",
        "verdict_text": rep.get("verdict", "") if rep else "",
        "fingerprint_ok": bool(rep) and rep.get("config_fingerprint") == cfg.fingerprint(),
        "baseline_expectancy_r": baseline,
        "checks": checks,
        "paper": _series(paper),
        "live": _series(live),
        "quant": quant(active, cfg, rep) | {"source": "canary/live" if use_live else "paper"},
        "direction": judge([float(t["r"]) for t in active], baseline) | {
            "source": "canary/live" if use_live else "paper",
            "note": (f"canary/live: {len(live)} trades, oordeel volgt vanaf {MIN_JUDGE}"
                     if live and not use_live else "")},
    }
