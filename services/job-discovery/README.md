# OfferPath Job Discovery service

An independent service that tracks public **Greenhouse** and **Ashby** job boards and serves a
searchable feed to OfferPath's **Job Discovery** page (`/job-discovery`).

- Its own app (`job_discovery.api`), its own worker/scheduler (`job_discovery.worker`), its own
  SQLite database and migrations, and its own dependency manifest.
- It never imports OfferPath (`mailcheck`), and OfferPath never imports it. They talk over HTTP:
  the OfferPath gateway proxies `/api/v1/discovery/*` with a signed identity.
- When this service is stopped, only the Job Discovery page shows an "unavailable" state. The rest of
  OfferPath keeps working.

## Architecture

```
Browser ──session cookie──▶ OfferPath gateway ──HMAC-signed identity──▶ Job Discovery API ──▶ discovery.db
                              (auth, workspace header,                    (/api/v1/discovery)      ▲
                               owner check, feature flag)                                          │
                                                       Job Discovery worker ──leases, sync─────────┘
                                                         │ fixed API hosts only
                                                         ▼
                              boards-api.greenhouse.io   api.ashbyhq.com
```

| Module | Responsibility |
| --- | --- |
| `boards.py` | Parse board URLs (`boards.greenhouse.io`, `job-boards.greenhouse.io`, `jobs.ashbyhq.com`), validate board ids (case kept), build provider API URLs on fixed hosts |
| `providers.py` | Fetch (no redirects, size cap), normalise postings, sanitise HTML, decide whether a snapshot is complete |
| `sync.py` | Leases, change detection by content hash, close/reopen, adaptive intervals, failure backoff, Retry-After |
| `worker.py` | Scheduler loop: bounded concurrency, per-provider rate limits, heartbeat |
| `matching.py` | Deterministic title keyword include/exclude matching |
| `repository.py` | Registry, coverage, search filters, per-user state, saved searches |
| `identity.py` | Verifies the gateway's signed identity |
| `api.py` | HTTP API and health checks |
| `db.py` | Schema and ordered migrations (`schema_migrations`) |

## Running

Requires Python 3.11+. OfferPath's `.venv` already has every dependency. For a separate environment:
`pip install -r requirements.txt`.

1. Create a secret and put it on **both** sides:
   ```powershell
   python -c "import secrets; print(secrets.token_urlsafe(32))"
   ```
   - Service: copy `.env.example` to `.env` and set `DISCOVERY_GATEWAY_SECRET`.
   - OfferPath gateway: set `OFFERPATH_DISCOVERY_SECRET` (or `OFFERPATH_DISCOVERY_SECRET_FILE`) in
     the environment that runs `start.bat`. Optional: `OFFERPATH_DISCOVERY_URL` (default
     `http://127.0.0.1:52480`).
2. Start the API and the worker (two processes):
   ```powershell
   .\start-api.bat
   .\start-worker.bat
   ```
   or `python -m job_discovery.api` and `python -m job_discovery.worker` from this folder.
   `python -m job_discovery.worker --once` syncs the due boards once and exits.
3. Restart the OfferPath gateway so it reads the secret. The owner then sees **Job Discovery** in the
   sidebar.

Turn the feature off with `OFFERPATH_JOB_DISCOVERY=off` on the gateway. The sidebar entry disappears
and the routes answer 404. Without a secret, the feature is hidden as well.

## Access

Job Discovery is **owner-only**. The gateway forwards requests only for the owner's session, signed with role
`owner`; other admins, bidders and companions get 403 there, and the service refuses any other role as well.

## Health

- `GET /health/live`: the process is up.
- `GET /health/ready`: the database opens and the schema is current (503 otherwise). It also
  reports whether a worker heartbeat was seen in the last 2 minutes.

## Database

SQLite at `data/job-discovery.db` (or `DISCOVERY_DATABASE_PATH`), in WAL mode. Migrations in `db.py`
run in order at API start and worker start, each inside a transaction, and are recorded in
`schema_migrations`. Add a new migration for any change; never edit a published one.

Tables: `boards`, `workspace_boards` (which workspace tracks which board), `jobs`, `sync_runs`
(last 50 per board), `provider_limits`, `user_job_state`, `workspace_applications` (job ids already
applied to, from the OfferPath bootstrap), `saved_searches`, `bootstrap_reports`,
`worker_heartbeats`.

Backup: stop the worker, then copy the database file, or use `sqlite3 job-discovery.db ".backup x.db"`.
Deleting the database only loses discovery data; OfferPath is unaffected.

## Behaviour notes

- **Timestamps.** `published_at` comes from Greenhouse `first_published` or Ashby `publishedAt`.
  `source_updated_at` is Greenhouse `updated_at`, which is never treated as a publication date.
  `first_seen_at` and `last_seen_at` are when this service first and last saw the posting.
  `initial_import` marks postings found on a board's first sync: they are not "new".
- **Closing.** A job closes only after `DISCOVERY_CLOSE_AFTER_MISSES` (default 2) consecutive
  *complete* snapshots omit it. A snapshot is incomplete when it is malformed, when Greenhouse's
  `meta.total` disagrees with the list, or when it is suddenly empty after listing 3 or more jobs.
  A closed job that comes back is reopened, and keeps its `first_seen_at`.
- **Scheduling.** 15 min for very active boards (10 or more new jobs in 7 days), then 30 min, 1 h,
  3 h for boards changed in the last 30 days, and 12 h for dormant boards. Every interval gets ±10%
  jitter. Failures back off exponentially from 15 min up to 24 h. `Retry-After` is honoured, and an
  HTTP 429 pauses that provider. Three consecutive 404s mark a board invalid.
- **Leases.** A board is synced only by the worker holding its lease (5 min), and results are
  written only if the lease is still held. Several workers can run safely.
- **Ashby unlisted postings** (`isListed: false`) are dropped and never stored.
- **Safety.** Provider URLs are built only from validated board ids on fixed hosts. User-supplied
  URLs are parsed, never fetched. Redirects are not followed, and responses are capped at 25 MB.
  Descriptions are sanitised with `nh3`.
- **Keyword matching** uses whole tokens with compound and hyphen normalisation, and keeps C++, C#,
  .NET and Node.js intact. Exclusions win. No AI, embeddings or paid APIs are used.

## Tests

```powershell
..\..\.venv\Scripts\python.exe -m pytest
```
Gateway integration tests live in OfferPath's `tests/test_job_discovery_gateway.py`.
