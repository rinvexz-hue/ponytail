"""`kolibri research`: the whole phase-2 question in one run, with one go / stop answer.

Backtest per setup, the GOD-MODE rules traded as-is, the optimizer's advice, the graduation report
and the casino checklist, written to data/research_report.md (Dutch, for the human) and .json."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from kolibri.auditor import edge
from kolibri.auditor.ideas import ideas_tested, log_ideas
from kolibri.auditor.progress import WHO_PAYS, _nl, quant
from kolibri.backtest.engine import run
from kolibri.core.config import Config, with_overrides
from kolibri.core.models import Bar, ClosedTrade

MIN_TRADES = 30  # LIVE_TESTPLAN fase 2: fewer trades in the test period = stop


def _dicts(trades: list[ClosedTrade]) -> list[dict[str, Any]]:
    return [{"r": str(t.r), "fees": str(t.fees), "pnl": str(t.pnl), "setup": t.setup, "opened_ts": t.opened_ts,
             "closed_ts": t.closed_ts} for t in trades]


def score(trades: list[ClosedTrade]) -> dict[str, float]:
    """Gross edge, what the fees take, and what is left: shows whether the signal or the fee is the problem."""
    rs = [float(t.r) for t in trades]
    n = max(1, len(rs))
    net, cost = sum(rs) / n, sum(t.cost_r for t in trades) / n
    return {"trades": len(rs), "gross_r": net + cost, "cost_r": cost, "expectancy_r": net, "t_score": edge.t_score(rs)}


def by_setup(trades: list[ClosedTrade]) -> dict[str, dict[str, float]]:
    return {s: score([t for t in trades if t.setup == s]) for s in sorted({t.setup for t in trades})}


def verdict(stats: dict[str, Any], stage: str | None) -> tuple[str, str]:
    """The phase-2 rule from LIVE_TESTPLAN: a negative expectancy after costs, or too few trades, is a stop."""
    n, exp = int(stats.get("trades", 0)), float(stats.get("expectancy_r", 0.0))
    if n < MIN_TRADES:
        return "stop", (f"STOP: {n} trades in de testperiode (minimaal {MIN_TRADES}). Te weinig om iets te zeggen;"
                        " op dit fee-niveau komen de signalen zelden door de kostencontrole.")
    if exp <= 0:
        return "stop", (f"STOP: gemiddeld {_nl(exp, 3, True)} R per trade na kosten over {n} trades. Live gaan levert"
                        " op dit fee-niveau verwacht verlies op. Niet doorgaan; eerst de kosten omlaag of een betere"
                        " strategie.")
    if stage in ("canary", "live"):
        return "go", f"DOOR: {n} trades, {_nl(exp, 3, True)} R per trade en de graduatie geeft '{stage}' vrij."
    return "paper", (f"DOOR NAAR PAPER (fase 3): {n} trades met {_nl(exp, 3, True)} R per trade na kosten. Nog niet"
                     " live: de graduatie-checks hieronder moeten eerst groen worden met paper-bewijs.")


def render(r: dict[str, Any]) -> str:
    q = r["casino"]
    lines = [
        "# KOLIBRI research-rapport", "",
        f"**{r['verdict_text']}**", "",
        f"Periode: {r['days']} dagen · symbolen: {', '.join(r['symbols'])} · fees maker/taker "
        f"{_nl(r['fees'][0] * 100)} % / {_nl(r['fees'][1] * 100)} %", "",
        "## Per setup", "",
        "Alle signalen die KOLIBRI's andere filters halen, ook zonder bewezen edge. Bruto = wat het signaal waard is;"
        " kosten = fees. Bruto rond 0 = geen edge; bruto positief maar netto negatief = de fees zijn het probleem.", "",
        "| setup | trades | bruto | kosten | netto per trade | t-score | wie betaalt ons? (hypothese) |",
        "|---|---|---|---|---|---|---|",
        *[f"| {s} | {v['trades']} | {_nl(v['gross_r'], 3, True)} R | {_nl(v['cost_r'], 3)} R "
          f"| {_nl(v['expectancy_r'], 3, True)} R | {_nl(v['t_score'])} "
          f"| {WHO_PAYS.get(s) or 'niet te noemen: hoop, geen edge'} |" for s, v in r["by_setup"].items()],
        "", f"Met de huidige instellingen (inclusief de eis op verwachte winst) handelt KOLIBRI hiervan "
        f"{r['gated_trades']} trades.",
        "", "## GOD MODE-regels kaal gehandeld (E_gm, zonder KOLIBRI-filters)", "",
        (f"{r['gm_raw']['trades']} trades: bruto {_nl(r['gm_raw']['gross_r'], 3, True)} R, kosten "
         f"{_nl(r['gm_raw']['cost_r'], 3)} R, netto {_nl(r['gm_raw']['expectancy_r'], 3, True)} R per trade, "
         f"t-score {_nl(r['gm_raw']['t_score'])}." if r["gm_raw"]["trades"] else "Geen trades."),
        "", "## Casino-checklist (alle backtest-trades)", "",
        *[f"- {'✅' if c['pass'] else '❌'} {c['q']}: **{c['value']}** (regel: {c['rule']})" for c in q["checklist"]],
        "", "## Optimizer", "", r["optimizer"], "",
        f"Geteste ideeën tot nu toe: {r['ideas']} (logboek: data/ideas.jsonl). Hoe meer ideeën, hoe hoger de lat"
        " voor de t-score.", "",
        "## Graduatie", "", f"Fase: **{r['stage']}** · zie data/graduation_report.md voor elke check.", "",
    ]
    return "\n".join(lines)


def research(cfg: Config, bars: dict[str, list[Bar]], days: int, skip_optimize: bool = False,
             out_dir: str = "data") -> dict[str, Any]:
    from kolibri.auditor.graduation import build_report, write_report
    from kolibri.auditor.optimize import EXPLORE, optimize, write_optimize_report

    gated = run(cfg, bars)
    # unproven setups are blocked by the expected-R gate: judge them with that gate open, or nothing is measured
    res = gated if len(gated.trades) >= MIN_TRADES else run(with_overrides(cfg, EXPLORE), bars)
    raw = run(with_overrides(cfg, {"strategy.raw_setups": ["E_gm"]}), bars)
    gm = [t for t in raw.trades if t.setup == "E_gm"]
    log_ideas(cfg, "research", [(cfg, s, [t for t in res.trades if t.setup == s]) for s in by_setup(res.trades)]
              + [(cfg, "E_gm kaal", gm)])
    opt_text = "overgeslagen (--skip-optimize)"
    if not skip_optimize:
        opt = optimize(cfg, bars)
        write_optimize_report(opt, f"{out_dir}/optimize_report.json")
        opt_text = (f"Advies: nieuwe waarden {opt['overrides']} (toepassen met `kolibri optimize --apply`)."
                    if opt["overrides"] else "Advies: huidige instellingen houden.")
    paper = with_overrides(cfg, {"mode": "paper"}).state_path
    live = with_overrides(cfg, {"mode": "live"}).state_path
    rep = build_report(cfg, bars, paper, False, live)
    write_report(rep, cfg.graduation.report_path)
    level, text = verdict(res.stats, rep["stage"])
    result = {
        "verdict": level, "verdict_text": text, "days": days, "symbols": list(cfg.symbols),
        "fees": [float(cfg.venue_cfg.maker), float(cfg.venue_cfg.taker)],
        "stats": {k: v for k, v in res.stats.items() if not k.startswith("by_")},
        "by_setup": by_setup(res.trades),
        "gated_trades": len(gated.trades), "gm_raw": score(gm),
        "rejections": res.rejections, "optimizer": opt_text, "stage": rep["stage"], "ideas": ideas_tested(cfg),
        "casino": quant(_dicts(res.trades), cfg, rep),
    }
    Path(out_dir).mkdir(parents=True, exist_ok=True)
    Path(out_dir, "research_report.json").write_text(json.dumps(result, indent=2, default=str))
    Path(out_dir, "research_report.md").write_text(render(result))
    return result
