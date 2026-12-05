# Baseline: `architecture/rabbitmq-shared-workers` @ `dbf3a530`

Recorded 2026-12-04 on the review machine (Windows 11 Pro 26300, Python 3.12.16 in `.venv`,
git 2.56). Nothing in the repository was changed before these numbers were taken.

## Branch state vs `origin/main`

| | |
|---|---|
| merge-base | `1a77dc59` |
| ahead / behind | 7 ahead / 1 behind (the 1 is merge commit `f6d331a9`, PR #15, which merged an earlier tip of this branch) |
| merges cleanly | yes (`git merge-tree --write-tree origin/main HEAD` exits 0) |
| `git diff origin/main...HEAD --shortstat` | 2317 files, +39 699 / −3 934. Mostly regenerated `mailcheck/web/frontend_dist/assets/*` |
| backend Python (`mailcheck/`, excluding frontend_dist) | 30 files, +2 191 / −115. Largest: `pipeline_engine.py` (+1 102, new), `pipeline_engine_routes.py` (+162), `web/app.py` (+118), `bidder_visits.py` (+217), `shared/runtime.py` (+36/−) |
| tests | 26 test files changed; `test_pipeline_engine.py` +457 (new) |

Note: the shared-worker architecture itself (`mailcheck/shared/*`) was already on `main` (PR #15).
This review covers the whole shared-worker subsystem as it stands on the branch tip, not only
the 7-commit delta.

## Tooling available

| Tool | Status |
|---|---|
| pytest 9.2 | present (`.venv`) |
| ruff / mypy / pyright | **not installed**, not run (not installed without approval) |
| pip-audit | **not installed**, not run |
| pika | **not installed** in `.venv`. All shared tests use in-process doubles |
| Local RabbitMQ | running (listening on `0.0.0.0:5672` and `0.0.0.0:15672`), but no credentials available to the reviewer; `OFFERPATH_TEST_AMQP_URL` unset, so real-broker tests skip |
| `tools/release.py --check` | passes: "Release versions and update history are consistent." (latest 3.63.1) |
| Existing benchmark/load script | none for the shared path. Added `review/bench_shared.py` (see below) |

## Test suite (full `pytest`, 1 709 collected)

| Run | Result | Wall |
|---|---|---|
| 1 | 1 683 passed, 26 skipped, 0 failed, 102 subtests passed | 540.5 s |
| 2 | **1 failed**, 1 682 passed, 26 skipped | 589.2 s |
| 3 | 1 683 passed, 26 skipped, 0 failed | 571.2 s |
| `tests/test_shared_*.py` only (23 files) | 126 passed, 7 skipped, 0 failed | 19.3 s |

**Flaky test (1 of 3 runs):** `tests/test_interviews.py::InterviewApiTests::test_outlook_reconnect_preserves_account_and_calendar_records`.
The test body passed. `TemporaryDirectory` cleanup then failed with `PermissionError: [WinError 32] … mail.db`.
Root cause: the device-flow thread publishes `state="connected"` and **then** runs
`_drain_read_updates`, which holds `mail.db` open (`web/app.py:L2376-L2386`, documented at
`L2291-L2296`). The test only waits for `connected`, so teardown can race with the drain. Reproduced
deterministically by slowing the drain by 0.5 s: same `WinError 32` every run. This is a test
synchronization defect, not shared-worker code. Fixed in the test by waiting for the sign-in
thread to finish (see FINDINGS F-16).

**Skipped (26), all environment-gated:** 16 need `OFFERPATH_TEST_REDIS_URL`, 7 need `OFFERPATH_TEST_AMQP_URL`
(real-broker redelivery, retry delay and end-to-end tests), 1 Redis monitoring, 1 `redis` not installed, 1 POSIX-only.

Slowest tests (run 1, `--durations=25`, top 10):

| s | test |
|---|---|
| 20.55 | test_gateway_address.py::test_specific_bind_keeps_the_original_worker_alive_past_heartbeat_deadline |
| 8.07 | test_local_monitor.py::test_monitor_process_survives_origin_disappearing |
| 6.37 | test_workspace_processes.py::test_real_workers_have_separate_business_data_and_preserve_original_backup |
| 3.20 | test_smoke.py::test_review_fixes |
| 3.18 | test_bidder_viewer.py::test_successful_bidder_signins_do_not_exhaust_the_failure_budget |
| 3.11 | test_login_attempt_budget.py::test_managed_success_does_not_reset_failed_attempt_budget[admin] |
| 3.09 | test_login_attempt_budget.py::test_managed_success_does_not_reset_failed_attempt_budget[bidder] |
| 3.08 | test_bidder_auth.py::BidderAuthTests::test_own_password_rotation_does_not_depend_on_login_throttle |
| 2.79 | test_bidder_viewer.py::test_bruteforce_is_throttled_and_admin_reset_revokes_viewers |
| 2.68 | test_bidder_viewer.py::test_same_bidder_id_in_different_workspaces_and_revocation |

Warnings: 1 (`StarletteDeprecationWarning`: httpx with starlette.testclient).

## Benchmark baseline (`review/bench_shared.py`)

Run on an idle machine after the test runs: `.venv/Scripts/python.exe -I review/bench_shared.py --rtt-ms 0.5 --jobs 200 --workspaces 4`.

| Metric | Value |
|---|---|
| Channel RPCs per short-lived enqueue (first / steady state) | **112 / 112** |
| Short-lived enqueue latency, modelled RTT, p50 / p95 / p99 | 119.75 / 123.86 / 126.99 ms |
| Short-lived enqueue throughput (sequential) | 8.3 /s |
| Same at 0 RTT (pure CPU): p50 / p95 / p99 | 0.07 / 0.10 / 0.13 ms |
| Marker cycle (`enqueue_unique` + `complete_unique`, real disk, 4 workspaces × 50), p50 / p95 / p99 | 12.95 / 14.77 / 15.87 ms |
| Marker cycle throughput | 66.0 /s |
| Envelope validate + serialize | 6.22 µs |

Modelling caveat: `--rtt-ms 0.5` is the requested per-RPC delay, but Windows `time.sleep` resolves
sub-millisecond sleeps to about 1 ms. So the effective modelled round trip is about 1 ms per RPC, which
matches 112 RPCs ≈ 120 ms. The RPC **count** is exact. Latency scales with the real broker RTT, which
the reviewer could not measure at the AMQP level (no credentials). The marker cycle is real file
I/O with fsync, and it dominates the cost of the long-lived publish path.

Local loopback TCP connect to RabbitMQ port 5672 (200 samples, measured while the suite ran):
p50 0.336 ms. Used as the basis for the modelled 0.5 ms per-RPC round trip.
