# Findings ledger: `architecture/rabbitmq-shared-workers`

Severity: P0 data loss / wrong result / security hole / crash loop · P1 likely incident under load
or failure · P2 degradation / latent risk · P3 cleanup.
Line references are to the branch tip `dbf3a530` unless a fix commit is named.
The scratch probes cited as evidence were run against unmodified code. Each confirmed finding that
is fixed gets a committed regression test that fails before the fix.

---

## Findings

### F-01 Lost confirmed job stalls its (kind, account) key forever
- Dimension: reliability
- Severity: **P1**
- Location: `mailcheck/shared/broker.py:L183-L220` (`enqueue_unique`), `L205`/`L239` (marker `timestamp` is written but never read)
- Evidence: `enqueue_unique` returns the existing id without publishing whenever the marker says
  `confirmed: true`. Only three things remove a marker: `complete_unique`, `abandon_unique` (terminal
  consumer outcomes) and the Coordinator's dead-notice drain. Nothing handles a confirmed message that
  no longer exists in RabbitMQ. A probe (scratch `test_probe_lost_message_stalls_key_forever`) aged a
  confirmed marker by 7 days with no message in the broker. It returned the same id and published
  **0** further messages. The Coordinator's `admit()` (`runtime.py:L534-L540`) treats that as success,
  so the failure is silent.
- Failure scenario: the RabbitMQ vhost is reset or reinstalled, an operator purges a work or retry
  queue from the management UI, or the documented rollback leaves hints in a vhost that is later
  recreated (`docs/SHARED_WORKERS.md:L143-L149`). Every account with a pending marker then stops
  collecting mail, calendar and classifications. For the workspace marker `scheduled-check-0`,
  scheduled checks stop for good. Nothing alerts; the only way out is to delete `shared-runtime/<wid>/pending/` by hand.
- Fix (local; no envelope, topology or API change): give the existing `timestamp` the meaning "last seen
  alive". The consumer refreshes the marker when it claims the job (`touch_pending`, best effort,
  bounded lock wait). `enqueue_unique` re-publishes a confirmed marker under the **same id** once it
  is older than `STALE_MARKER_SECONDS` (3600 s), reusing the existing unconfirmed-marker republish path. A duplicate
  of a job that was only slow, not lost, is safe: operations are idempotent, and `complete_unique`
  ignores ids that don't match the marker (existing behaviour).
- Verification: `test_lost_confirmed_job_is_republished_with_same_identity_once_stale`,
  `test_claimed_job_refreshes_only_its_own_marker` (broker), `test_consumer_refreshes_marker_when_it_claims_a_job` (consumer), `test_manual_jobs_have_no_pending_marker_to_refresh`;
  the existing `test_reconciliation_does_not_rewrite_an_unchanged_marker` must stay green.
- Status: fixed (`cb902fbe`)

### F-02 One slow session lookup permanently disconnects a tab's live updates
- Dimension: reliability
- Severity: **P1**
- Location: `mailcheck/shared/events.py:L220-L227` (`authorized`), `L121-L139` (`event_frames`);
  client `frontend/src/lib/realtime.ts:L60`, `L72-L80`
- Evidence: every SSE stream re-authorizes **every second** with a 1 s `asyncio.timeout` around a
  thread-pool SQLite lookup. Any exception or timeout returns `False`, which `event_frames` turns
  into `event: session-ended`. The client then calls `stop()` (sets `stopped=true`, never reconnects)
  and only invalidates the `auth` query. When the session is in fact still valid, the session fields in the
  `useEffect` dependency list don't change, so the stream is **never reopened**. Probe
  `test_probe_sse_transient_auth_timeout_ends_session` showed `event: session-ended` after one
  `TimeoutError`. The HTTP middleware treats the same condition as transient: 503 with
  `Retry-After` (`gateway.py:L317-L320`). So the two paths disagree about what a slow lookup means.
- Failure scenario: control-DB writer contention (backups, admin edits, login bursts) or a saturated
  default thread pool delays one lookup past 1 s. Every open tab stops receiving change hints until
  it is reloaded by hand. The UI keeps showing stale triage and interview state with no error.
- Fix (local): split the result into three outcomes. Revoked or mismatched identity → `session-ended`, as now.
  Lookup failure or timeout → `event: degraded` and end the stream. The client already handles
  `degraded` by reconnecting with backoff (`realtime.ts:L59`), and reconnection goes through the
  normal middleware auth path.
- Verification: `test_transient_authorization_failure_degrades_instead_of_ending_session` (frames)
  and `test_event_route_lookup_timeout_is_not_a_revocation[locked|revoked]` (route-level, real `install`).
  Client contract pinned by `realtime.test.ts`: "reconnects without ending the session when the server cannot verify it".
- Status: fixed (`ea3fe40f`)
- Related: the legacy Redis route `web/realtime_routes.py:L19-L33`, `L161-L168` has the same pattern
  with a 5 s timeout. It is out of this branch's scope; noted for follow-up.

### F-03 Every short-lived broker connection re-declares the full topology (112 RPCs per enqueue)
- Dimension: performance
- Severity: P2
- Location: `mailcheck/shared/broker.py:L85-L112`, `L121-L144`. Short-lived call sites:
  `events.py:L187-L195` (one per webhook job), `dispatch.py:L31` (per manual check),
  `runtime.py:L123-L129` (`AccountBroker.enqueue`, inside mail and classify jobs)
- Evidence: probe `test_probe_rpcs_per_short_lived_enqueue` counted **112** synchronous channel
  RPCs per short-lived `enqueue` (≈109 for topology, plus confirm, qos and publish). Each is a
  blocking round trip on a `BlockingConnection`. See the benchmark numbers in `BASELINE.md` and the after-fix row.
- Failure scenario: a Microsoft notification batch for N accounts costs about N × 112 sequential
  broker RPCs inside the webhook handler, which Graph expects to answer within seconds. Each manual check
  pays the same before the user gets a response.
- Fix (local; same topology, declared less often): declare once per process per URL and remember it
  in memory. If a publish or claim fails, forget it, so the next connection declares again. That
  repairs a deleted queue or exchange the same way as before.
- Verification: `test_topology_is_declared_once_per_process_and_redeclared_after_failure`, plus
  before and after benchmark numbers.
- Status: fixed (`60d4cb33`). Benchmark: RPCs per short-lived enqueue 112 → 3; p50/p95/p99 119.75/123.86/126.99 → 5.18/5.67/6.63 ms; throughput 8.3 → 173.3/s

### F-04 Manual dispatch receipts store the raw session bearer token on disk
- Dimension: security
- Severity: P2
- Location: `mailcheck/shared/dispatch.py:L37-L38` (`token=token`), read at `runtime.py:L266`, `L345`
- Evidence: the control store keeps only `sha256(token)` (`control_store.py:L21`, `L90`, `L117`). The
  dispatch receipt `shared-runtime/dispatch/<uuid>.json` holds the **raw** `offerpath_session` cookie
  value for up to 2 h (`expires=time.time()+7200`), until the job succeeds or is finished. The
  `mode=0o700` passed to `mkdir` has no effect on Windows, the deployment platform.
- Failure scenario: a support bundle, file-level backup, antivirus quarantine copy, or another
  local account with read access to the control directory gets a working admin session cookie. The
  hashed-at-rest design of `control.db` exists to prevent exactly this.
- Fix (local): store `token_hash` and validate by hash (`ControlStore.validate_dispatch_hash`). Keep
  reading legacy receipts that hold `token`, so jobs queued before an upgrade still run.
- Verification: `test_manual_receipt_never_stores_the_session_token`, `test_receipt_queued_before_upgrade_still_validates_its_session`
  (`test_shared_manual_lifecycle.py`), `test_dispatch_can_be_validated_by_session_hash_without_the_token` (`test_control_store.py`).
  The existing manual lifecycle and gateway tests stay green.
- Status: fixed (`396caba4`)

### F-05 Read-warning de-duplication is shared across workspaces and unbounded
- Dimension: stability / operability (cross-workspace leakage)
- Severity: P3
- Location: `mailcheck/shared/runtime.py:L31`, `L203-L209`
- Evidence: `_SEEN_READ_WARNINGS` is a process-global `set` keyed by `(account_id, warning)`. Account
  ids are per-workspace SQLite ids (every workspace has an account `1`), and shared job processes
  serve all workspaces. Compare `_reconnect_notes`, which is keyed by `(workspace_id, account_id, kind)` (`L65-L70`).
  Nothing removes entries.
- Failure scenario: workspace B's first "reconnect needed" warning for account 1 is logged at DEBUG
  because workspace A already logged the same text for its account 1. The owner never sees B's
  warning in the worker log. Distinct warning strings also grow the set without bound over the
  process lifetime.
- Fix (local): key by `(workspace_id, account_id, warning)` and bound the set.
- Verification: `test_read_warning_is_reported_once_per_workspace_account`.
- Status: fixed (`93d86e24`)

### F-06 Restart budget and backoff for shared processes are untested
- Dimension: test-gap
- Severity: P3
- Location: `mailcheck/shared/pool.py:L63-L67`, `L116`
- Evidence: `grep -l "restart limit\|restart is waiting" tests/*.py` finds nothing. The 3 spawns per 300 s
  budget and the 10·2^(n-1) s backoff have no test.
- Fix: add tests for the budget and the window reset. Test-only; no runtime change.
- Verification: `test_shared_spawn_budget_backs_off_then_blocks_then_recovers`.
- Status: fixed (`e1e1c38b`, test-only)

### F-07 A hung job is never recovered; job-worker health never fails on stall
- Dimension: reliability
- Severity: P2
- Location: `mailcheck/shared/runtime.py:L756-L763` (`/_internal/ready` returns 200 whenever the threads are alive),
  `health_evidence.py:L84-L90` (`consumer_stalled` and `operation_slow` only change the JSON body),
  `pool.py:L190-L191` (only the status code counts), `pool.py:L153` (`process.wait()` without timeout while draining)
- Evidence: from reading the code. `WorkerProgress` marks a stall as `degraded` after 30 s without polling
  and a slow operation after 900 s. The pool restarts on 3 failed probes, but a degraded body is still
  HTTP 200, so it never counts as a failure. `OperationLock` has no lease (`state.py:L15`), so a hung
  provider or model call holds its account lease and `job.lock` indefinitely.
- Failure scenario: a provider socket hangs without a timeout, or a model call never returns. That job
  worker's lane capacity is gone until a human restarts it. With both model workers hung,
  classification and manual checks stop for every workspace. Monitoring does show "degraded",
  but nothing self-heals. Shutdown (`SharedPool.stop`) then waits forever for the drain.
- Fix: **proposal P-01**, approved and implemented. `WorkerProgress.hung(ceiling)` reports `operation_hung`
  or `consumer_hung`; `job_readiness` returns 503 for it, so the pool's three-probe rule replaces the
  worker; `SharedPool` bounds job drains (30 s after failed probes, otherwise the ceiling) and then kills.
  It is opt-in through `OFFERPATH_JOB_HANG_SECONDS`, per the plan's migration step; unset keeps the old behaviour.
- Verification: `test_hung_consumer_or_operation_fails_readiness_only_when_recovery_is_enabled`,
  `test_hang_ceiling_is_opt_in_and_rejects_unsafe_values`,
  `test_hung_job_worker_is_killed_after_a_short_grace_when_health_recovery_stops_it`,
  `test_job_shutdown_drain_is_bounded_by_the_hang_ceiling`, `test_job_drain_waits_indefinitely_when_hang_recovery_is_off`.
- Status: fixed, opt-in (see the P-01 commit)

### F-08 Model lane mixes long workspace checks with short classifications; no per-workspace fairness
- Dimension: reliability / performance (noisy neighbour, head-of-line blocking)
- Severity: P2
- Location: `mailcheck/shared/runtime.py:L590` (model lane kinds), `L603-L692` (one job at a time,
  claimed by kind order), `broker.py:L19-L20` (the quota limits **pending** markers per workspace, not execution share)
- Evidence: from reading the code. `scheduled-check`, `manual-check`, `manual-reclassify`,
  `calendar-analysis`, `live-inbox` and `classify` share `model_size` (default 2) single-job
  workers. Queues are per kind and shared by every workspace, so FIFO order within a kind lets one
  workspace's burst of up to 16 classify hints run ahead of another workspace's. A full scheduled
  check (every account, LLM) occupies a worker for its whole duration.
- Failure scenario: two workspaces' scheduled checks start together, occupying both model workers.
  A third admin's manual "Check now" sits queued behind them. The UI says "Queued for a shared worker"
  for the full duration of both checks.
- Fix: **proposal P-02** (split the lanes, or per-workspace round-robin). This changes queue topology.
- Status: proposal

### F-09 API slot failover herds every displaced workspace onto the lowest healthy slot
- Dimension: performance / stability
- Severity: P3
- Location: `mailcheck/shared/pool.py:L35-L53`
- Evidence: measured (`scratchpad/slot_skew.py`, 200 trials of uuid4 workspace ids). Worst-case
  max/mean load with 5 workspaces is 2.00 on 2 slots and 6.40 on 8 slots; with 20 workspaces it is
  1.60 and 3.60. On failover, every workspace of a sick slot moves to `sorted(healthy)[0]`.
  In-process `WorkspaceValue` state, such as an in-flight device sign-in flow, is lost when a
  workspace moves.
- Failure scenario: with `OFFERPATH_API_WORKERS` > 2 (`gateway.py:L113`), one slot failure doubles the load on
  `shared-api-0` while the other slots stay idle.
- Fix: **proposal P-03** (rendezvous hashing, which falls back to the workspace's next-ranked healthy slot). This changes slot assignment.
- Status: proposal

### F-10 Orphaned job worker after a gateway crash can exhaust the replacement's restart budget
- Dimension: reliability
- Severity: P2
- Location: `mailcheck/shared/lifecycle.py:L44-L52` (an unreachable gateway keeps the child running),
  `runtime.py:L780-L782` (the slot `InstanceLock` is acquired after app construction), `pool.py:L63-L67`
- Evidence: from reading the code; not reproduced (it needs a hard gateway crash with a long in-flight job).
  After a hard gateway crash, a job worker keeps running by design. The new gateway spawns a
  replacement for the same slot. The replacement exits on `InstanceAlreadyRunningError` because the orphan
  holds `processes/<slot>.lock`, and that exit counts against the 3-spawn / 300 s budget (backoff
  10 s, then 20 s). The orphan only drains after it gets a 401 from the new gateway, and then
  waits for its in-flight job.
- Failure scenario: the orphan's in-flight job takes longer than about 30 s. The replacement slot hits
  "Shared job restart limit reached" and stays down for up to 5 minutes after the orphan exits.
- Fix: **proposal P-04**. Treat "predecessor still draining" as a distinct exit code that does
  not count against the budget.
- Status: proposal (unverified by execution)

### F-11 Local RabbitMQ listens on all interfaces, plaintext AMQP and management UI
- Dimension: security (deployment)
- Severity: P2
- Location: environment. `Get-NetTCPConnection` shows `0.0.0.0:5672` and `0.0.0.0:15672` (and `::`),
  owner PID 5304. `docs/SHARED_WORKERS.md:L14-L15` asks for "private networking; use `amqps://`".
- Evidence: listener table captured in Phase 0. The reviewer could not check users, vhost
  permissions, or whether `guest` is disabled (no credentials, and logging in was deliberately not tried).
- Failure scenario: any LAN host can reach the broker and management API. With a weak or default
  credential, it could publish automatic jobs for any workspace id (the envelope allows any valid
  `workspace_id`) or purge queues, which triggers F-01.
- Fix: deployment change (bind `listeners.tcp.default = 127.0.0.1:5672` and `management.tcp.ip = 127.0.0.1`,
  or a host firewall rule; a dedicated vhost/user with least privilege). Not a code change.
- Status: open (owner action)

### F-12 No jitter on retry tiers; fixed delays re-synchronize failures
- Dimension: reliability
- Severity: P3
- Location: `mailcheck/shared/broker.py:L30`, `L102-L106`, `L296-L307`
- Evidence: from reading the code. Retry tiers are fixed-TTL queues (5 s, 30 s, 120 s, 600 s), and deferrals all use tier 0.
  Jobs that fail together come back together. Bounded by the marker quota (≤ 32 per workspace).
- Fix: none now. Jitter would need per-message TTL (`expiration`), which is a topology and contract change. Recorded only.
- Status: wont-fix (bounded by quotas; revisit with P-02)

### F-13 Dependencies are range-pinned with no tracked lockfile; no vulnerability audit possible here
- Dimension: security / operability
- Severity: P3
- Location: `pyproject.toml` (`pika>=1.3,<2`, `fastapi>=0.111`, …); `uv.lock` exists but is **untracked** (`git status`)
- Evidence: `git ls-files uv.lock requirements*.txt` prints nothing. `pip-audit` is not installed.
- Fix: commit the lockfile, or generate a constraints file, and run `pip-audit` in CI. The owner decides; this is not a code change.
- Status: open (owner action)

### F-14 No request-to-job correlation id
- Dimension: operability
- Severity: P3
- Location: `gateway.py:L663` forwards `x-request-id` only to API workers. The manual path (`dispatch.py`) does not record it.
  Worker logs carry `job_id` (`runtime.py:L670-L672`).
- Evidence: from reading the code. A manual check's gateway log line and its worker log line share no identifier. The `dispatch_id` (= job id)
  is not returned to the client or logged at the gateway.
- Fix: log `dispatch_id` at the gateway when it enqueues. Small, but outside the defect fixes. Recorded for follow-up.
- Status: open (deferred)

### F-15 Publisher confirm wait is unbounded on a request thread
- Dimension: reliability
- Severity: P3
- Location: `broker.py:L146-L153` (`BlockingChannel.basic_publish` under `confirm_delivery`),
  called from the gateway thread pool (`dispatch.py`, `events.py`)
- Evidence: from reading the code; not reproduced. pika's blocking publish waits for the broker ack while still processing
  heartbeats, so no timeout fires. A quorum queue without quorum, or a broker alarm, blocks the
  caller. `blocked_connection_timeout=30` covers only `connection.blocked`, not a missing confirm.
- Failure scenario: on a single node this is unlikely (quorum of 1). In a multi-node cluster that loses quorum, manual-check and webhook requests hang and fill the gateway's default thread pool.
- Fix: none now; single-node deployment. Recorded.
- Status: wont-fix (single-node deployment; revisit if clustered)

### F-16 Flaky test: Outlook reconnect test races the sign-in thread's post-connect drain
- Dimension: test-gap (flaky test)
- Severity: P3
- Location: `tests/test_interviews.py` (`test_outlook_reconnect_preserves_account_and_calendar_records`);
  behaviour under test at `mailcheck/web/app.py:L2376-L2386`
- Evidence: failed in 1 of 3 baseline runs with `WinError 32` on `mail.db` during `TemporaryDirectory`
  cleanup. Reproduced deterministically by delaying `read_marking.drain` by 0.5 s.
- Failure scenario: the test returns as soon as it sees `state == 'connected'`. The thread then opens
  `mail.db` for `_drain_read_updates` while teardown deletes the directory. Windows refuses to
  delete an open file.
- Fix: the test waits for the sign-in thread to finish (it captures the thread it starts) before it returns.
  This fixes synchronization, not a retry. No app change: draining after `connected` is intended.
- Verification: the same 0.5 s slow-drain probe passes after the fix. The test passes 3 full-suite runs.
- Status: fixed (`085864c7`, test-only)

---

## Checklist coverage

### 1A Messaging correctness and delivery guarantees
- **Publisher confirms**: checked, OK. `confirm_delivery()` is enabled on every `RabbitBroker` channel
  before any publish (`broker.py:L138`). pika ≥1.0 raises `UnroutableError`/`NackError` on nack or unroutable
  (with `mandatory=True`), and connection loss raises too, so callers never treat a failed publish as
  submitted. `dispatch.py:L44-L53` rewrites the queued UI message on a lost confirm. The `result is False` branch
  (`L152`) is dead on pika 1.x but harmless. Unbounded confirm wait: see F-15.
- **Durability**: checked, OK. Exchanges are `durable=True`. All 50 queues are durable **quorum** queues
  (`L88-L111`), and messages use `delivery_mode=2`. This matches the claim.
- **Consumer acks**: checked, OK. Delivery uses `basic_get(auto_ack=False)` (`L266`, `L278`). Ack comes only
  after `complete_unique` (`runtime.py:L682-L685`), or after `complete_manual` persisted success
  (`manual.py:L81-L91`). There is no auto-ack on job queues. Stuck-unacked risk is the hung-job case (F-07).
  The gateway change feed uses `auto_ack=True` on purpose, since hints are lossy by contract.
- **Prefetch/QoS**: checked, OK with a note. `basic_qos(prefetch_count=1)` (`L139`) has **no effect** with
  `basic_get`. The real bound is structural: each consumer claims one delivery, waits for it to
  finish, then claims the next (`runtime.py:L603-L690`). So each worker has at most 1 unacked
  message per lane. Head-of-line blocking: F-08.
- **Redelivery/idempotency**: checked, OK. Business writes are upserts (end-to-end test
  `real_channel_close_after_commit_redelivers_without_duplicate_business_rows`, gated on a real broker). Manual
  jobs persist `state=succeeded` before the ack and short-circuit on redelivery (`runtime.py:L282-L285`). The dedup
  key is the marker id, checked under the per-key OS lock (`broker.py:L229-L242`). It is not transactional
  with the SQLite side effect, but the side effects are idempotent, so that is acceptable.
- **Poison messages**: checked, OK. An invalid envelope gets `basic_reject(requeue=False)` and is
  dead-lettered via DLX to `dead.<kind>` and `dead-notices` (`L91-L100`, `L270-L273`, `L284-L287`). A crash loop is bounded by
  quorum `x-delivery-limit: 5` (`L100`) plus the process restart budget. The Coordinator drains dead notices
  and clears their markers (`runtime.py:L507-L514`).
- **Retry**: checked, OK. Retries use TTL tiers plus DLX (`L102-L106`), are non-blocking, and are bounded by `MAX_ATTEMPTS=5`. A retry is a
  confirmed re-publish followed by an ack of the original (`L293-L302`). A crash between the two duplicates the job, which is
  acceptable given idempotency. There is no jitter: F-12.
- **Envelope validation**: checked, OK. It is strict on publish (`enqueue`, `L157`) and consume (`claim`, `L282`).
  The field set must match exactly, `version==1`, unknown fields are rejected on purpose, and `payload` must be `{}`.
  There is no explicit size limit, but the publishers are trusted, credentialed processes and the broker
  enforces its own max frame size.
- **No secrets in messages**: checked, OK. All five publish sites (`dispatch.py:L44`, `events.py:L190`,
  `runtime.py:L126`, the `enqueue`/`fail`/`defer` internals, and `publish` for change hints) go through
  `validate_envelope` or the change-hint schema, and `payload` is forced empty. Business data is resolved server-side:
  `_dispatch_record` checks the workspace, kind and expiry, then re-validates the session for that workspace
  (`runtime.py:L252-L267`). Automatic kinds re-check `accounts.enabled` and `realtime_accounts.enabled`
  (`L349-L359`). The secret is stored **next to** the message instead: F-04.
- **Ordering**: checked, OK. Nothing assumes FIFO. Coalescing is per key, through the marker plus a deterministic follow-up id
  (`uuid5(id,'follow-up')`).

### 1B Shared pool and slot assignment
- **Distribution and herd**: F-09 (measured).
- **Health failover**: false negatives for hung workers: F-07. False positives are guarded: 503 from an
  API slot counts as reachable, and job slots need 3 consecutive failed probes at a 5 s interval.
  Split-brain is prevented by `processes/<slot>.lock` (`runtime.py:L780-L782`, `api.py:L104`), and the Coordinator is
  a singleton via `coordinator.lock` (`runtime.py:L442-L444`). Checked, OK.
- **Capacity limits**: checked, OK. Enforced atomically under `pending-capacity.lock` (`broker.py:L195-L210`),
  16 per lane and 32 per workspace. Execution fairness is missing: F-08.
- **Restart budget**: the counting window (300 s, recent spawns), backoff and recovery are correct by reading.
  Exhaustion logs a warning every 5 s and surfaces `errors[slot]`. It does not stop permanently. It is untested: F-06.
  Interaction with orphans: F-10.
- **Cross-workspace leakage**: checked. The `web/app.py` globals are replaced by `WorkspaceValue` (`app.py:L108-L115`);
  job state, schedule and live-inbox are per-workspace files, and other state is keyed by `WorkspaceContext`.
  `config._cache` is keyed by path; `_reconnect_notes` by workspace. **Leak found**: F-05. No temp files or env vars
  are written per job (the context is a contextvar). DB handles are opened per job under `bind_workspace`.
  This audit covered `mailcheck/shared/*` and the `web/app.py` globals; the rest of the business modules
  were not exhaustively audited for module-level caches (see REPORT, unverified).
- **Graceful shutdown**: checked, OK. `/_internal/drain` or CTRL_BREAK sets `consumer.stop`, the in-flight job finishes,
  the thread joins in lifespan, and the connection closes on its owner thread. There are no lost jobs: an unacked delivery is
  redelivered. Unbounded wait for a hung job: F-07.
- **Zombies and leaks**: brokers are closed in `finally` (`runtime.py:L697-L701`, `L460-L462`,
  `dispatch.py:L58-L61`, `events.py:L193-L194`). Worker logs are closed in `stop`. Orphans: F-10.

### 1C Concurrency and state
- **Dispatch locking**: checked, OK. `submit.lock` + `job.lock` + the per-dispatch `.lock` are OS locks released when the
  process dies. They have no lease, so a stale holder cannot keep writing after a lease expires and no fencing
  token is needed. The cost is unbounded holding by a hung process: F-07.
- **Manual state machine**: `queued → running → succeeded`, `running → retry → running`, any state → `cancelled/exhausted`
  (`finish_manual`). Every writer checks `job_id` under `job.status.lock` (`manual.py:L63-L69`, `L86-L91`,
  `runtime.py:L240-L246`). Concurrent consumer and redelivery are excluded by the non-blocking dispatch lock
  (`runtime.py:L278-L280`). Covered by the existing `test_shared_manual_lifecycle.py` (8 tests,
  including `older_uncompleted_delivery_cannot_overwrite_newer_status`). Checked, OK.
- **Pika thread safety**: checked, OK. `RabbitBroker._connect` and `close` assert the owner thread (`L122-L123`,
  `L326-L327`). The consumer settles deliveries on its own thread; jobs that enqueue create their own broker
  (`runtime.py:L124`). `GatewaySubscriber` keeps the connection inside `_run`.
- **Blocking in the I/O loop**: checked, OK. The consumer pumps `process_events(0.1)` while the job runs on the executor
  (`runtime.py:L620-L626`). Marker and telemetry file I/O on the owner thread is milliseconds (benchmark
  `marker_cycle`). The Coordinator calls `process_events()` once per workspace per tick. Heartbeat is 60 s.
- **SQLite**: checked, OK. Workspace DBs use WAL with busy_timeout (`db.py:L305-L320`, `L439`). The control DB is opened
  `mode=ro` in workers (`control.py:L20`).

### 1D Events and observability
- **No-replay contract**: checked, OK. Every new stream starts with `resync`; subscriber reconnect broadcasts
  `resync` (`events.py:L106`, `L111`); overflow collapses to `resync` (`L58-L61`); the client refetches
  through authenticated reads. Transient auth disconnects the tab instead: **F-02**.
- **Buffers**: checked, OK. 32 per subscriber, 8 subscribers per workspace, `changes.sink` capped at 10k with drop-head.
- **Health evidence**: based on real work (poll age, operation age, last error), but it never affects restarts: F-07.
- **Metrics**: available: ready depth per kind, retry and dead counts (`monitoring.py:L14-L31`); per-minute
  outcome counts and duration histograms (`telemetry.py`); process health files. **Missing**: in-flight
  (unacked) count, latency percentiles (histogram bins only, ≤600 s, plus an open bin), queue age, restart and
  budget-exhaustion counters, slot skew, and stale-marker count. Listed in REPORT "recommended monitoring".
- **Log hygiene**: checked, OK. Errors are logged as type plus `file:line` only (`runtime.py:L80-L87`, `L668-L672`), and health
  evidence goes through an allowlist (`health_evidence.py:L32-L46`). Correlation: F-14.

### 1E Security
- **AuthN/AuthZ**: checked, OK. The gateway requires a session, checks that `x-offerpath-workspace` equals the identity's workspace (`gateway.py:L332-L340`)
  and **overwrites** the forwarded workspace header with the server-selected value (`L662-L663`). The API worker
  accepts requests only with the per-process worker token (`api.py:L32-L36`). Manual jobs re-validate the
  session for the envelope workspace at execution time. Workspace A cannot target B by changing ids.
- **Proxy**: checked, OK. Path traversal is rejected after 4× unquote (`gateway.py:L618-L622`); the path is re-quoted
  before forwarding (`L692`); body is capped at 4 MB; the read deadline is 25 s; proxies are ignored for loopback (`trust_env=False`).
  There is no SSRF: the target is always `127.0.0.1:<worker.port>`.
- **Deserialization**: checked, OK. There are no `pickle`, `yaml.load`, `eval`, `exec` or `marshal` calls in `mailcheck/`; all JSON goes through
  validated schemas.
- **RabbitMQ credentials and network**: F-11. TLS is supported (`amqps` accepted by `realtime/settings.py:L23-L24`).
- **Secrets at rest**: F-04. `AMQP_URL` reaches children through the environment, not argv. History scan
  (`git log --all -p -G …` for AMQP credentials, private keys, `sk-`, AKIA, `client_secret`)
  found only test fixtures and placeholders.
- **Edge validation**: checked, OK. Manual bodies go through `CheckBody`/`ReclassifyBody.model_validate_json` at submit
  (`dispatch.py:L17-L18`) and again on execution.
- **Dependency audit**: F-13.

### 1F Performance
- Benchmark: `review/bench_shared.py` (see BASELINE). Hot-path finding: F-03.
- Envelope validate plus serialize is microseconds (BASELINE); there is no schema compilation.
- **Polling**: the consumer idles on `basic_get` per kind followed by `process_events(0.2)`. That is about 30 RPC/s per idle
  model worker (6 kinds × 5 sweeps) and 10 RPC/s per collection worker, about 80 RPC/s across the
  default 4 job workers, with pickup latency of up to about 200 ms plus a sweep. This is acceptable on one host. A
  `basic_consume` redesign is **proposal P-05**; not done.
- **N+1**: the Coordinator runs `_pending_work` (2 queries) per account per 1 s tick for accounts whose
  `due` passed, plus per-workspace config, schedule and outbox reads each tick. `config.load` is cached by
  mtime. This was not measured on a realistic multi-workspace dataset (REPORT, unverified).
- Startup and recovery time after a worker kill: health probes every 5 s with 3 strikes, then respawn with a 10 s
  minimum backoff on the second spawn. Not measured end to end (no real broker).

### 1G Tests and failure-mode coverage
| Required failure mode | Covered by |
|---|---|
| broker connection drop during publish | `test_channel_open_failure_closes_half_open_connection`, `test_unavailable_broker_does_not_reserve_manual_job` |
| nack on confirm | `test_retry_confirmation_precedes_ack_and_keeps_original_on_failure`, `test_lost_confirm_leaves_executing_job_success_state_intact` |
| consumer crash after side effect, before ack | `test_success_receipt_repairs_status_after_crash_without_repeating_work`. Real broker only: `real_channel_close_after_commit_redelivers_without_duplicate_business_rows` (skipped here) |
| duplicate delivery | `test_completed_manual_delivery_is_not_executed_again`, `test_unique_coalesces_then_publishes_one_followup` |
| poison message | `test_claim_poison_rejected_and_valid_claim_manual_ack`, `test_claim_rejects_unsupported_schema_and_wrong_queue` |
| worker SIGKILL mid-job | real broker only: `test_real_rabbit_redelivers_after_worker_process_exits` (skipped here) |
| stale dispatch lock | OS-lock semantics: `tests/test_shared_state.py` (5 tests). A lost **message** with a stale marker is **untested**: F-01 adds it |
| restart budget exhaustion | **none**: F-06 adds it |
| gateway restart with connected subscribers | `test_subscriber_uses_exclusive_queue_and_resyncs_on_reconnect` |
| two workspaces on one worker, no leakage | `test_dispatcher_authenticates_and_scopes_concurrent_requests`, `test_actual_shared_app_reads_same_account_ids_in_two_admin_workspaces`. Log-dedupe leak: F-05 adds a test |
| transient auth failure on a live stream | **none**: F-02 adds it |

Flaky tests: see BASELINE (3 runs).
