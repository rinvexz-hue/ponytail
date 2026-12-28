"""Edge maths: is a strategy a casino or a gambler? Pure functions, no I/O.

Expected value after costs, break-even win rate, how sure a win rate is, how many trades it takes,
t-score against luck (and the bar when many ideas were tried), Kelly sizing, losing streaks,
drawdown and recovery, correlated trades as fewer real bets, Monte Carlo of the next trades.
All amounts in R (one R = the money risked on a trade) unless stated otherwise."""

from __future__ import annotations

import math
import random
import statistics
from collections.abc import Sequence

Z95 = 1.959964


def ev(p: float, win: float, loss: float, cost: float) -> float:
    """What one trade makes on average: win% x win - loss% x loss - cost."""
    return p * win - (1 - p) * loss - cost


def breakeven_winrate(win: float, loss: float, cost: float) -> float:
    """Win rate at which EV is exactly 0: (loss + cost) / (win + loss)."""
    return (loss + cost) / (win + loss)


def winrate_ci(p: float, n: int, z: float = Z95) -> tuple[float, float]:
    """Range the true win rate sits in, 95 % sure (normal approximation)."""
    if n <= 0:
        return 0.0, 1.0
    h = z * math.sqrt(p * (1 - p) / n)
    return max(0.0, p - h), min(1.0, p + h)


def trades_needed(p: float, breakeven: float, z: float = Z95) -> int | None:
    """Trades before the whole 95 % range of the win rate clears break-even; None if it never will."""
    if p <= breakeven:
        return None
    return math.ceil(z * z * p * (1 - p) / (p - breakeven) ** 2)


def t_score(rs: Sequence[float]) -> float:
    """How far the average result is from zero, in units of its own noise: mean / sd x sqrt(n)."""
    if len(rs) < 2:
        return 0.0
    sd = statistics.stdev(rs)
    return statistics.mean(rs) / sd * math.sqrt(len(rs)) if sd > 0 else 0.0


def expected_max_t(ideas: int) -> float:
    """Best t-score expected from `ideas` strategies with zero edge (Blom's order-statistic approximation)."""
    if ideas <= 1:
        return 0.0
    return statistics.NormalDist().inv_cdf((ideas - 0.375) / (ideas + 0.25))


def required_t(ideas: int, floor: float = 3.0) -> float:
    """The bar: at least 3.0 (Harvey, Liu & Zhu 2016), higher when more ideas were tried."""
    return max(floor, expected_max_t(ideas))


def kelly(p: float, payoff: float) -> float:
    """Fraction of the account that grows it fastest: win% - loss% / payoff (payoff = avg win / avg loss)."""
    return p - (1 - p) / payoff if payoff > 0 else -1.0


def growth(p: float, payoff: float, bet: float) -> float:
    """Average log growth of the account per trade when `bet` of it is lost on each losing trade."""
    if bet >= 1:
        return -math.inf
    return p * math.log(1 + bet * payoff) + (1 - p) * math.log(1 - bet)


def quality(skill: float, bets: float) -> float:
    """Fundamental law (Grinold 1989): quality of a system = skill per bet x sqrt(independent bets a year)."""
    return skill * math.sqrt(bets)


def prob_losing_streak(n: int, q: float, k: int) -> float:
    """Chance of at least one run of >= k losses in n trades, loss probability q. Exact (dynamic programming)."""
    if k <= 0:
        return 1.0
    # state[j] = P(no run of k yet, current run = j)
    state = [1.0] + [0.0] * (k - 1)
    hit = 0.0
    for _ in range(n):
        nxt = [0.0] * k
        nxt[0] = sum(state) * (1 - q)
        for j in range(k - 1):
            nxt[j + 1] = state[j] * q
        hit += state[k - 1] * q
        state = nxt
    return hit


def drawdown_after_losses(k: int, risk: float) -> float:
    """Account drop after k straight losses, each risking `risk` of the account (e.g. 0.0025)."""
    return 1 - (1 - risk) ** k


def recovery_gain(drawdown: float) -> float:
    """Gain needed to get back after a drop: a 50 % loss needs +100 %."""
    return drawdown / (1 - drawdown) if drawdown < 1 else math.inf


def effective_bets(n: int, rho: float) -> float:
    """How many independent bets n positions really are at average correlation rho."""
    return n / (1 + (n - 1) * rho) if n > 0 else 0.0


def prob_down_after(n: int, p: float, win: float, loss: float, cost: float) -> float:
    """Chance the total is still below zero after n trades of this exact edge (binomial, exact)."""
    total = 0.0
    for k in range(n + 1):
        if k * win - (n - k) * loss - n * cost < 0:
            total += math.exp(math.lgamma(n + 1) - math.lgamma(k + 1) - math.lgamma(n - k + 1)
                              + k * math.log(p) + (n - k) * math.log(1 - p))
    return total


def monte_carlo(rs: Sequence[float], horizon: int = 100, paths: int = 500,
                seed: int = 7) -> list[tuple[float, ...]]:
    """Reshuffle past trade results into `paths` possible futures: 5 / 25 / 50 / 75 / 95th percentile of
    the cumulative R after each of the next `horizon` trades."""
    if not rs:
        return []
    rng = random.Random(seed)
    runs = [[0.0] * horizon for _ in range(paths)]
    for run in runs:
        acc = 0.0
        for i in range(horizon):
            acc += rng.choice(rs)
            run[i] = acc
    out = []
    for i in range(horizon):
        col = sorted(r[i] for r in runs)
        out.append(tuple(round(col[int(q * (paths - 1))], 3) for q in (0.05, 0.25, 0.5, 0.75, 0.95)))
    return out
