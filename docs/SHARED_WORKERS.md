# Shared workers with RabbitMQ

Shared mode runs a fixed number of processes for all admins. Each request/job
binds a validated workspace context; separate existing SQLite databases and OS
keyring namespaces remain in place. Adding an admin does not add a worker process.

This mode is **opt-in**. Installing this release does not switch, stop or move
running jobs. The default `OFFERPATH_WORKER_MODE=legacy` retains the current runtime.

## Requirements

- Python 3.11+, existing OfferPath database schema version 51, and the `shared` extra:
  `python -m pip install -e '.[shared]'`.
- RabbitMQ 4.1+ with quorum queues and at-least-once dead lettering. Use persistent
  broker storage, a dedicated vhost/user, and private networking; use `amqps://`
  when the broker is remote. Do not expose the broker publicly.
- All application processes and SQLite files on the **same host**. The broker may
  be remote. Network filesystem SQLite and multiple gateway coordinators are not
  supported. The shared model limit and account coordination use crash-released
  operating-system file locks, including on Windows.

## Cut over without interrupting admin jobs

1. Leave the current deployment running while installing/testing in a separate
   checkout/environment. Do not run test consumers against its RabbitMQ vhost.
2. Arrange a maintenance window, pause automatic scheduling through the existing
   UI and ask admins to finish their active manual checks, sends and sign-ins.
   Wait until all current workspace jobs complete. Record the original settings
   so the owner can restore the intended schedules after startup.
3. Stop the existing gateway normally after draining. Do not kill active workers.
   Ensure its child workers have exited before starting shared mode. Never run
   Redis consumers and RabbitMQ consumers on the same workspace concurrently.
4. Configure the following variables in the **new server's environment**:

   ```sh
   export OFFERPATH_WORKER_MODE=shared
   export AMQP_URL='amqp://app:REPLACE_WITH_PASSWORD@127.0.0.1:5672/offerpath'
   export OFFERPATH_API_WORKERS=2
   export OFFERPATH_COLLECTION_WORKERS=2
   # Existing HTTPS root, only if Microsoft push subscriptions are wanted:
   export OFFERPATH_PUBLIC_URL=https://your-existing-domain.example
   python -m mailcheck web --no-open
   ```

   Retain existing public host, secure cookie and tunnel options. These examples
   do not change domain or account settings. Keep real broker credentials in the
   service's secure environment configuration, not Git or logs.
5. Verify owner/admin/bidder access, System monitoring, collection, classification
   and browser refresh using a test account before restoring normal scheduling.

The defaults are two API processes, two collection processes and one model/manual
job process, plus the gateway. One collection process also owns a bounded shared
reconciliation coordinator. There is no per-admin collector thread group.

## Data and event paths

```mermaid
flowchart LR
  B[Browser] --> G[Gateway authentication]
  G --> A[Fixed shared API pool]
  A --> D[(Selected workspace SQLite)]
  H[Microsoft webhook] --> Q[RabbitMQ jobs exchange]
  S[Shared reconciliation scheduler] --> Q
  G -->|Manual check + private dispatch reference| Q
  Q --> C[Shared collection consumers]
  Q --> M[Shared model/manual consumer]
  C --> D
  M --> L[One shared model lock]
  L --> O[External model]
  D --> T[Transactional outbox publisher]
  T --> E[RabbitMQ changes exchange]
  E --> V[Gateway exclusive event queue]
  V -->|SSE refresh hint| B
  B -->|Authenticated refetch| G
```

Mail and calendar collection run independently of model classification. Work
messages contain workspace/account identities and fixed job metadata, never mail
bodies, prompts or credentials. Manual request bodies and short-lived authorization
provenance are held in private local runtime files; the broker receives only an
opaque dispatch identity. Manual checks remain usable without realtime opt-in.

## Delivery, recovery and limits

- Persistent jobs, mandatory routing and publisher confirms protect enqueueing.
  Workers acknowledge after database commit. Delivery is at least once; existing
  upserts/checkpoints and manual-decision protection handle redelivery.
- Account collection/classification file locks and commit guards prevent overlap
  and reject writes after workspace/account revocation. Model access uses one
  same-host lock so a draining job can finish without gateway HTTP admission.
- A workspace has separate budgets of 16 outstanding collection hints and 16
  model/schedule hints, so slow classification cannot prevent mail collection.
  Notifications
  coalesce by workspace/account/kind; changes received during a scan request one
  follow-up. Capacity returns a retryable webhook error rather than accepting
  undurable work. Other workspaces retain their own independent allowance.
- Each collection process reads up to four mailboxes at once, using threads rather
  than more processes. Set `OFFERPATH_COLLECTION_CONCURRENCY` (1-16) before starting
  to change it; 1 restores one at a time. Mail and calendar of one account still
  never run together.
- Each worker remembers which job links and job IDs it found in an email, keyed by the
  email's exact text, so full checks search only new or edited emails. It is kept in
  memory only. Set `OFFERPATH_EMAIL_SEARCH_MEMO=0` before starting to turn it off.
- "Something new arrived" notices are published with message priority 9, which
  RabbitMQ 4.0+ quorum queues deliver ahead of routine checks. A notice for an account
  whose routine check is already waiting sends an urgent copy of that same job; the
  copy left over is dropped. Older brokers ignore the priority.
- The scheduler looks for changes to announce every second, and works out what is due
  in each workspace about every five seconds.
- Retry tiers are 5, 30, 120 and 600 seconds; there are five application attempts.
  Repeated consumer crashes also have a broker delivery limit. Dead letters remain
  in separate queues. A copied dead-letter notice releases only its matching
  runtime marker, allowing fresh reconciliation without replaying the dead letter.
- SQLite outbox rows remain until publication is confirmed. SSE contains only
  refresh hints. Browser reconnect and gateway broker reconnect trigger a full
  refresh; **Redis cursor replay is not part of this mode**.
- Additional state is under `control_root/shared-runtime`: file locks, bounded
  operational hints, catch-up checkpoints and temporary dispatch provenance. Do
  not delete this directory while jobs are active. No new application DB tables,
  columns or schema version are introduced. Existing older database schemas are
  refused in shared mode rather than migrated automatically. A missing subscription
  registry is initialized as a new file with the existing registry schema; an
  existing registry is not migrated.
- Shared processes request graceful shutdown and finish their in-flight operation;
  the supervisor does not force-kill ready processes. A slow provider/model can
  consequently delay shutdown. Use the drained cutover procedure above.
- **Hung-job recovery (opt-in, since 3.64.0).** By default a job process whose
  provider or model call never returns is only reported as degraded
  (`operation_slow` after 15 minutes) and keeps its lane until someone restarts it.
  Set `OFFERPATH_JOB_HANG_SECONDS` (minimum 60; `0` or unset means off) to let the
  gateway replace it: once an operation, or the consumer's polling, makes no progress
  for that long, the process fails its readiness probe, gets 30 seconds to exit after
  three failed probes, and is then killed and restarted. Shutdown drains also stop
  waiting after the same ceiling. The killed job is not acknowledged, so RabbitMQ
  redelivers it (the broker's delivery limit still applies), and a manual check shows
  as retrying. Choose a ceiling well above your longest legitimate scheduled check,
  for example `1800`. Watch `operation_age_seconds` in System monitoring for a week
  before enabling it; the worker log states the active setting at startup.

Monitoring separates global queues/shared processes from per-workspace sync and
outbox evidence. Telemetry is bounded and best effort, not an audit trail. Broker
health does not establish provider or model health.

## Unexpected stops and shutdown messages

Version 3.0.2 closes browser event streams before Uvicorn waits for HTTP requests
to drain, and finishes their asynchronous subscription cleanup. A live stream
must not hold shutdown open until `timeout graceful shutdown exceeded`. This
does not cancel ordinary API requests or change database schemas.

The timeout traceback describes shutdown cleanup; it does not identify what
initiated shutdown. Updated runtime messages distinguish received process signals
from Windows HTTP listener failures and other application/server requests.

Keep the foreground origin supervisor in the launcher, retaining existing public
hostname and tunnel flags:

```sh
python -m mailcheck.web.supervisor --no-open --tunnel --allow-host your-domain.example --max-workspaces 30
```

It records its lifecycle decisions under `control_root/logs/origin-supervisor.log`
and can recover a confirmed failed listener. If the app exits without a requested
stop, retain the preceding runtime messages and supervisor log; do not treat the
shutdown traceback alone as the initiating failure. Keep RabbitMQ running.

## Rollback

Pause new work, wait for in-flight operations and stop shared mode gracefully.
Unset `OFFERPATH_WORKER_MODE` (or set it to `legacy`) and start the prior runtime
normally with the original service options. Do not reset databases or credentials.
Pending RabbitMQ hints can remain in the dedicated vhost; they are not a replacement
for application data. Restore the desired existing schedules explicitly. Do not
start legacy mode while shared children are still draining.

If the vhost is reset or a work/retry queue is purged, the per-account markers under
`control_root/shared-runtime/<workspace>/pending/` still name the lost jobs. Since
3.63.2 a confirmed marker that no consumer has claimed for one hour is published
again under the same job identity, so collection resumes on its own; you do not need
to delete the folder. (A consumer refreshes the marker each time it claims the job, so
live or retrying work is never republished.)

## Verification

Use a dedicated disposable RabbitMQ vhost/service:

```sh
OFFERPATH_TEST_AMQP_URL='amqp://test:TEST_PASSWORD@127.0.0.1:5672/test' python -m pytest -q
npm --prefix frontend test -- --maxWorkers=2
npm --prefix frontend run build
```

These tests use temporary databases and fake mail/model providers. They verify
context isolation, schema preservation, real broker delivery/redelivery, confirmed
outbox publication and SSE fanout. They do not prove live mailbox, model, TLS,
tunnel or production broker connectivity.

### Workspace mail collection recovery (3.1.2)

Automatic mail checkpoints are stored separately for each workspace under
`control_root/shared-runtime/<workspace_id>/mail-<account_id>.json`. Malformed
JSON, invalid dates, timezone-naive dates, and future dates previously caused
repeated collection failures or empty future-window reads for that workspace.
These invalid checkpoints now fall back to the configured lookback window.
Valid pending catch-up bounds remain intact, including those older than the
normal lookback. An unreadable checkpoint due to a permission/storage error
still fails and retries rather than overwriting inaccessible state.

Collection failures in `shared-job-collection-*.log` and processing failures in
`shared-job-model-0.log` now include workspace ID, account ID, job kind, attempt,
and exception type. Raw provider responses, credentials, and mail content are
not added to these diagnostic lines. This fixes a reproducible checkpoint
failure mode; production checkpoint files and provider errors must still be
checked to establish the cause of a particular workspace's missing mail.

No database migration or cross-workspace checkpoint reset is needed. Load the
new code during a controlled restart after active jobs complete; recovery uses
normal queue deliveries and idempotent message upserts.

### Outlook read marking upgrade

Version 3.2 adds durable Outlook read tasks in application schema 51. Existing schema 50 workspaces automatically receive the additive read-task table on first access under the database migration lock. Earlier schemas still require an explicit upgrade before starting shared workers. Reconnect Outlook accounts in Accounts to grant Mail.ReadWrite permission. Collected messages are marked read after their local save commits, with failed updates retried during later collections.
