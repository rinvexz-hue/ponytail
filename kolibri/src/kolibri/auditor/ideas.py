"""Logbook of every strategy idea tried, winners and losers: data/ideas.jsonl, next to the graduation report.

The more ideas are tested, the better the best one looks by pure luck, so the t-score bar has to rise with
the count. A config or setup counts once however often it is re-run; any changed value is a new idea."""

from __future__ import annotations

import json
import time
from collections.abc import Iterable
from pathlib import Path

from kolibri.auditor import edge
from kolibri.core.config import Config
from kolibri.core.models import ClosedTrade


def _path(cfg: Config) -> Path:
    return Path(cfg.graduation.report_path).with_name("ideas.jsonl")


def _ids(cfg: Config) -> set[str]:
    p = _path(cfg)
    ids = set()
    for line in p.read_text().splitlines() if p.exists() else []:
        try:
            ids.add(str(json.loads(line)["id"]))
        except (ValueError, KeyError, TypeError):
            ids.add(line)  # a damaged line was still an idea: never lower the bar
    return ids


def log_ideas(cfg: Config, kind: str, ideas: Iterable[tuple[Config, str, list[ClosedTrade]]]) -> None:
    """Append (config, setup or "" for all, trades) results that are not in the logbook yet."""
    seen, lines = _ids(cfg), []
    for c, setup, trades in ideas:
        key = f"{c.fingerprint()}:{setup}"
        if key in seen:
            continue
        seen.add(key)
        rs = [float(t.r) for t in trades]
        lines.append(json.dumps({"id": key, "ts": int(time.time() * 1000), "kind": kind, "setup": setup or "alle",
                                 "trades": len(rs), "net_r": round(sum(rs) / len(rs), 4) if rs else None,
                                 "t_score": round(edge.t_score(rs), 3)}) + "\n")
    if lines:
        _path(cfg).parent.mkdir(parents=True, exist_ok=True)
        with _path(cfg).open("a") as f:
            f.writelines(lines)


def ideas_tested(cfg: Config) -> int:
    """Everything tried before the logbook existed (config) plus every distinct idea logged since."""
    return cfg.graduation.ideas_tested + len(_ids(cfg))
