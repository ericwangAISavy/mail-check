# Shared-worker architecture note (Phase 0)

Branch `architecture/rabbitmq-shared-workers` @ `dbf3a530`. Written from a full read of
`mailcheck/shared/*.py`, `mailcheck/workspace_workers.py`, the shared parts of
`mailcheck/web/gateway.py`, and `mailcheck/realtime/runtime.py` (the `Runtime` base class).

## Modules in `mailcheck/shared/`

| Module | Responsibility |
|---|---|
| `broker.py` | `RabbitBroker`: one pika `BlockingConnection` + channel per instance, owned by its creating thread (checked on every use). Declares the full topology on every new connection (`ensure_topology`). Envelope validation (`validate_envelope`: fixed field set, `version==1`, empty `payload`, manual kinds need `dispatch_id`). Confirmed, persistent, `mandatory` publishes. `claim` = `basic_get(auto_ack=False)`; `fail` = republish to a TTL retry tier, then ack; `defer` = republish to retry tier 0 without spending an attempt. Per-key dedup (`enqueue_unique`/`complete_unique`/`abandon_unique`) using on-disk marker files plus OS file locks. |
| `pool.py` | `SharedPool(WorkerPool)`: fixed processes: `shared-api-{0..N-1}` (HTTP), `shared-job-collection-{i}`, `shared-job-model-{i}` (AMQP consumers). Workspace→API slot = `sha256(wid) % N`, fails over to the first healthy slot in sorted order. Spawn restart budget: 3 spawns / 300 s, with 10·2^(n-1) s (≤60 s) backoff. Job slots are drained over HTTP (`/_internal/drain`) or with CTRL_BREAK. |
| `runtime.py` | Job-worker process entry point. `Consumer` (one per job process, one lane) polls each kind's queue with `basic_get`, runs the job in a 1-thread executor, and pumps `process_data_events(0.1)` on the owner thread while it waits. It settles every delivery on the owner thread. `Coordinator` (only in `shared-job-collection-0`, singleton via `coordinator.lock`) ticks every second: it drains dead notices, publishes outboxes, and admits scheduled/reconcile work via `enqueue_unique`. `execute_job` runs a job inside `bind_workspace`. |
| `dispatch.py` | `submit_manual`: called by the gateway in a thread. Writes the dispatch receipt `shared-runtime/dispatch/<id>.json`, which holds the **raw session token**, sets the workspace `job.json` to queued, and publishes the manual envelope (`id == dispatch_id`). |
| `manual.py` | Dispatch receipt helpers: read/validate, `pending_dispatch` (queue ownership), `retry_manual`, `complete_manual` (persists success before the ack). |
| `state.py` | `OperationLock` (OS byte-range/flock lock, released when the process dies, no lease); `atomic_json` (tmp + fsync + replace); `JobState` (JSON file as a MutableMapping); `account_lease`. |
| `lifecycle.py` | Child-process parent watch: drains only when the gateway answers 401/403. An unreachable gateway keeps the child running. |
| `events.py` | Gateway-local SSE fanout. One daemon thread owns a pika connection and an exclusive auto-delete queue bound to `changes.#`. Each subscriber gets a bounded `asyncio.Queue(32)`, at most 8 per workspace; overflow collapses to `resync`. `/hooks/microsoft` enqueues `enqueue_unique(... 'notification')` with a new `RabbitBroker` per job. |
| `api.py` | `WorkspaceDispatcher` ASGI: requires the worker token. The workspace comes only from the gateway-set `x-offerpath-workspace`; the request is bound with `bind_workspace` + commit guard. |
| `control.py` | `ControlReader`: read-only (`mode=ro`) access to `control.db`. |
| `web_state.py` | `WorkspaceValue`: workspace-scoped stand-ins for the legacy module globals in `web/app.py` (`_job`, `_job_lock`, `_sched`, `_live_inbox`, …). File-backed for job, schedule, and live-inbox; in-memory per process for the others. |
| `health_evidence.py` | `WorkerProgress` (poll age, operation age, last error) and `failure()`, which sanitizes errors to type and codes only. |
| `telemetry.py` | Background writer: per-workspace `events.json` (last 1000 events) and a shared `metrics.json` (per-minute counts plus duration histograms, kept 24 h). Queue bounded at 1024. |
| `monitoring.py` / `service_health.py` | Owner monitoring snapshot: passive queue depth (`ready` only), per-process health files, and pending marker counts. |
| `live_inbox.py`, `auth_flows.py` | Cross-process bidder demand file; per-workspace device sign-in threads, owned by an API process. |

## One job, end to end

**Manual check** (`POST /api/check`):
1. Gateway middleware: Host check, CSRF origin check, session lookup with a 5 s timeout, workspace header must equal `identity.workspace_id` (`gateway.py:L292-L345`).
2. `proxy_request` revalidates the session (`validate_dispatch`), requires role `admin`, then calls `submit_manual` in a thread (`gateway.py:L640-L660`).
3. `submit_manual` (`dispatch.py`), under the `submit.lock` file lock: refuses if `job.lock` is held, a dispatch is pending, or a run is <120 s old. It opens a **new** AMQP connection (which declares the full topology, ~109 RPCs), writes the dispatch receipt (session token at rest) and the `job.json` queued state, then publishes the envelope `{kind: manual-check, account_id: 0, reason: manual, dispatch_id == id, payload: {}}` with confirm.
4. Exchange `offerpath.shared.jobs` (direct) → quorum queue `offerpath.shared.work.manual-check` (`x-delivery-limit 5`, DLX → `dead.<kind>` + `dead-notices`).
5. A model-lane `Consumer` claims it with `basic_get` and validates the envelope again, then submits `execute_job` to its 1-thread executor and pumps heartbeats.
6. `execute_job` takes the per-dispatch `.lock` (non-blocking), reads the receipt and checks scope/expiry, then runs `_execute_job` under `bind_workspace`. That re-validates the session token (`reader.validate_dispatch`), takes the account leases and `web._job_lock` (= `job.lock`), and runs the legacy `_run_check`.
7. Success: `complete_manual` writes `state: succeeded` and clears `running` **before** the ack, then the consumer acks. Failure: `retry_manual`, then `fail` (republish to `retry.<kind>.<attempt>`, then ack). Deferral: `defer` (tier 0, no attempt spent). Revocation or disable: `abandon_unique` + `finish_manual` + ack.
8. Business writes go into the workspace SQLite DB. Its outbox triggers rows that the Coordinator `publish_outbox`es every second to `offerpath.shared.changes` with routing key `changes.<wid>`.
9. Gateway `GatewaySubscriber` → per-workspace SSE queues → `event: changed` → the browser invalidates React Query keys and re-reads over authenticated HTTP. SSE is an invalidation hint only.

**Automatic mail/calendar/classify:** Coordinator `admit()` → `enqueue_unique` (marker `pending/<kind>-<account>.json`; dedup per key; capacity 16 per lane / 32 per workspace) → collection or model lane → `WorkspaceOperations` → `complete_unique`. A dirty marker produces a follow-up job with id `uuid5(id, 'follow-up')`.

## Process model

| Process | Count | AMQP connections | Concurrency |
|---|---|---|---|
| Gateway (uvicorn, FastAPI) | 1 | `GatewaySubscriber` thread (long-lived); one short-lived connection per webhook job and per manual submit (in `asyncio.to_thread`) | 1 event loop + default thread pool + `_worker_control_executor(4)` |
| `shared-api-i` | `size` (default 2) | none | uvicorn, `RequestAdmission(24)`, `limit_concurrency=128`, sync endpoints in a thread pool |
| `shared-job-collection-i` | `job_size` (default 2) | `Consumer` connection (long-lived, main consumer thread); `Coordinator` connection in slot 0 only; plus short-lived connections from `AccountBroker.enqueue` inside jobs | consumer thread + 1 executor thread + coordinator + subscriptions + telemetry + health threads |
| `shared-job-model-i` | `model_size` (default 2) | `Consumer` connection plus short-lived job enqueues | same as above, without the coordinator |

Pika objects never cross threads. `RabbitBroker._connect` enforces this, and `GatewaySubscriber` keeps its connection inside `_run`.

## Shared mutable resources

- **SQLite:** `control.db` (gateway writes; workers open it read-only), `realtime.db` (registry), one `mailcheck.db` per workspace (WAL, busy_timeout). Several processes write a workspace DB: an API process plus collection and model jobs.
- **Files under `control_root/shared-runtime/`:** `dispatch/<id>.json` (+`.lock`); `<wid>/job.json` (+`.status.lock`), `job.lock`, `submit.lock`, `schedule.json`, `live-inbox.json`, `mail-<acct>.json` checkpoints, `<lane>-<acct>.lock` leases, `pending/<kind>-<acct>.json` (+`.lock`), `pending-capacity.lock`, `events.json`; `metrics.json`; `service-health/<slot>.json`; `processes/<slot>.lock`; `coordinator.lock`; `registry-init.lock`; `model-state.json`.
- **In-memory, per process:** `WorkspaceValue.values` (≤256 workspaces), `_SEEN_READ_WARNINGS` (unbounded, keyed **without** workspace), `_reconnect_notes`, telemetry `_started` (≤4096), `config._cache` (keyed by path), the `GatewaySubscriber.listeners`.
- **RabbitMQ:** exchanges `offerpath.shared.jobs` (direct) and `offerpath.shared.changes` (topic). Per kind (8 kinds): `work.<kind>`, `retry.<kind>.{0..3}` (TTL 5 s / 30 s / 120 s / 600 s → DLX back to work), `dead.<kind>`. Also `dead-notices` and `changes.sink` (TTL 60 s, max 10k, drop-head), all quorum and durable. 8 × 6 + 2 = 50 queues.
