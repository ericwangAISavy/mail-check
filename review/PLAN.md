# Plan

Order: P1 first, then P2/P3, each ranked by (blast radius × likelihood) ÷ fix cost.
Each fix is one commit with a test that fails before the fix and passes after it.

## Fix now (local, low-risk, testable)

| # | Finding | Sev | Why this order | Change | Test |
|---|---|---|---|---|---|
| 1 | F-01 lost job stalls its key forever | P1 | Silent, permanent and installation-wide after any broker reset or purge. Small fix that reuses the existing republish path | `broker.py`: `STALE_MARKER_SECONDS`, stale check in `enqueue_unique`, `touch_pending()`; `runtime.py`: consumer refreshes the marker on claim | broker: stale republish with the same id; touch only matches its own id; consumer: claim refreshes the marker |
| 2 | F-02 transient auth lookup permanently ends live updates | P1 | Every open tab, under ordinary contention. Few lines; the client already handles `degraded` | `events.py`: `authorized()` returns True/False/None; `event_frames` sends `degraded` when the result is unknown | frame-level and route-level tests |
| 3 | F-03 112 RPCs per short-lived enqueue | P2 | Webhook latency and manual-check latency. Small and contained | `broker.py`: per-process, per-URL "topology declared" memo, forgotten on any channel failure | RPC count and re-declare-after-failure test, plus benchmark |
| 4 | F-04 raw session token in dispatch receipts | P2 | Credential at rest. Contained, with backward compatibility for queued receipts | `dispatch.py` writes `token_hash`; `ControlStore.validate_dispatch_hash`; `runtime.py` validates by hash (still accepts legacy `token`) | receipt has no token; legacy receipt still runs; existing manual tests |
| 5 | F-05 read-warning dedupe leaks across workspaces | P3 | Cheap | key by workspace; bounded set | two workspaces, same account id |
| 6 | F-06 restart budget untested | P3 | Test-only | none | budget, backoff, window reset |
| 7 | F-16 flaky Outlook reconnect test (baseline) | P3 | Breaks "3 green runs" verification for every other fix | test waits for the sign-in thread | slow-drain probe fails before, passes after |

After all fixes: one release bump (patch) per `AGENTS.md`: fixes and behaviour corrections in a
single completed change. Then `tools/release.py --check`, the full suite 3× (fixes 1–3 touch
concurrency), the frontend tests, and the production build with regenerated `frontend_dist`.

## Proposals: need approval, not started

### P-01 Recover hung job workers (F-07): approved, implemented opt-in in `3d8a665e` (3.64.0)
- Change: let `/_internal/ready` return 503 when `WorkerProgress` reports `consumer_stalled`, or
  `operation_slow` beyond a hard ceiling (e.g. 2× `slow_seconds`). Give `SharedPool.stop` a drain
  timeout that falls back to kill.
- Trade-offs: killing mid-operation relies on idempotency (true for collection and classification by design).
  A manual check killed mid-run is retried and its UI shows "retrying". The ceiling has to exceed
  the longest legitimate scheduled check, or healthy-but-slow work gets killed.
- Migration: ship it behind an env flag with the ceiling logged, observe `operation_age_seconds` in
  monitoring for a week, then enable by default.

### P-02 Model-lane isolation and per-workspace fairness (F-08)
- Change: split the model lane into `interactive` (manual-check, manual-reclassify) and `background`
  (scheduled-check, calendar-analysis, live-inbox, classify) processes. Optionally claim
  round-robin across workspaces by adding per-workspace routing keys.
- Trade-offs: more processes and memory (models are remote, so this is cheap). This changes queue topology and
  worker counts. Fairness needs either per-workspace queues (dynamic topology) or a
  consumer-side scheduler.
- Migration: add the new process type that consumes the same queues first. Narrow the kinds per process
  afterwards. No envelope change.

### P-03 Rendezvous hashing for API slots (F-09)
- Change: rank slots by `sha256(wid + slot)`. On failover, use the workspace's next-ranked healthy slot
  instead of `sorted(healthy)[0]`.
- Trade-offs: changes slot assignment, so sticky in-process state (device sign-in) moves
  once on deploy. Restart during a quiet window.

### P-04 Predecessor-draining exit does not burn the restart budget (F-10)
- Change: the job worker exits with a distinct code when it can't get `processes/<slot>.lock`, and
  `SharedPool._spawn` waits on that code without counting it as a failure.
- Trade-offs: a new process-exit contract between pool and child. Needs a test with a held lock.

### P-05 `basic_consume` instead of `basic_get` polling (1F)
- Change: one consumer channel per lane with `prefetch_count=1` and a single in-flight job.
- Trade-offs: removes about 80 idle RPC/s and up to ~200 ms pickup latency, but rewrites the core consumer loop,
  which the suite tests heavily through `claim()` doubles. That's a high-risk rewrite for a small gain on one host.

### Owner actions (not code)
- F-11: bind RabbitMQ to loopback or firewall it; dedicated vhost and user; confirm `guest` is disabled.
- F-13: track a lockfile; run `pip-audit` in CI.
