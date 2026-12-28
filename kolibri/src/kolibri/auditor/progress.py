"""Progress view: are we moving toward live, and is performance heading the right way? Read-only.

Combines the preflight checklist (where on the road to live), the latest graduation report (how far
each metric is from its bar) and the paper / canary journals (cumulative and rolling R vs the
backtest baseline) into one verdict a human can read in five seconds."""

from __future__ import annotations

import json
import math
import statistics
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from kolibri.auditor import edge
from kolibri.auditor.ideas import ideas_tested
from kolibri.auditor.preflight import checklist
from kolibri.core.config import Config, with_overrides
from kolibri.core.journal import Journal

ROLLING = 20  # trades in the rolling expectancy window
MIN_JUDGE = 10  # fewer trades than this: too early to call a direction
# The trading rules were last changed with an AI whose training data runs to October 2026: only market
# data after this date can be a fair out-of-sample test of them (the AI may "remember" older moves).
AI_DESIGN_CUTOFF_MS = int(datetime(2026, 11, 1, tzinfo=UTC).timestamp() * 1000)
# "Who is paying me, and why?" An edge is money someone else leaves on the table. These are hypotheses, to be
# confirmed by the measured gross result; a setup without a payer is hope, not an edge.
WHO_PAYS: dict[str, str] = {
    "A_pullback": "traders die in een stijgende trend te vroeg of in paniek verkopen",
    "B_meanrev": "paniekverkopers die tegen elke prijs weg willen",
    "C_breakout": "traders die laat instappen en achter de uitbraak aan kopen",
    "D_sweep": "traders van wie de stop-loss net onder een bodem afgaat",
}
FADE = (("Backtest", 0.0), ("Nieuwe data", 0.26), ("Als het bekend is", 0.58))  # McLean & Pontiff (2016)
YEAR_MS = 365.25 * 86_400_000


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


def _cost_r(t: dict[str, Any]) -> float:
    """Fees of one journaled trade, in R."""
    pnl = float(t.get("pnl") or 0)
    return float(t.get("fees") or 0) * float(t["r"]) / pnl if pnl else 0.0


def quant(trades: list[dict[str, Any]], cfg: Config, rep: dict[str, Any]) -> dict[str, Any]:
    """The casino view of a trade history: EV after costs, how sure, how big to bet, what streaks cost."""
    rs = [float(t["r"]) for t in trades]
    costs = [_cost_r(t) for t in trades]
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
    ideas = ideas_tested(cfg)
    req_t = edge.required_t(ideas, float(cfg.graduation.min_t_score))
    needed = edge.trades_needed(p, be) if be is not None else None
    wf = rep.get("walk_forward", [])
    unseen = bool(wf) and min(int(w["start"]) for w in wf) >= AI_DESIGN_CUTOFF_MS
    pos_windows = next((c["pass"] for c in rep.get("checks", []) if c["name"] == "oos.positive_windows"), False)

    setups: list[dict[str, Any]] = []
    for s in sorted({str(x.get("setup", "")) for x in trades}):
        own = [x for x in trades if str(x.get("setup", "")) == s]
        sr = [float(x["r"]) for x in own]
        sc = statistics.mean(_cost_r(x) for x in own)
        setups.append({"setup": s, "n": len(own), "net_r": statistics.mean(sr), "cost_r": sc,
                       "gross_r": statistics.mean(sr) + sc, "t_score": edge.t_score(sr), "payer": WHO_PAYS.get(s)})
    unnamed = [x["setup"] or "onbekend" for x in setups if not x["payer"]]

    payoff = avg_win / avg_loss if avg_loss else 0.0
    full_kelly = max(0.0, edge.kelly(p, payoff)) if wins and losses else 0.0
    years = (int(trades[-1]["closed_ts"]) - int(trades[0]["closed_ts"])) / YEAR_MS if n >= 5 else 0.0
    per_year = n / years if years > 1 / 365.25 else None  # under a day of trades: no yearly pace yet
    skill = t / math.sqrt(n) if n else 0.0  # average result in units of its own noise, per trade

    def item(q: str, ok: bool, value: str, rule: str) -> dict[str, Any]:
        return {"q": q, "pass": bool(ok), "value": value, "rule": rule}

    checklist_ = [
        item("Verwachte winst per trade na alle kosten", n > 0 and ev_r > 0,
             f"{_nl(ev_r, 3, True)} R" if n else "geen trades", "boven 0"),
        item("Genoeg trades om de winkans te vertrouwen", needed is not None and n >= needed,
             f"{_nl(n, 0)} van {_nl(needed, 0)}" if needed else f"{_nl(n, 0)} · winkans onder break-even",
             "hele 95 %-band boven break-even"),
        item("Geen geluk: t-score", t >= req_t, _nl(t),
             f"minstens {_nl(req_t, 1)} ({ideas} ideeën geteld)"),
        item("Getest op data die het ontwerp niet kende", unseen and bool(pos_windows),
             "geen rapport" if not wf else "deels vóór de AI-trainingsgrens" if not unseen
             else "ja" if pos_windows else "te weinig winstgevende tijdvakken",
             "walk-forward, na oktober 2026, ≥ 3 winstgevende tijdvakken"),
        item("Inzet per trade ≤ halve Kelly", n > 0 and risk <= half_kelly,
             f"{_nl(risk * 100)} % vs {_nl(half_kelly * 100)} %", "Kelly met 2 punten lagere winkans, gehalveerd"),
        item("Edge als die live maar de helft is", n > 0 and ev_r > cost_r, f"{_nl((ev_r - cost_r) / 2, 3, True)} R",
             "halve bruto edge min volle kosten > 0"),
        item("Wie betaalt ons, en waarom", n > 0 and not unnamed,
             "geen trades" if not n else f"onbekend bij {', '.join(unnamed)}" if unnamed else "benoemd",
             "elke strategie heeft een tegenpartij die geld laat liggen"),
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
        "still_down": [[k, edge.prob_down_after(k, p, avg_win, avg_loss, 0.0)] for k in (10, 100, 500, 1000, 2000)]
        if n >= 5 and wins and losses else [],
        "full_kelly": full_kelly,
        "kelly_curve": [[m / 10, edge.growth(p, payoff, full_kelly * m / 10)] for m in range(25)
                        if full_kelly * m / 10 < 1] if full_kelly else [],
        "fade": [[name, (ev_r + cost_r) * (1 - cut), (ev_r + cost_r) * (1 - cut) - cost_r] for name, cut in FADE]
        if n else [],
        "skill": skill, "per_year": per_year,
        "years_to_proof": max(0.0, (req_t / skill) ** 2 - n) / per_year if per_year and skill > 0 else None,
        "setups": setups, "ideas": ideas,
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
    stage = rep.get("stage", "none") if rep else "geen rapport"
    fingerprint_ok = bool(rep) and rep.get("config_fingerprint") == cfg.fingerprint()
    direction = judge([float(t["r"]) for t in active], baseline)
    if direction["level"] == "good" and not (fingerprint_ok and stage == "live"):  # good trades are not a release
        direction["title"] += (", nu alleen kleine orders" if fingerprint_ok and stage == "canary"
                               else ", nog niet klaar voor echt geld")
    return {
        "phases": phases,
        "current_phase": current,
        "next_step": next_fix,
        "stage": stage,
        "verdict_text": rep.get("verdict", "") if rep else "",
        "fingerprint_ok": fingerprint_ok,
        "baseline_expectancy_r": baseline,
        "checks": checks,
        "paper": _series(paper),
        "live": _series(live),
        "quant": quant(active, cfg, rep) | {"source": "canary/live" if use_live else "paper"},
        "direction": direction | {
            "source": "canary/live" if use_live else "paper",
            "note": (f"canary/live: {len(live)} trades, oordeel volgt vanaf {MIN_JUDGE}"
                     if live and not use_live else "")},
    }
