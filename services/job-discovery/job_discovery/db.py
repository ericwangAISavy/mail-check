"""The service's own SQLite database and its ordered migrations.

Each migration runs once, in order, inside a transaction, and is recorded in schema_migrations.
Published migrations are never edited: add a new one instead.
"""

from __future__ import annotations

import sqlite3
import time
from pathlib import Path

from .matching import register_sql_functions

MIGRATIONS: list[tuple[int, str, str]] = [
    (1, "initial schema", """
CREATE TABLE boards(
  id INTEGER PRIMARY KEY,
  provider TEXT NOT NULL CHECK(provider IN ('greenhouse','ashby')),
  board_id TEXT NOT NULL,
  company_name TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused','invalid')),
  created_at REAL NOT NULL,
  last_attempt_at REAL,
  last_success_at REAL,
  last_error TEXT,
  last_error_at REAL,
  last_http_status INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  not_found_count INTEGER NOT NULL DEFAULT 0,
  next_sync_at REAL NOT NULL DEFAULT 0,
  interval_seconds REAL NOT NULL DEFAULT 3600,
  lease_owner TEXT,
  lease_expires_at REAL,
  last_change_at REAL,
  open_jobs INTEGER NOT NULL DEFAULT 0,
  snapshot_count INTEGER NOT NULL DEFAULT 0,
  UNIQUE(provider, board_id)
);
CREATE INDEX boards_due ON boards(status, next_sync_at);

CREATE TABLE workspace_boards(
  workspace_id TEXT NOT NULL,
  board_pk INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  added_by TEXT NOT NULL,
  added_at REAL NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('manual','bulk','csv','text','bootstrap')),
  PRIMARY KEY(workspace_id, board_pk)
);
CREATE INDEX workspace_boards_board ON workspace_boards(board_pk);

CREATE TABLE jobs(
  id INTEGER PRIMARY KEY,
  board_pk INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  external_id TEXT NOT NULL,
  title TEXT NOT NULL,
  company TEXT NOT NULL,
  location TEXT NOT NULL DEFAULT '',
  workplace TEXT NOT NULL DEFAULT 'unknown',
  employment_type TEXT NOT NULL DEFAULT 'unknown',
  department TEXT NOT NULL DEFAULT '',
  job_url TEXT NOT NULL,
  apply_url TEXT NOT NULL,
  description_html TEXT NOT NULL DEFAULT '',
  compensation TEXT NOT NULL DEFAULT '',
  published_at REAL,
  source_updated_at REAL,
  first_seen_at REAL NOT NULL,
  last_seen_at REAL NOT NULL,
  initial_import INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','closed')),
  missing_count INTEGER NOT NULL DEFAULT 0,
  closed_at REAL,
  reopened_at REAL,
  content_hash TEXT NOT NULL,
  updated_at REAL NOT NULL,
  UNIQUE(board_pk, external_id)
);
CREATE INDEX jobs_board_status ON jobs(board_pk, status);
CREATE INDEX jobs_published ON jobs(published_at);
CREATE INDEX jobs_first_seen ON jobs(first_seen_at);

CREATE TABLE sync_runs(
  id INTEGER PRIMARY KEY,
  board_pk INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  started_at REAL NOT NULL,
  finished_at REAL,
  outcome TEXT,
  http_status INTEGER,
  complete INTEGER NOT NULL DEFAULT 0,
  fetched INTEGER NOT NULL DEFAULT 0,
  inserted INTEGER NOT NULL DEFAULT 0,
  updated INTEGER NOT NULL DEFAULT 0,
  unchanged INTEGER NOT NULL DEFAULT 0,
  closed INTEGER NOT NULL DEFAULT 0,
  reopened INTEGER NOT NULL DEFAULT 0,
  error TEXT
);
CREATE INDEX sync_runs_board ON sync_runs(board_pk, started_at);

CREATE TABLE provider_limits(
  provider TEXT PRIMARY KEY,
  blocked_until REAL NOT NULL DEFAULT 0
);

CREATE TABLE user_job_state(
  workspace_id TEXT NOT NULL,
  user_key TEXT NOT NULL,
  job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
  viewed_at REAL,
  saved_at REAL,
  dismissed_at REAL,
  applied_at REAL,
  PRIMARY KEY(workspace_id, user_key, job_id)
);

CREATE TABLE workspace_applications(
  workspace_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  board_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  recorded_at REAL NOT NULL,
  PRIMARY KEY(workspace_id, provider, board_id, external_id)
);

CREATE TABLE saved_searches(
  id INTEGER PRIMARY KEY,
  workspace_id TEXT NOT NULL,
  user_key TEXT NOT NULL,
  name TEXT NOT NULL,
  query_json TEXT NOT NULL,
  created_at REAL NOT NULL,
  updated_at REAL NOT NULL,
  UNIQUE(workspace_id, user_key, name)
);

CREATE TABLE bootstrap_reports(
  workspace_id TEXT PRIMARY KEY,
  ran_at REAL NOT NULL,
  urls_seen INTEGER NOT NULL,
  supported_urls INTEGER NOT NULL,
  unsupported_urls INTEGER NOT NULL,
  invalid_urls INTEGER NOT NULL,
  boards_found INTEGER NOT NULL,
  boards_added INTEGER NOT NULL
);

CREATE TABLE worker_heartbeats(
  worker_id TEXT PRIMARY KEY,
  beat_at REAL NOT NULL,
  started_at REAL NOT NULL
);
"""),
]

LATEST = MIGRATIONS[-1][0]


def connect(path: Path | str) -> sqlite3.Connection:
    if str(path) != ":memory:":
        Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(str(path), timeout=15, isolation_level=None, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("PRAGMA busy_timeout=15000")
    if str(path) != ":memory:":
        conn.execute("PRAGMA journal_mode=WAL")
        conn.execute("PRAGMA synchronous=NORMAL")
    register_sql_functions(conn)
    return conn


def migrate(conn: sqlite3.Connection) -> int:
    conn.execute("CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at REAL NOT NULL)")
    applied = {row[0] for row in conn.execute("SELECT version FROM schema_migrations")}
    for version, name, sql in MIGRATIONS:
        if version in applied:
            continue
        conn.execute("BEGIN IMMEDIATE")
        try:
            # executescript would COMMIT implicitly; run statements one by one inside the transaction.
            for statement in _statements(sql):
                conn.execute(statement)
            conn.execute("INSERT INTO schema_migrations(version,name,applied_at) VALUES(?,?,?)", (version, name, time.time()))
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    return current_version(conn)


def current_version(conn: sqlite3.Connection) -> int:
    try:
        row = conn.execute("SELECT MAX(version) FROM schema_migrations").fetchone()
    except sqlite3.OperationalError:
        return 0
    return row[0] or 0


def _statements(sql: str) -> list[str]:
    return [part.strip() for part in sql.split(";") if part.strip()]


def open_database(path: Path | str) -> sqlite3.Connection:
    conn = connect(path)
    migrate(conn)
    return conn
