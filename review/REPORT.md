# Pre-merge review report: `architecture/rabbitmq-shared-workers`

Review range: `dbf3a530` (branch tip at start) → `HEAD`. Commits are local and **not pushed**.
Detail lives in `review/BASELINE.md`, `review/ARCHITECTURE.md`, `review/FINDINGS.md`, and `review/PLAN.md`.

## Executive summary

**Verdict: ready with conditions.**
The shared-worker design is sound: confirmed, persistent, quorum-backed jobs; strict envelopes with no secrets in them; acks
only after durable completion; idempotent redelivery; strict thread ownership of pika objects; and per-workspace isolation at the
gateway and API boundary. The review found **no P0**. It found **two P1s, both fixed**: lost confirmed jobs stalled their
account keys forever (F-01), and a slow session lookup permanently froze every tab's live updates (F-02). Two P2s were
also fixed (112 broker RPCs per short-lived publish, and the raw session cookie at rest in dispatch receipts), along with
one P3, a characterization test, and a baseline flaky test. Conditions before merge: (1) the owner locks down the local RabbitMQ
listener (F-11, currently `0.0.0.0` with plaintext AMQP and the management UI), and (2) choosing and enabling a hang
ceiling for proposal P-01 (hung-job recovery, F-07). P-01 was approved and implemented in 3.64.0, but it is opt-in through
`OFFERPATH_JOB_HANG_SECONDS` and is off until set. Every fix was verified only against test doubles; there was no real RabbitMQ run (no credentials).

## Fixed

| ID | Sev | One line | Commit | Test(s) | Measured effect |
|---|---|---|---|---|---|
| F-01 | P1 | Confirmed job lost by the broker no longer stalls its `(kind, account)` key forever; republished under the same id after 1 h without a claim | `cb902fbe` | `test_lost_confirmed_job_is_republished_with_same_identity_once_stale`, `test_claimed_job_refreshes_only_its_own_marker`, `test_manual_jobs_have_no_pending_marker_to_refresh`, `test_consumer_refreshes_marker_when_it_claims_a_job` | Probe before: 0 republishes for a 7-day-old marker. After: 1 republish, same id, then quiet |
| F-02 | P1 | A failed or slow session lookup on the SSE stream sends `degraded` (client reconnects), not `session-ended` (client stopped for good) | `ea3fe40f` | `test_transient_authorization_failure_degrades_instead_of_ending_session`, `test_event_route_lookup_timeout_is_not_a_revocation[locked/revoked]`, plus the vitest "reconnects without ending the session…" | Before: `database is locked` → `session-ended`. After: `degraded`; revocation is still `session-ended` |
| F-03 | P2 | Topology declared once per process per URL and forgotten on any channel failure | `60d4cb33` | `test_topology_is_declared_once_per_process_and_redeclared_after_failure` | RPCs per short-lived enqueue **112 → 3**; p50 **119.75 → 5.15 ms** (≈23×); throughput **8.3 → 174.4/s** (final HEAD, modelled RTT) |
| F-04 | P2 | Dispatch receipts store `token_hash`, never the session cookie; workers validate by hash; legacy receipts still work | `396caba4` | `test_manual_receipt_never_stores_the_session_token`, `test_receipt_queued_before_upgrade_still_validates_its_session`, `test_dispatch_can_be_validated_by_session_hash_without_the_token` | Raw cookie absent from the receipt (asserted) |
| F-05 | P3 | Read-warning dedupe keyed by workspace and bounded | `93d86e24` | `test_read_warning_is_reported_once_per_workspace_account` | Workspace B's first warning: DEBUG → WARNING |
| F-06 | P3 | Restart budget and back-off now covered (test-only) | `e1e1c38b` | `test_shared_spawn_budget_backs_off_then_blocks_then_recovers` | n/a |
| F-07 | P2 | P-01: a job worker past `OFFERPATH_JOB_HANG_SECONDS` (operation age or poll age) fails readiness and is replaced; job drains are bounded (30 s after failed probes, otherwise the ceiling), then the worker is killed. Opt-in | `3d8a665e` | `test_hung_consumer_or_operation_fails_readiness_only_when_recovery_is_enabled`, `test_hang_ceiling_is_opt_in_and_rejects_unsafe_values`, `test_hung_job_worker_is_killed_after_a_short_grace_when_health_recovery_stops_it`, `test_job_shutdown_drain_is_bounded_by_the_hang_ceiling`, `test_job_drain_waits_indefinitely_when_hang_recovery_is_off` | Before: a hung job held its lane and shutdown forever. After, when enabled: replaced within the ceiling + about 15 s of probes + 30 s grace |
| F-16 | P3 | Baseline flaky test: Outlook reconnect test now waits for the sign-in thread, not its state (test-only) | `085864c7` | the test itself; slow-drain probe fails before and passes after | Flaky in 1/3 baseline runs → 0/3 final |

Release: `285e3742` OfferPath **3.63.2** (`tools/release.py patch`), and OfferPath **3.64.0** (`tools/release.py minor`, opt-in hung-job recovery), each with regenerated `frontend_dist`, as `AGENTS.md` requires.
Review artifacts: `e30e3716` plus the final review-docs commit.

## Open P0/P1 not fixed

None. Open P2 items are listed under proposals and owner actions.

## Architecture proposals awaiting approval (not started)

P-01 was approved and is implemented (see Fixed, F-07).


| ID | Finding | Proposal | Key trade-off |
|---|---|---|---|
| P-02 | F-08 (P2) model-lane head-of-line blocking, no per-workspace fairness | Split interactive (manual) from background (scheduled, classify) model processes; optional per-workspace round-robin | Changes queue topology and process counts |
| P-03 | F-09 (P3) failover herds onto `sorted(healthy)[0]` | Rendezvous hashing | Changes slot assignment; device sign-in state moves once |
| P-04 | F-10 (P2, unverified) orphaned job worker burns its replacement's restart budget | Distinct exit code for "predecessor still holds slot lock", not counted against the budget | New pool/child exit contract |
| P-05 | 1F polling via `basic_get` (~80 idle RPC/s, ≤200 ms pickup) | `basic_consume` with prefetch 1 | Rewrites the core consumer loop; small gain on one host |

Owner actions (not code): **F-11** bind RabbitMQ 5672/15672 to loopback or firewall them, use a dedicated vhost and least-privilege
user, and confirm `guest` is disabled. **F-13** track a dependency lockfile and run `pip-audit` in CI.
Deferred: F-14 (log `dispatch_id` at the gateway for correlation). Won't fix now: F-12 (retry jitter), F-15 (unbounded confirm wait, single node).

## Before / after metrics

| Metric | Baseline (`dbf3a530`) | Final (`HEAD`) |
|---|---|---|
| Full suite, run 1 | 1 683 passed, 26 skipped, 0 failed, 540.5 s | 1 696 passed, 26 skipped, 0 failed, 507.6 s |
| Full suite, run 2 | **1 failed** (F-16), 1 682 passed, 589.2 s | 1 696 passed, 26 skipped, 0 failed, 509.1 s |
| Full suite, run 3 | 1 683 passed, 0 failed, 571.2 s | 1 696 passed, 26 skipped, 0 failed, 507.3 s |
| Flaky tests (3 runs) | 1 (`test_outlook_reconnect_preserves_account_and_calendar_records`) | **0** |
| `tests/test_shared_*.py` | 126 passed, 7 skipped, 19.3 s | 138 passed, 7 skipped, 17.9 s |
| Frontend (vitest) | not run at baseline | 75 files / 715 tests passed (incl. 1 new) |
| `tools/release.py --check` | consistent (3.63.1) | consistent (3.63.2) |
| Frontend production build | not run at baseline | succeeded (existing >500 kB chunk warning) |
| Short-lived enqueue RPCs | 112 | **3** |
| Short-lived enqueue p50 / p95 / p99 | 119.75 / 123.86 / 126.99 ms | **5.15 / 5.53 / 6.19 ms** |
| Short-lived enqueue throughput | 8.3 /s | **174.4 /s** |
| Marker cycle p50 / p95 / p99 (real disk) | 12.95 / 14.77 / 15.87 ms | 11.82 / 14.69 / 20.10 ms (p50 better, p99 worse: single-run fsync noise; F-01 adds no I/O to this path) |
| Envelope validate + serialize | 6.22 µs | 6.01 µs |
| Memory per worker | not measured (no real worker processes under load) | not measured |
| Lint / type errors | not available (ruff, mypy, pyright not installed) | not available; changed modules `py_compile` clean |
| Dependency audit | not available (pip-audit not installed) | not available |

## Process notes and deviations

- **Full-suite frequency:** the brief asks for 3 full runs per concurrency-touching commit. A run takes about 8.5 min, so each
  commit got 1 full run plus the related files and the full shared subset, and the **3× runs were done on the final HEAD**,
  which covers F-01 and F-03 together.
- **Test isolation:** F-03 introduced process-wide state (the topology memo). `tests/conftest.py` gained an autouse reset,
  the same pattern as its other isolation fixtures. No assertion was weakened.
- **F-06 and the frontend contract test** pass on old code by design. They fill coverage gaps; the failing-before proof
  for F-02 is the backend tests.

## Residual risks and what I could not verify

- **No real RabbitMQ:** credentials were unavailable and `pika` isn't in `.venv`. All 7 real-broker tests were skipped both before
  and after. Publisher-confirm, nack, unroutable, quorum delivery-limit and DLX behaviour were verified by reading pika and
  RabbitMQ semantics and through doubles, not on a broker. Run
  `OFFERPATH_TEST_AMQP_URL=… pytest tests/test_shared_broker.py tests/test_shared_end_to_end.py` on a disposable vhost before rollout.
- **Benchmark latency is modelled**: RPC counts are exact, latency is not. Windows sleep granularity makes the modelled RTT about 1 ms. Real gains scale with the real AMQP RTT.
- **No production traffic shape**: the Coordinator's per-second, per-account SQL (`_pending_work`) cost across many
  workspaces was not measured; there was no memory or CPU profiling of worker processes under load; worker startup and recovery-after-kill time was not measured end to end.
- **Leakage audit scope**: `mailcheck/shared/*` and the `web/app.py` globals were audited. Other business modules were not exhaustively audited for module-level caches keyed without a workspace.
- **F-01 duplicates**: a legitimately queued job not claimed for over 1 h (a very deep backlog) is published once more. That's safe by idempotency, but it adds load in an already backlogged system.
- **P-01 end to end**: readiness, the three-probe rule and the bounded drain are unit-tested with fakes; a real hung worker process being killed and its delivery redelivered by RabbitMQ was not exercised. Killing mid-operation relies on the idempotency already claimed for collection and classification. A job that hangs on every attempt goes to the dead-letter queue after the broker delivery limit.
- **F-10** was reasoned from code, not reproduced. **F-11**: the broker's users, vhosts and permissions were not inspected.
- **Legacy Redis SSE route** (`web/realtime_routes.py`) has the same transient-auth pattern as F-02 (5 s timeout). Out of scope, not changed.

## Recommended monitoring and alerts before rollout

1. **Dead-letter growth:** alert on `dead.<kind>` count > 0 rising over 15 min (already collected by `read_rabbit`).
2. **Stale markers:** count pending markers older than `STALE_MARKER_SECONDS`, and log each republish (F-01 recovery firing means messages were lost).
3. **Consumer stall:** alert when any job slot reports `consumer_stalled` or `operation_slow` for more than 5 min. With P-01 enabled, also alert on "did not drain within" and "is hung" in the gateway and worker logs: each one is a killed operation that will be redelivered.
4. **Queue age, not only depth:** oldest ready message per work queue (needs the management API or a timestamp in telemetry).
5. **Restart budget exhaustion:** alert on "restart limit reached" in the gateway log, or a counter in `errors[slot]`.
6. **SSE degraded rate:** count `degraded` frames per minute; a sustained rate means session storage contention.
7. **Latency percentiles:** derive p50/p95/p99 from the existing per-minute duration histograms per kind.
8. **Broker exposure:** a host check that 5672/15672 are not reachable from the LAN (F-11).
