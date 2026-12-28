# Review log

Three passes against the checklist in the brief (consistency, time, lookahead, money, orders,
concurrency, resilience, signals, backtest realism, security). Every issue that was found, how it
was fixed, and what now covers it.

## Pass 1 — correctness of the trade path (after M1–M9 were first assembled)

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 1 | Consistency | YAML parses bare `off` as `false`: config failed to load | quoted `"off"` | `cfg` fixture (every test), `test_blackouts` |
| 2 | Money / risk | 0.25 % risk with tight scalping stops needs > 1x notional; spot 1x would veto nearly every trade | size capped at 98 % of 1x notional headroom (risk lands ≤ 0.25 %, never levered) | `test_sizing_never_exceeds_risk_cap_and_respects_filters` (hypothesis) |
| 3 | Journal | `trade` event crashed (`symbol` kwarg clash) | journal the `ClosedTrade` as one field | all backtest tests |
| 4 | Orders | entry filling after our cancel raised "fill without intent" | intents kept per entry order id; late fills create a protected position | `test_fill_after_cancel_race_still_protected` |
| 5 | Signals | dead config: with the score→win-prob prior (0.004/pt) `min_net_r 0.25` was unreachable | prior slope 0.01/pt (documented as uncalibrated) | `test_baseline_passes_every_gate_with_default_risk_config` |
| 6 | Signals | `score` gate unreachable: a low score always failed `4_net_r` first | score checked before the cost gate | `test_each_gate_fails[...score]` |
| 7 | Consistency | typo in `tunable` raised AttributeError instead of a config error | validator raises ValueError | `test_config_consistency_is_enforced` |
| 8 | Resilience | reconcile detected an unexpected position but the kill switch could not flatten it (unknown locally) | orphan adopted and market-exited immediately | `test_reconcile_unexpected_position_is_flattened`, `test_restart_mid_position_ends_flat_and_consistent` |
| 9 | Orders | kill with a pending entry that fills before the cancel lands → managed position while halted | cancelled entries remembered; a late fill is flattened with the kill reason | `test_kill_with_pending_entry_that_fills_late_ends_flat` |
| 10 | Orders / venue | Binance spot has no reduce-only and locks balance per resting sell: 100 % stop + resting TP1 = rejects | `supports_reduce_only` capability; spot TPs are synthetic market exits (taker cost modelled in backtest/paper) | `test_spot_tp_is_synthetic_and_never_oversells`, `test_spot_mean_reversion_target_exits_everything` |
| 11 | Consistency | `order_rate_per_min` was dead config | entries rejected (`8_risk_rate_limit`) when the budget is spent; stops/exits never throttled | `test_order_rate_budget` |
| 12 | Resilience | `Desk._touch` asserted on a symbol with no print yet → bar task death | falls back to the bar close | `test_touch_falls_back_to_bar_close_before_first_print` |
| 13 | Money | live adapter sent float quantities; fees in base asset would break reconciliation | exact decimal strings; refuse to start without BNB when the discount is configured | not testable without the venue (see KNOWN_LIMITATIONS) |
| 14 | Resilience | `poll_ack` returns at once without Telegram → treated as a dead task → spurious kill at startup | only scheduled when configured; clean returns still count as task death | `test_paper_runtime_streams_and_kills_on_stale_data` |

## Pass 2 — concurrency, memory, walk-forward

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 15 | Concurrency | live adapter awaits yield mid-Executioner: trade stream, bar clock, watchdog, reconcile and dashboard could interleave (e.g. two stops placed) | one runtime lock around every Desk mutation (`ponytail:` note on its ceiling) | `test_runtime_serialises_desk_mutations` (fails with peak 3 concurrent calls when the lock is removed) |
| 16 | Memory | `Desk.intents` grew without bound in a long-lived process | bounded deque | — (trivial) |
| 17 | Backtest | `--optimize` searched an arbitrary tunable index and fitted window 1 on its own warm-up | grid on the first two tunables, windows ≥ 2 only | — (optional path; default graduation uses fixed params) |
| 18 | Concurrency | kill task spawned on task death was fire-and-forget | kept referenced; goes through the lock | `test_paper_runtime_streams_and_kills_on_stale_data` |
| 19 | Security | dashboard re-arm bypassed the lock | `Runtime.rearm()` under the lock | `test_dashboard_requires_token` |

## Pass 3 — full system run (paper runtime + real browser against a fake exchange)

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 20 | Concurrency | FastAPI ran sync handlers in a threadpool → SQLite "created in another thread" on `/api/state` | all handlers async (event-loop thread owns the journal) | found and verified by a headless-Chromium run of the dashboard; TestClient uses its own thread so it cannot reproduce it |
| 21 | Resilience | paper restart restored cash but dropped holdings (equity jump, could fake a drawdown kill) | full paper account persisted; restart goes through orphan → flatten → halt like live | `test_paper_restart_mid_position_is_flattened_and_halted` |
| 22 | UI | "no_setup" shown as a warning chip; stale status text | neutral chip; status cleared on success | visual check (desktop dark + 390 px light, no horizontal scroll) |

Final pass-3 re-scan after these fixes: no float in the price/qty/fee path, no naive datetimes,
no config field unused, every gate has a pass and a fail test, ruff + `mypy --strict` clean,
full suite green. Risk + execution coverage is enforced ≥ 85 % in CI.

## Venue switch to Kraken (EUR) — re-review

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 23 | Resilience | Kraken websocket only accepts book depths 10/25/100/500/1000; depth 20 would fail on the first live start | depth 25 (top 20 still used) | ccxt source checked; not testable without the venue |
| 24 | Orders | Kraken `cl_ord_id` free text is max 18 chars; ours were 22 | 17-char ids | `test_idempotent_client_ids` |
| 25 | Money | high fees put breakeven+fees above a 1R TP1, so the moved stop would fire instantly | capped one tick under the TP1 fill price | `test_breakeven_stop_never_placed_through_the_market` |
| 26 | Risk | Kraken has a minimum order size per pair (`ordermin`) besides min cost | `min_qty` in symbol config, checked in sizing and TP splitting; live start verifies it | `test_sizing_never_exceeds_risk_cap_and_respects_filters` |
| 27 | Money | Kraken sells default to fees in the base asset, which would drift local vs exchange holdings | every order sends `oflags=fciq` (fees in EUR) | code path; `check-live` |
| 28 | Data | Kraken candles have no taker-buy volume | history rebuilt from public trades through the live BarBuilder; live bars appended locally | `test_paper_runtime_streams_and_kills_on_stale_data` (warm-up via trades) |

## Top-down 4h → 15m re-review

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 29 | Lookahead | the 4h context must never use the forming 4h bar | context updates only on the 15m bar that closes a 4h bar | `test_4h_context_only_updates_on_closed_4h_bar`, `test_future_bars_cannot_change_the_past` |
| 30 | Data | a 15m bar with missing 1m bars (or whose last minute never came) must not trade or vanish | aggregator emits it when the next window starts, flagged incomplete → `5_data_gap` | `test_aggregator_is_causal_and_flags_gaps` |
| 31 | Signals | dedup counted 1m bars after the move to 15m signals | dedup in signal-timeframe bars | `test_no_short_on_spot_and_dedup` |
| 32 | Signals | new 4h gates need both directions tested | stack / slope / EMA50 side / room each fail; baseline passes | `test_each_gate_fails`, `test_baseline_passes_every_gate_with_default_risk_config` |
| 33 | Money | cost gate only looked at the 1R TP1 although half the position targets the 4h level | gate on the expected gross target (TP1 part + 4h-target part) | `test_default_fees_block_small_targets`, `test_net_r_gate` |
| 34 | Tests | timing tests hard-coded 5 s / 10 min / 3 min | tests read entry timeout, time stop and cooldowns from config | `test_time_stop`, `test_entry_timeout_reprices_once_then_abandons`, `test_cooldowns` |
| 35 | Backtest | synthetic generator trended up to ~40 %/day (unrealistic levels in demos) | drift / volatility scaled to ~3 %/day | demo screenshots |

## Optimisation + road-to-live re-review

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 36 | Risk | live mode started the risk officer at the paper equity (10k): a 500 EUR account would trip the −8 % drawdown kill at once | anchors reset to the real balance on the first run of a journal | `test_risk_anchors_reset_to_real_equity` |
| 37 | Resilience | paper and live shared one journal: paper halts / trades would leak into live and into graduation | journal per mode (`data/kolibri-{mode}.sqlite`) | `test_live_start_reports_canary_stage` + graduation defaults |
| 38 | Signals | 4h "levels" were plain 2-day extremes | confirmed swing pivots, causal (known only after 2 closed bars) | `test_4h_pivots_are_confirmed_only_after_two_closed_bars` |
| 39 | Overfitting | an optimiser picking the best grid cell overfits | holdout never seen, fold-median − ½ spread, neighbour smoothing, margin vs current, holdout must not get worse | `test_robust_score_rejects_thin_folds`, synthetic run refuses to change |
| 40 | Overfitting | calibrating win rates on a handful of trades | ≥ 30 trades per setup, shrinkage to 50 %, clamped 15–85 % | `test_calibration_needs_enough_trades_and_shrinks` |
| 41 | Safety | 300 paper trades is unreachable at this horizon, so the old gate made live impossible rather than safe | staged graduation: canary (tiny real orders) then live; live still needs paper quality bars + clean canary | `test_stage_ladder`, `test_canary_caps_order_value` |

## Integration + polish re-review

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 42 | Gates | "expectancy ≥ 0" graduation checks passed with zero trades (empty journal looked green) | no trades → check fails with "geen trades" | `test_live_start_reports_canary_stage`, e2e `graduate` run |
| 43 | Integration | drift detection (live vs backtest) existed but was never called | runs with the daily report; WARN alerts in Dutch | `test_drift_flags_live_worse_than_backtest` |
| 44 | Consistency | docs / CLI disagreed on history length (90 vs 120 days) and named the old single journal | 120 days everywhere; journal per mode in RUNBOOK | grep check |
| 45 | UX | Telegram daily report was the only English message | Dutch, same tone as the dashboard | — |
| 46 | UX | phone: tables scrolled sideways and long labels overflowed (page 499 px wide at 390) | rows become cards, "why no trade" first, labels wrap; KPI grid 4/2 columns; 4h support/resistance as a range bar; glossary collapsible | headless Chromium at 390 px: no horizontal scroll on both tabs |

## Go-live preparation re-review

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 47 | Security | "withdrawals disabled" was only documented, never enforced: a key with *Withdraw Funds* would start live | `check-live` and live start probe a read-only withdraw endpoint; only Kraken's *Permission denied* passes, anything else refuses (fail closed) | `test_only_permission_denied_passes`; ccxt mapping checked (`EGeneral:Permission denied` → `PermissionDenied`) |
| 48 | Deploy | container runs as uid 10001 but bind-mounted `data/` and `config/` belong to the host user: journal cannot be created on a fresh VPS | `chown -R 10001:10001 data config` in fase 0 of the test plan | manual step |

## Venue re-review (checked against Kraken docs and the ccxt source)

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 49 | Time | Kraken server time is whole seconds: the naive drift (`server − midpoint`) reads up to −1000 ms on a perfect clock, so the 250 ms entry gate blocked most live/paper entries and the 1000 ms kill could fire at random | drift = distance of our request window outside the server's 1 s interval | `test_clock_drift_respects_whole_second_server_time` |
| 50 | Orders | ccxt subscribes to Kraken executions with a trade snapshot: every reconnect replays recent fills, and the adapter updated its balances before the executioner's dedup | adapter dedups by exec id before touching any state | `test_fills_survive_reconnect_replay_and_missing_ack` |
| 51 | Resilience | any private-websocket drop ended the fills task → kill → flatten everything (stops are exchange-side, so a 2 s blip cost a full taker exit and a manual re-arm) | private stream retries with backoff; the watchdog kills only if it stays down > `ws_gap_recover_s` | same test + watchdog |
| 52 | Orders | a create call that timed out was reported as rejected even if Kraken booked it; its fills were then dropped (unknown exchange id) and the position sat unprotected until reconciliation | on a network error the order is looked up by client id; fills also map by `cl_ord_id`; reconciliation back-fills ids | `test_timed_out_create_is_looked_up_by_client_id` |
| 53 | Money | Kraken Auto Earn books balances as `EUR.F` / `BTC.F`, which the plain balance omits: equity too low, positions could "vanish" | refuse to start / reconcile while such balances exist; fase 4 says to switch Auto Earn off | `test_auto_earn_balances_are_detected` |
| 54 | Resilience | stale-data kill at 3 s and websocket-gap kill at 5 s were scalping numbers: a quiet EUR book at night would flatten the desk | 30 s / 30 s kill; new entries still need a book ≤ 10 s old | config + `test_each_gate_fails[5_stale]` |
| 55 | Ops | Kraken rejects concurrent use of one key ("Invalid nonce") and Starter REST budget is 15 points | documented: no check-live while the desk runs; one key per process | docs |
| 56 | Orders | **every live TP1 would have killed the desk**: the synthetic TP cancelled the stop, the venue's "canceled" arrived before the TP fill, and the desk "restored" a stop for the *full* size, which Kraken refuses (the sold half is gone) → "protective stop rejected" → kill. The sim hid it because it did not reserve open sells | sim now reserves holdings for open sells like Kraken; stops are amended in place (Kraken AmendOrder) down to the remainder before the TP sells; our own cancel is never "restored"; a refused TP re-protects the full position | `test_spot_tp_is_synthetic_and_never_oversells` (now asserts no alarm), `test_spot_tp_without_amend_never_restores_a_full_size_stop`, `test_refused_synthetic_tp_keeps_the_position_protected`: all three fail on the old code |
| 57 | Orders | moving a stop (partial fill, breakeven, trail) was cancel + new: unprotected gap and an 8-point cancel penalty in Kraken's rate counter each time | amend in place; cancel + replace only as fallback | `test_stop_amend_goes_to_kraken_amendorder_by_client_id` |
| 58 | Venue | entries were allowed while Kraken is in maintenance / cancel-only / post-only: the follow-up market exits and new stops would be refused | Kraken system status polled every 60 s; new entries need "online" (unknown status = no entries) | `test_each_gate_fails[5_venue]` |
| 59 | Ops | Ubuntu's automatic security updates restart Docker, and a restart with an open position flattens and halts (by design) | fase 0: exclude docker/containerd/runc from unattended upgrades; update by hand when flat | docs |
| 60 | Orders | a refused market exit (flatten, kill, time stop) left the position **without a stop** (it was pulled first) and was only retried if a new trigger fired, so after a kill never | refused exit puts the stop back at once and retries the exit every 30 s until it fills | `test_refused_exit_puts_the_stop_back_and_retries` (fails on the old code) |

## Setup E (GOD-MODE rebuild) + TradingView webhook

| # | Area | Decision | Covered by |
|---|---|---|---|
| 61 | Signals | the TradingView script is protected: `E_gm` rebuilds its idea (EMA200 side, zero-lag EMA turning, 20-bar breakout, 1.2 ATR stop, one 1.5R target) from description + chart labels; the 1.5R target was verified from a chart label (risk 66.87, reward 100.31) | `test_setup_e_fires_only_on_a_trend_aligned_breakout`, `test_gm_trade_has_one_target_at_rr_times_risk`, `test_zlema_is_an_ema_of_the_lag_corrected_price` |
| 62 | Safety | "trade the indicator's rules as-is" must not reach live unproven: `raw_setups` skips edge filters in paper/backtest only; live refuses to start while it is set | `test_live_refuses_raw_setups`, `test_raw_mode_trades_the_rules_kolibri_filters_them`, `test_raw_setups_hold_to_target_or_stop_no_time_stop` |
| 63 | Security | the webhook is the only internet-facing part: container-internal app, Caddy TLS + TradingView IP allowlist + POST /tv only + 4 KB body cap, constant-time secret, body never logged, 202 within TradingView's 3 s | `test_webhook_rejects_bad_secret_bad_symbol_and_missing_config` |
| 64 | Signals | a TradingView alert goes through the same gates, risk review and execution as built-in setups; sells are refused on spot | `test_signal_goes_through_gates_risk_and_execution`, `test_signal_with_its_own_stop_and_target` |

Synthetic 30-day backtest, `E_gm` raw (random-walk data, no edge by construction): 75 trades,
−1.31R per trade, fees 3.4× gross. That is the cost floor any real edge must beat.

## Casino-maths review (trading guide + market panels)

| # | Area | Issue | Fix | Covered by |
|---|---|---|---|---|
| 65 | Risk | the correlation control was inert: long-only allows 2 positions, 2 × 0.25 % × 1.5 = 0.75 % never reaches the 1 % heat cap, so two coins at ρ 0.9 risked 0.5 % on what is really one bet | same-direction legs may risk r × their effective number of bets n / (1 + (n−1)ρ); unknown correlation counts as 1 (fail closed) | `test_coins_that_move_together_are_sized_as_one_bet` |
| 66 | Graduation | no test against luck: 300 OOS trades with a small positive mean passed | `oos.t_score` ≥ max(3.0, expected best t of `ideas_tested` zero-edge ideas) | `test_graduation_casino_checks_on_the_guides_own_trade` (the guide's own +$7.50 trade has t = 1.9 at 1 000 trades: not enough) |
| 67 | Graduation | an edge that only survives at full backtest strength was accepted | `oos.edge_after_haircut_r`: half the gross edge minus full costs > 0; `oos.half_kelly_pct` ≥ risk per trade (live stage) | same test |
| 68 | Backtest | optimizer holdout and walk-forward refits started right where the fit data ended | 1-day embargo between learn and test | code |
| 69 | Monitoring | drift only flagged live expectancy 0.15R below backtest | also flags a live edge below half the backtest | `test_drift_flags_live_worse_than_backtest` |
| 70 | UI | progress-tab steps overflowed a phone by 57 px on long check texts; header chips stayed "—" outside the desk tab | `min-width: 0` + wrapping; header chips refreshed on every tab | headless Chromium 390 px: no horizontal scroll on all four tabs, no console errors |
| 71 | UI | derivatives / on-chain panels from other desks would show data that is not ours (Kraken spot has none of it) | deliberately absent, explained on the Markt tab | — |
| 72 | Analyst | **expected R priced every target with the hit chance of a 1R target**, so a trade costing 2.25R with a 42R target scored +9.8R and passed the gate | a target t R away is hit with chance 2p/(1+t), so gross is always 2p − 1; `exp_r = 2p − 1 − cost` | `test_a_far_target_does_not_make_a_trade_look_better` |
| 73 | Optimizer | calibration measured net R of trades the gate had already picked | runs without the expected-R gate and calibrates on gross R | `test_calibration_measures_the_gross_edge` |
| 74 | Backtest | a weekly/drawdown stop ended the run (nobody presses resume): losing setups looked like "too few trades" | re-armed at the next UTC week, counted in `manual_rearms` | `test_backtest_resumes_after_a_manual_stop` |
| 75 | Risk | cash claimed by resting entries was not counted; the second fill bounced (`acked -> rejected`) and the desk killed itself | size is capped by `Executioner.free_cash()` | `test_two_entries_never_need_more_cash_than_there_is` |
| 76 | Backtest | never checked against pure chance | driftless random walk, no fees: 4 seeds, 668 trades, t between −1.1 and +0.6 (no lookahead profit) | `test_a_random_walk_earns_nothing` |
| 77 | UI | delta chart had two y-scales in one plot; VWAP ran through midnight; tooltips vanished every 2 s; decimal points and commas mixed | two panels; VWAP restarts at 00:00 UTC; DOM patching instead of redraw; one Dutch number format | headless Chromium, 4 tabs × 2 widths: no errors, no overflow, tooltip survives a refresh |
| 78 | Graduation | the luck bar used a hand-kept count of ideas; tuning a value and re-running until it passed was free | every config / setup tried is logged once in `data/ideas.jsonl` and raises the t-score bar | `test_every_new_idea_is_logged_once_and_raises_the_bar` |
| 79 | Graduation | 14 days of paper was enough for real money | 30 days | config |
| 80 | Checklist | nothing asked who is on the losing side; the unseen-data date was older than the AI that last changed the rules | payer named per setup; cutoff moved to October 2026 | `test_build_progress_and_standalone_dashboard` |
| 81 | Dashboard | "Op koers" in green while nothing was released for real money; a phase with open warnings showed a green tick next to 0/3 | the title names the release state, also when the report belongs to another config; such a phase shows "!" and "3 nog nakijken" with the command to run | `test_build_progress_and_standalone_dashboard` |
| 82 | Dashboard | Live desk was about six phone screens long | one line per coin, tap for details; a lost data feed stays visible when folded | browser check at 390 and 360 px |

Every formula is checked against the guide's worked numbers: EV +7.50, break-even 42 %, win-rate band
31–59 % at 50 trades, 1 057 trades to clear break-even, 50.4 % still down after 10 trades, Kelly 5.2 %
(1.7 % at a 2-point lower win rate), 43 % / 85 % chance of a 10 / 8 loss streak in 500, effective bets
2.27 / 1.47 / 1.09, best luck t 1.5 / 2.5 / 3.2 / 3.9 for 10 … 10 000 ideas.

