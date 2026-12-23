"""SQLite storage: accounts, fetched messages, classification cache, run history."""

from __future__ import annotations

import json
import sqlite3
import time
from contextlib import closing, contextmanager
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Iterator

from . import config, mail_search
from .models import Classification, NormalizedMessage

# Version 39 was used by a later-reverted release; do not reuse it.
SCHEMA_VERSION = 78
SHARED_SCHEMA_MIN_VERSION = 50

#: ``INSERT ... RETURNING`` needs SQLite 3.35 (2021). Python 3.11 bundles far
#: newer than that everywhere we run, but the two-statement fallback costs
#: nothing to keep and means an old system SQLite degrades instead of crashing.
_HAS_RETURNING = sqlite3.sqlite_version_info >= (3, 35, 0)

SCHEMA = """CREATE TABLE IF NOT EXISTS interview_events (
    id INTEGER PRIMARY KEY,
    calendar_uid TEXT,
    recurrence_id TEXT NOT NULL DEFAULT '',
    company TEXT, role TEXT, stage TEXT NOT NULL DEFAULT 'Other',
    status TEXT NOT NULL DEFAULT 'Scheduled',
    start_at TEXT, end_at TEXT, timezone TEXT,
    meeting_platform TEXT, meeting_url TEXT, location TEXT,
    organizer_name TEXT, organizer_email TEXT,
    participants TEXT NOT NULL DEFAULT '[]', notes TEXT,
    confidence REAL NOT NULL DEFAULT 0,
    needs_review INTEGER NOT NULL DEFAULT 1,
    review_reason TEXT,
    extraction_rank INTEGER NOT NULL DEFAULT 1,
    sequence INTEGER NOT NULL DEFAULT 0,
    revision_at TEXT,
    manual_fields TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
    UNIQUE(calendar_uid, recurrence_id)
);
CREATE TABLE IF NOT EXISTS interview_event_removals (
    event_id INTEGER PRIMARY KEY REFERENCES interview_events(id) ON DELETE CASCADE,
    removed_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS interview_sources (
    id INTEGER PRIMARY KEY,
    event_id INTEGER NOT NULL REFERENCES interview_events(id) ON DELETE CASCADE,
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    message_pk INTEGER REFERENCES messages(id) ON DELETE SET NULL,
    external_message_id TEXT NOT NULL,
    thread_id TEXT, references_json TEXT NOT NULL DEFAULT '[]',
    source_subject TEXT, source_sender TEXT, source_received_at TEXT,
    candidate_key TEXT NOT NULL DEFAULT '',
    UNIQUE(account_id, external_message_id, candidate_key)
);
CREATE TABLE IF NOT EXISTS interview_source_details (
    source_id INTEGER PRIMARY KEY REFERENCES interview_sources(id) ON DELETE CASCADE,
    description TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS interview_calendar_state (
    source_id INTEGER PRIMARY KEY REFERENCES interview_sources(id) ON DELETE CASCADE,
    start_at TEXT NOT NULL,
    end_at TEXT,
    present INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_interviews_start ON interview_events(start_at);
CREATE INDEX IF NOT EXISTS idx_interview_sources_event ON interview_sources(event_id, account_id);
CREATE INDEX IF NOT EXISTS idx_interview_sources_thread ON interview_sources(account_id, thread_id);
CREATE TABLE IF NOT EXISTS calendar_analysis_tasks (
    id INTEGER PRIMARY KEY,account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL,version TEXT NOT NULL,booking TEXT,start_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt REAL NOT NULL DEFAULT 0,lease_until REAL NOT NULL DEFAULT 0,
    last_error TEXT NOT NULL DEFAULT '',last_seen REAL NOT NULL,
    UNIQUE(account_id,external_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_analysis_ready ON calendar_analysis_tasks(state,next_attempt);
CREATE INDEX IF NOT EXISTS idx_calendar_analysis_external ON calendar_analysis_tasks(external_id,account_id);
CREATE TABLE IF NOT EXISTS calendar_analysis_worker (
    id INTEGER PRIMARY KEY CHECK(id=1),last_account INTEGER NOT NULL DEFAULT 0,
    next_run REAL NOT NULL DEFAULT 0,last_error TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS calendar_analyses (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    external_id TEXT NOT NULL, fingerprint TEXT NOT NULL, result TEXT NOT NULL,
    analyzed_at TEXT NOT NULL, PRIMARY KEY(account_id,external_id)
);
CREATE INDEX IF NOT EXISTS idx_calendar_cache_external ON calendar_analyses(external_id,account_id);
CREATE INDEX IF NOT EXISTS idx_interview_analysis_rank ON interview_events(extraction_rank,id);
CREATE TABLE IF NOT EXISTS interview_scans (
    message_pk INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    fingerprint TEXT NOT NULL,
    retryable INTEGER NOT NULL DEFAULT 0,
    scanned_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS accounts (
    id          INTEGER PRIMARY KEY,
    label       TEXT NOT NULL UNIQUE,
    email       TEXT NOT NULL,
    provider    TEXT NOT NULL DEFAULT 'imap',
    imap_host   TEXT NOT NULL DEFAULT '',
    imap_port   INTEGER NOT NULL DEFAULT 993,
    use_ssl     INTEGER NOT NULL DEFAULT 1,
    folder      TEXT NOT NULL DEFAULT 'INBOX',
    enabled     INTEGER NOT NULL DEFAULT 1,
    created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
    id          INTEGER PRIMARY KEY,
    account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    message_id  TEXT NOT NULL,
    uid         TEXT,
    folder      TEXT,
    from_addr   TEXT,
    from_name   TEXT,
    subject     TEXT,
    date_utc    TEXT,
    body_text   TEXT,
    snippet     TEXT,
    provider_url TEXT,
    handled_at  TEXT,
    fetched_at  TEXT NOT NULL,
    notified    INTEGER NOT NULL DEFAULT 0,
    web_notified INTEGER NOT NULL DEFAULT 0,
    UNIQUE(account_id, message_id)
);


CREATE TABLE IF NOT EXISTS queue_clear_members (
    message_pk INTEGER PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    operation TEXT NOT NULL,
    handled_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_queue_clear_operation ON queue_clear_members(operation);
CREATE TABLE IF NOT EXISTS queue_clear_operations (
    operation TEXT PRIMARY KEY NOT NULL,
    message_count INTEGER NOT NULL CHECK(message_count>=0),
    created_at TEXT NOT NULL
);
INSERT OR IGNORE INTO queue_clear_operations(operation,message_count,created_at)
    SELECT operation,COUNT(*),MAX(handled_at) FROM queue_clear_members GROUP BY operation;


CREATE TABLE IF NOT EXISTS classifications (
    id              INTEGER PRIMARY KEY,
    message_pk      INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    category        TEXT NOT NULL,
    confidence      REAL DEFAULT 0,
    company         TEXT,
    role            TEXT,
    deadline        TEXT,
    action_required INTEGER NOT NULL DEFAULT 0,
    summary         TEXT,
    model           TEXT NOT NULL,
    prompt_version  TEXT NOT NULL,
    source          TEXT NOT NULL DEFAULT 'llm',
    retryable       INTEGER NOT NULL DEFAULT 0,
    created_at      TEXT NOT NULL,
    UNIQUE(message_pk, model, prompt_version)
);

CREATE TABLE IF NOT EXISTS runs (
    id               INTEGER PRIMARY KEY,
    started_at       TEXT NOT NULL,
    finished_at      TEXT,
    accounts_checked INTEGER DEFAULT 0,
    fetched          INTEGER DEFAULT 0,
    classified       INTEGER DEFAULT 0,
    from_cache       INTEGER DEFAULT 0,
    fetch_seconds    REAL DEFAULT 0,
    classification_seconds REAL DEFAULT 0,
    llm_requests     INTEGER DEFAULT 0,
    llm_timeouts     INTEGER DEFAULT 0,
    llm_busy_responses INTEGER DEFAULT 0,
    llm_retries      INTEGER DEFAULT 0,
    errors           TEXT
);
"""


@dataclass
class Account:
    id: int
    label: str
    email: str
    imap_host: str
    imap_port: int
    use_ssl: bool
    folder: str
    enabled: bool
    provider: str = "imap"


#: Applied only after the column migrations — on a v1 database the tables already
#: exist, so CREATE TABLE IF NOT EXISTS is a no-op and an index over a new column
#: would reference something that is not there yet.
INDEXES = """
CREATE INDEX IF NOT EXISTS idx_messages_date ON messages(date_utc DESC);
CREATE INDEX IF NOT EXISTS idx_messages_handled ON messages(handled_at);
CREATE INDEX IF NOT EXISTS idx_messages_acct_date ON messages(account_id, date_utc DESC);
CREATE INDEX IF NOT EXISTS idx_messages_fetched ON messages(fetched_at, id);
CREATE INDEX IF NOT EXISTS idx_messages_handled_date ON messages(handled_at, date_utc DESC);
CREATE INDEX IF NOT EXISTS idx_messages_received
    ON messages(julianday(COALESCE(date_utc, fetched_at)), id);
CREATE INDEX IF NOT EXISTS idx_class_latest
    ON classifications(message_pk, created_at DESC, id DESC);
"""

#: Columns added after v1. SQLite cannot add them inside CREATE TABLE IF NOT
#: EXISTS on a database that already exists, so they are applied separately.
_MIGRATIONS: list[tuple[str, str, str]] = [
    ("mail_replies", "original_message_id", "TEXT NOT NULL DEFAULT ''"),
    ("sourcing_check_activity", "confirmed_at", "TEXT"),
    ("sourcing_check_activity", "message_id", "TEXT"),
    ("bidders", "removed_at", "TEXT"),
    ("native_rows", "work_date", "TEXT"),
    ("native_tabs", "archived", "INTEGER NOT NULL DEFAULT 0"),
    ("sourcing_operations", "google_result", "TEXT"),
    ("bidders", "login_enabled", "INTEGER NOT NULL DEFAULT 0"),
    # Chicago date from which a bidder seat is paused; records and assignments stay.
    ("bidders", "disabled_at", "TEXT"),
    ("messages", "original_html", "TEXT"),
    ("messages", "calendar_data", "TEXT NOT NULL DEFAULT '[]'"),
    ("messages", "thread_id", "TEXT"),
    ("messages", "references_json", "TEXT NOT NULL DEFAULT '[]'"),
    ("messages", "interview_text", "TEXT"),
    ("accounts", "provider", "TEXT NOT NULL DEFAULT 'imap'"),
    ("messages", "provider_url", "TEXT"),
    ("messages", "handled_at", "TEXT"),
    ("messages", "web_notified", "INTEGER NOT NULL DEFAULT 0"),
    ("classifications", "retryable", "INTEGER NOT NULL DEFAULT 0"),
    ("runs", "fetch_seconds", "REAL DEFAULT 0"),
    ("runs", "classification_seconds", "REAL DEFAULT 0"),
    ("runs", "llm_requests", "INTEGER DEFAULT 0"),
    ("runs", "llm_timeouts", "INTEGER DEFAULT 0"),
    ("runs", "llm_busy_responses", "INTEGER DEFAULT 0"),
    ("runs", "llm_retries", "INTEGER DEFAULT 0"),
    ("bidder_payments", "revision", "INTEGER NOT NULL DEFAULT 0"),
    ("bidders", "pay_per_bid", "TEXT"),
    ("bidders", "visibility_revision", "INTEGER NOT NULL DEFAULT 0"),
    ("bidders", "payment_visible", "INTEGER NOT NULL DEFAULT 1"),
    ("bidders", "other_work_visible", "INTEGER NOT NULL DEFAULT 0"),
    ("bidders", "adjustment_percent", "TEXT NOT NULL DEFAULT '20'"),
    ("bidders", "wallet_network", "TEXT NOT NULL DEFAULT ''"),
    ("bidders", "wallet_address", "TEXT NOT NULL DEFAULT ''"),
    ("application_receipts", "company", "TEXT NOT NULL DEFAULT ''"),
    ("application_receipts", "role", "TEXT NOT NULL DEFAULT ''"),
    ("application_receipts", "job_refs", "TEXT NOT NULL DEFAULT '[]'"),
    ("interview_events", "interviewers", "TEXT NOT NULL DEFAULT '[]'"),
    ("interview_calendar_state", "interview_related", "INTEGER NOT NULL DEFAULT 0"),
    ("interview_calendar_state", "created_in_offerpath", "INTEGER NOT NULL DEFAULT 0"),
    # When a sourcing row first held a job; the 7-day work queue is measured from it.
    ("native_rows", "created_at", "REAL"),
    ("native_rows", "link_updated_at", "REAL"),
]


def _migrate(conn: sqlite3.Connection) -> None:
    for table, column, decl in _MIGRATIONS:
        existing = {r["name"] for r in conn.execute(f"PRAGMA table_info({table})")}
        if column not in existing:
            conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {decl}")
    # imap_tools reports an unparseable Date header as 1900-01-01 rather than
    # None. Such rows were being pruned as ancient and hidden from every date
    # window; an unknown date is NULL, which falls back to fetched_at.
    conn.execute("UPDATE messages SET date_utc = NULL WHERE date_utc < '1971'")


def _validate_schema_version(version, *, shared):
    if version > SCHEMA_VERSION:
        raise RuntimeError(f'Unsupported database schema {version} is newer than supported schema {SCHEMA_VERSION}; refusing to downgrade it.')
    if shared and version < SHARED_SCHEMA_MIN_VERSION:
        raise RuntimeError(f'Shared workers require a supported database schema ({SHARED_SCHEMA_MIN_VERSION} through {SCHEMA_VERSION}); found {version}. No automatic migration was performed.')


def connect(path: Path | None = None) -> sqlite3.Connection:
    """Open the database, bringing the schema up to date only when it is not.

    The console opens a connection per request, so the setup work here runs
    constantly. Everything below the ``user_version`` check — four CREATE TABLE
    statements, a PRAGMA table_info per migration, and the index script — is a
    no-op on an already-current database, so it is skipped entirely rather than
    re-issued on every open.
    """
    path = path or config.db_path()
    from .workspaces import current_workspace
    shared = current_workspace() is not None
    existing_shared = shared and Path(path).is_file()
    if existing_shared:
        # Every supported intermediate version must reach the serialized
        # upgrade below. Accepting only the baseline and current version
        # strands workspaces after a later additive schema update.
        with closing(sqlite3.connect(Path(path).resolve().as_uri()+'?mode=ro',uri=True)) as existing:
            version = existing.execute('PRAGMA user_version').fetchone()[0]
            _validate_schema_version(version,shared=True)
    from .maintenance import connect_database
    # Several worker processes write this file; SQLite's 5-second default gave up
    # ("database is locked") whenever another worker held a write a little longer.
    conn = connect_database(path, timeout=30)
    conn.row_factory = sqlite3.Row
    try:
        # Recheck the actual opened file, including non-shared connections.
        # A newer binary may have upgraded it after the read-only preflight.
        version=conn.execute('PRAGMA user_version').fetchone()[0]
        _validate_schema_version(version,shared=shared and (existing_shared or version!=0))
    except BaseException:
        conn.close()
        raise
    conn.execute("PRAGMA foreign_keys = ON")
    # WAL lets the console read while a check is writing, instead of the two
    # blocking each other; NORMAL trades an fsync per commit for one per
    # checkpoint, which is the right call for a cache that can always be
    # rebuilt by re-running a check.
    conn.execute("PRAGMA journal_mode = WAL")
    conn.execute("PRAGMA synchronous = NORMAL")
    conn.execute("PRAGMA temp_store = MEMORY")

    if conn.execute("PRAGMA user_version").fetchone()[0] != SCHEMA_VERSION:
        try:
            # Serialize upgrades across request threads and processes. Recheck
            # after acquiring the lock: another connection may have upgraded
            # the database while this one was waiting.
            conn.execute("BEGIN IMMEDIATE")
            version = conn.execute("PRAGMA user_version").fetchone()[0]
            _validate_schema_version(version,shared=shared and (existing_shared or version!=0))
            if version != SCHEMA_VERSION:
                from .sourcing_activity import SCHEMA as ACTIVITY_SCHEMA, initialize as initialize_activity
                from .mail_checkpoints import SCHEMA as CHECKPOINT_SCHEMA
                from .read_marking import SCHEMA as READ_SCHEMA
                from .payments import SCHEMA as PAYMENT_SCHEMA
                from .replies import SCHEMA as REPLY_SCHEMA
                from .outgoing import SCHEMA as OUTGOING_SCHEMA
                from .assistant import SCHEMA as ASSISTANT_SCHEMA
                from .followups import SCHEMA as FOLLOWUP_SCHEMA
                from .sourcing import SCHEMA as SOURCING_SCHEMA
                from .native_sourcing import SCHEMA as NATIVE_SCHEMA, migrate as migrate_native
                from .interview_processes import SCHEMA as PROCESS_SCHEMA
                from .interview_pipeline import SCHEMA as PIPELINE_SCHEMA
                from .pipeline_engine import SCHEMA as ENGINE_SCHEMA
                from .sourcing_postings import SCHEMA as POSTING_SCHEMA
                from .sourcing_fallbacks import SCHEMA as MATCH_EVIDENCE_SCHEMA
                from .account_profiles import SCHEMA as ACCOUNT_PROFILE_SCHEMA
                if version < 69:
                    # account_profiles briefly shipped with separate name/email/phone/...
                    # columns before it was redesigned to one free-form text column.
                    # Check the actual column shape rather than trusting the version a
                    # database already reports: some databases upgraded straight to 68
                    # while 67 and 68 briefly described different table shapes, so their
                    # stored user_version alone cannot be trusted to tell the two apart.
                    cols = {row[1] for row in conn.execute("PRAGMA table_info(account_profiles)").fetchall()}
                    if cols and "text" not in cols:
                        conn.execute("DROP TABLE IF EXISTS account_profiles")
                from .auto_bid_queue import SCHEMA as AUTO_BID_SCHEMA, install_triggers as install_auto_bid_triggers
                if version < 71:
                    # auto_bid_jobs gained a category column (one-page vs complex
                    # routing); add it to any table that predates that column.
                    cols = {row[1] for row in conn.execute("PRAGMA table_info(auto_bid_jobs)").fetchall()}
                    if cols and "category" not in cols:
                        conn.execute("ALTER TABLE auto_bid_jobs ADD COLUMN category TEXT NOT NULL DEFAULT 'one-page'")
                # executescript commits an existing transaction, so execute
                # these simple DDL statements individually to retain the lock.
                from .application_confirmation import SCHEMA as BROWSER_CONFIRMATION_SCHEMA
                for statement in (SCHEMA + READ_SCHEMA + CHECKPOINT_SCHEMA + ASSISTANT_SCHEMA + FOLLOWUP_SCHEMA + PAYMENT_SCHEMA + REPLY_SCHEMA + OUTGOING_SCHEMA + SOURCING_SCHEMA + NATIVE_SCHEMA + PROCESS_SCHEMA + PIPELINE_SCHEMA + ENGINE_SCHEMA + ACTIVITY_SCHEMA + POSTING_SCHEMA + MATCH_EVIDENCE_SCHEMA + ACCOUNT_PROFILE_SCHEMA + AUTO_BID_SCHEMA + BROWSER_CONFIRMATION_SCHEMA).split(";"):
                    if statement.strip():
                        conn.execute(statement)
                _migrate(conn)
                if version < 74:
                    from . import mail_threads
                    mail_threads.install(conn)
                for statement in INDEXES.split(";"):
                    if statement.strip():
                        conn.execute(statement)
                migrate_native(conn)
                install_auto_bid_triggers(conn)
                from .realtime.storage import initialize as initialize_realtime
                initialize_realtime(conn)
                initialize_activity(conn)
                conn.execute("CREATE INDEX IF NOT EXISTS idx_check_activity_confirmed ON sourcing_check_activity(confirmed_at,bidder_id)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_check_activity_confirmed_day ON sourcing_check_activity(julianday(confirmed_at),bidder_id)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_check_activity_message ON sourcing_check_activity(message_id)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_native_rows_date ON native_rows(work_date,tab_id)")
                conn.execute("CREATE INDEX IF NOT EXISTS idx_native_link_age ON native_rows(COALESCE(link_updated_at,created_at))")
                if version < 56:
                    from .confirmation_counts import job_references
                    conn.create_function('receipt_job_references',3,job_references,deterministic=True)
                    conn.execute("""UPDATE application_receipts AS r SET job_refs=(
                        SELECT receipt_job_references(substr(m.subject,1,2000),substr(m.body_text,1,16000),substr(m.original_html,1,64000))
                        FROM messages m WHERE m.account_id=r.account_id AND m.message_id=r.message_id)
                        WHERE r.category IN ('interview_invite','rejection') AND r.job_refs='[]'
                        AND EXISTS (SELECT 1 FROM messages m WHERE m.account_id=r.account_id AND m.message_id=r.message_id)""")
                if version < 61:
                    from . import calendar_colors
                    conn.execute(calendar_colors.SCHEMA)
                    conn.execute(calendar_colors.DEFAULT_SCHEMA)
                    calendar_colors.assign_defaults(conn)
                if version < 63:
                    conn.execute("""INSERT OR IGNORE INTO sourcing_pending_verification(account_id,generation)
                        SELECT DISTINCT t.account_id,1 FROM native_tabs t
                        WHERE t.archived=0 AND EXISTS (
                            SELECT 1 FROM application_receipts r
                            WHERE r.account_id=t.account_id AND r.category='application_ack'
                            AND julianday(r.received_at)>=julianday('now','-10 days'))""")
                if version < 77:
                    from .account_profiles import seed_reads
                    seed_reads(conn)
                conn.execute(f"PRAGMA user_version = {SCHEMA_VERSION}")
            conn.commit()
        except BaseException:
            conn.rollback()
            conn.close()
            raise
    return conn


class ReadDeadlineExpired(TimeoutError):
    """A time-bounded SQLite read exceeded its request budget."""


@contextmanager
def atomic_write(conn):
    """Reserve the writer before reading records that will be reconciled."""
    owns_transaction = not conn.in_transaction
    if owns_transaction:
        conn.execute("BEGIN IMMEDIATE")
    try:
        conn.execute("SAVEPOINT atomic_write")
        try:
            yield
        except BaseException:
            conn.execute("ROLLBACK TO atomic_write")
            conn.execute("RELEASE atomic_write")
            raise
        conn.execute("RELEASE atomic_write")
        if owns_transaction:
            conn.commit()
    except BaseException:
        if owns_transaction:
            conn.rollback()
        raise


def is_busy_error(error):
    if not isinstance(error, sqlite3.OperationalError):
        return False
    code = getattr(error, 'sqlite_errorcode', 0)
    return (code & 255) in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED) or str(error).lower() in (
        'database is locked', 'database table is locked')


@contextmanager
def session(path: Path | None = None, *, read_deadline: float | None = None) -> Iterator[sqlite3.Connection]:
    if read_deadline is not None and time.monotonic() >= read_deadline:
        raise ReadDeadlineExpired("Database read deadline expired.")
    conn = connect(path)
    try:
        if read_deadline is not None:
            remaining_ms = int((read_deadline - time.monotonic()) * 1000)
            if remaining_ms <= 0:
                raise ReadDeadlineExpired("Database read deadline expired.")
            conn.execute(f"PRAGMA busy_timeout = {min(5000, remaining_ms)}")
            conn.set_progress_handler(lambda: time.monotonic() >= read_deadline, 1000)
            try:
                yield conn
            except sqlite3.OperationalError as exc:
                if exc.sqlite_errorcode == sqlite3.SQLITE_INTERRUPT:
                    raise ReadDeadlineExpired("Database read deadline expired.") from exc
                raise
            finally:
                conn.set_progress_handler(None, 0)
        else:
            yield conn
        conn.commit()
    finally:
        conn.close()


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# --------------------------------------------------------------------------- accounts


def add_account(
    conn: sqlite3.Connection,
    *,
    label: str,
    email: str,
    imap_host: str = "",
    imap_port: int = 993,
    use_ssl: bool = True,
    folder: str = "INBOX",
    provider: str = "imap",
) -> int:
    from .calendar_colors import assign_defaults

    cur = conn.execute(
        "INSERT INTO accounts (id, label, email, provider, imap_host, imap_port, use_ssl,"
        " folder, created_at) VALUES ((SELECT COALESCE(MAX(id),0)+1 FROM ("
        "SELECT id FROM accounts UNION ALL SELECT account_id AS id FROM application_receipts "
        "UNION ALL SELECT account_id AS id FROM bidder_assignments)), ?, ?, ?, ?, ?, ?, ?, ?)",
        (label, email, provider, imap_host, imap_port, int(use_ssl), folder, _now()),
    )
    assign_defaults(conn)
    conn.commit()
    return int(cur.lastrowid)


def _row_to_account(row: sqlite3.Row) -> Account:
    keys = row.keys()
    return Account(
        id=row["id"],
        label=row["label"],
        email=row["email"],
        imap_host=row["imap_host"],
        imap_port=row["imap_port"],
        use_ssl=bool(row["use_ssl"]),
        folder=row["folder"],
        enabled=bool(row["enabled"]),
        provider=(row["provider"] if "provider" in keys else "imap") or "imap",
    )


def list_accounts(conn: sqlite3.Connection, only_enabled: bool = False) -> list[Account]:
    sql = "SELECT * FROM accounts"
    if only_enabled:
        sql += " WHERE enabled = 1"
    sql += " ORDER BY label"
    return [_row_to_account(r) for r in conn.execute(sql)]


def get_account(conn: sqlite3.Connection, label: str) -> Account | None:
    row = conn.execute("SELECT * FROM accounts WHERE label = ?", (label,)).fetchone()
    return _row_to_account(row) if row else None


def get_account_by_id(conn: sqlite3.Connection, account_id: int) -> Account | None:
    row = conn.execute("SELECT * FROM accounts WHERE id = ?", (account_id,)).fetchone()
    return _row_to_account(row) if row else None


def remove_account(conn: sqlite3.Connection, label: str) -> bool:
    from .payments import sync_receipts
    sync_receipts(conn)
    account = get_account(conn,label)
    if account:
        # JSON calendar links must not follow a reused account ID after deletion.
        for row in conn.execute("SELECT account_id,settings FROM agent_preferences").fetchall():
            settings=json.loads(row['settings'])
            linked=settings.get('calendar_account_ids',[])
            if account.id in linked:
                settings['calendar_account_ids']=[i for i in linked if i!=account.id]
                conn.execute("UPDATE agent_preferences SET settings=? WHERE account_id=?",(json.dumps(settings),row['account_id']))
    cur = conn.execute("DELETE FROM accounts WHERE label = ?", (label,))
    conn.commit()
    return cur.rowcount > 0


def set_account_enabled(conn: sqlite3.Connection, label: str, enabled: bool) -> bool:
    cur = conn.execute(
        "UPDATE accounts SET enabled = ? WHERE label = ?", (int(enabled), label)
    )
    conn.commit()
    return cur.rowcount > 0


# --------------------------------------------------------------------------- messages


_UPSERT_MESSAGE = """
        INSERT INTO messages
            (account_id, message_id, uid, folder, from_addr, from_name,
             subject, date_utc, body_text, snippet, provider_url, fetched_at,
             calendar_data, thread_id, references_json, interview_text, original_html)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(account_id, message_id) DO UPDATE SET
            uid = excluded.uid,
            calendar_data = excluded.calendar_data,
            thread_id = COALESCE(excluded.thread_id, messages.thread_id),
            references_json = CASE WHEN excluded.references_json='[]' THEN messages.references_json ELSE excluded.references_json END,
            interview_text = excluded.interview_text,
            original_html = COALESCE(excluded.original_html, messages.original_html),
            body_text = excluded.body_text,
            snippet = excluded.snippet,
            provider_url = COALESCE(excluded.provider_url, messages.provider_url)
        WHERE messages.uid IS NOT excluded.uid
           OR messages.calendar_data IS NOT excluded.calendar_data
           OR messages.thread_id IS NOT COALESCE(excluded.thread_id, messages.thread_id)
           OR messages.references_json IS NOT CASE WHEN excluded.references_json='[]' THEN messages.references_json ELSE excluded.references_json END
           OR messages.interview_text IS NOT excluded.interview_text
           OR messages.original_html IS NOT COALESCE(excluded.original_html, messages.original_html)
           OR messages.body_text IS NOT excluded.body_text
           OR messages.snippet IS NOT excluded.snippet
           OR messages.provider_url IS NOT COALESCE(excluded.provider_url, messages.provider_url)
"""


def upsert_message(conn: sqlite3.Connection, msg: NormalizedMessage) -> int:
    """Insert if new; return the primary key either way.

    ``handled_at`` is deliberately absent from the UPDATE clause: re-fetching or
    re-classifying a message must never resurrect something the user marked Done.
    """
    params = (
        msg.account_id,
        msg.message_id,
        msg.uid,
        msg.folder,
        msg.from_addr,
        msg.from_name,
        msg.subject,
        msg.date_utc.isoformat() if msg.date_utc else None,
        msg.body,
        msg.snippet,
        msg.provider_url,
        _now(),
        json.dumps(msg.calendar_data),
        msg.thread_id,
        json.dumps(msg.references),
        msg.interview_text,
        msg.original_html,
    )
    if _HAS_RETURNING:
        # No row comes back when an already saved message is unchanged.
        row = conn.execute(_UPSERT_MESSAGE + " RETURNING id", params).fetchone()
        if row is not None:
            return int(row["id"])
    else:
        conn.execute(_UPSERT_MESSAGE, params)
    row = conn.execute(
        "SELECT id FROM messages WHERE account_id = ? AND message_id = ?",
        (msg.account_id, msg.message_id),
    ).fetchone()
    return int(row["id"])


def mark_notified(conn: sqlite3.Connection, pks: list[int]) -> None:
    if not pks:
        return
    conn.executemany(
        "UPDATE messages SET notified = 1 WHERE id = ?", [(pk,) for pk in pks]
    )
    conn.commit()


def pending_notifications(
    conn: sqlite3.Connection,
    categories: list[str],
    *,
    limit: int = 20,
    since_iso: str | None = None,
) -> list[sqlite3.Row]:
    """Urgent, unhandled mail the browser has not announced yet.

    ``since_iso`` keeps an alert from pointing at mail the queue's own date
    window would not show.
    """
    if not categories:
        return []
    sql = (
        """
        SELECT m.id AS pk, m.subject, m.message_id, m.provider_url,
               a.provider, a.imap_host, a.email AS account_email, c.category, c.company, c.role, c.summary, c.deadline
        FROM messages m
        JOIN accounts a ON a.id = m.account_id
        """
        + LATEST_CLASSIFICATION
        + f"""
        WHERE m.handled_at IS NULL
          AND m.web_notified = 0
          AND c.category IN ({','.join('?' * len(categories))})
        {"AND COALESCE(m.date_utc, m.fetched_at) >= ?" if since_iso else ""}
        ORDER BY COALESCE(m.date_utc, m.fetched_at) DESC
        LIMIT ?
    """
    )
    params = [*categories, *([since_iso] if since_iso else []), limit]
    return list(conn.execute(sql, params))


def mark_announced(conn: sqlite3.Connection, pks: list[int]) -> None:
    if not pks:
        return
    conn.executemany(
        "UPDATE messages SET web_notified = 1 WHERE id = ?", [(pk,) for pk in pks]
    )
    conn.commit()


def _handled_now(conn: sqlite3.Connection) -> str:
    """Order local completion actions even on coarse or adjusted system clocks.

    Call only after acquiring the write transaction so concurrent actions cannot
    reserve timestamps out of commit order.
    """
    stamp = _now()
    latest = conn.execute("SELECT handled_at FROM messages WHERE handled_at IS NOT NULL ORDER BY handled_at DESC LIMIT 1").fetchone()
    if latest:
        try:
            previous = datetime.fromisoformat(latest[0])
            current = datetime.fromisoformat(stamp)
            previous = previous.replace(tzinfo=previous.tzinfo or timezone.utc)
            current = current.replace(tzinfo=current.tzinfo or timezone.utc)
            if previous >= current:
                return (previous.astimezone(timezone.utc) + timedelta(microseconds=1)).isoformat()
        except (ValueError, TypeError, OverflowError):
            pass  # Older malformed local timestamps must not prevent Done.
    return stamp


def set_handled(conn: sqlite3.Connection, pk: int, handled: bool) -> bool:
    """Mark Done / restore. Local only — no provider mailbox is touched."""
    # A later single-message action supersedes its membership in a bulk Undo.
    conn.execute("DELETE FROM queue_clear_members WHERE message_pk=?", (pk,))
    cur = conn.execute(
        "UPDATE messages SET handled_at = ? WHERE id = ?",
        (_handled_now(conn) if handled else None, pk),
    )
    conn.commit()
    return cur.rowcount > 0


def get_message(conn: sqlite3.Connection, pk: int) -> sqlite3.Row | None:
    return conn.execute("SELECT * FROM messages WHERE id = ?", (pk,)).fetchone()


def get_message_body(conn: sqlite3.Connection, pk: int) -> str | None:
    """The stored body on its own. ``None`` means no such message."""
    row = conn.execute("SELECT body_text FROM messages WHERE id = ?", (pk,)).fetchone()
    return None if row is None else (row["body_text"] or "")


def prune_messages(conn: sqlite3.Connection, *, before_iso: str, protect_fetched_since: str | None = None) -> int:
    """Delete stored mail older than ``before_iso``. Returns how many went.

    Local only, like every other write here: this empties rows out of
    mail-check's own database and never touches a provider mailbox, so a pruned
    message is still sitting in Gmail or Outlook, still unread.

    Classifications go with it — the foreign key declares ON DELETE CASCADE and
    ``connect()`` turns foreign keys on, which SQLite does not do by itself.

    Mail with no Date header ages out on when it was fetched instead, so a
    missing header cannot buy a message an indefinite stay. Both columns hold
    UTC ISO strings (``date_utc`` naive, ``fetched_at`` with an offset), which
    order correctly as text at the precision a cutoff needs — the same
    comparison every query in this module already makes against a cutoff.
    """
    from .payments import sync_receipts
    sync_receipts(conn)
    sql = "DELETE FROM messages WHERE COALESCE(date_utc, fetched_at) < ?"
    params = [before_iso]
    if protect_fetched_since is not None:
        # Sender Date headers can predate arrival by months. During incremental
        # overlap, recently downloaded rows must not lose their local Done state.
        sql += " AND fetched_at < ?"
        params.append(protect_fetched_since)
    cur = conn.execute(sql, params)
    conn.commit()
    return cur.rowcount


# -------------------------------------------------------------------- classifications


def get_cached(
    conn: sqlite3.Connection, message_pk: int, prompt_version: str | None
) -> Classification | None:
    """The latest result under this prompt version, whichever model produced it.

    The model is whatever Ollama happens to have loaded, so it changes without
    the user doing anything; a per-model cache would re-classify every stored
    message each time it did.
    """
    # None preserves the latest stored label across prompt upgrades. Explicit
    # reclassification remains a separate user action.
    version_filter = " AND prompt_version = ?" if prompt_version is not None else ""
    params = (message_pk, prompt_version) if prompt_version is not None else (message_pk,)
    row = conn.execute(
        "SELECT * FROM classifications WHERE message_pk = ?" + version_filter
        + " ORDER BY created_at DESC, id DESC LIMIT 1", params,
    ).fetchone()
    if not row:
        return None
    if row["retryable"]:
        return None
    return Classification(
        category=row["category"],
        confidence=row["confidence"] or 0.0,
        company=row["company"],
        role=row["role"],
        deadline=row["deadline"],
        action_required=bool(row["action_required"]),
        summary=row["summary"] or "",
        source=row["source"],
        retryable=bool(row["retryable"]),
    )


def last_llm_model(conn: sqlite3.Connection) -> str:
    """The model that most recently classified mail, or "" if none ever has.

    The fallback when Ollama has nothing loaded — typically because its
    keep-alive expired between checks — so the run reloads it instead of failing.
    """
    row = conn.execute(
        "SELECT model FROM classifications WHERE source = 'llm' AND retryable = 0"
        " AND category != 'unclassified' AND model != ''"
        " ORDER BY created_at DESC, id DESC LIMIT 1"
    ).fetchone()
    return row["model"] if row else ""


def save_classification(
    conn: sqlite3.Connection,
    message_pk: int,
    result: Classification,
    model: str,
    prompt_version: str,
    *,
    commit: bool = True,
) -> None:
    """Store a result, overwriting any previous one for the same model+version.

    ``commit=False`` is for the pipeline's write loop, which saves one row per
    classified message and would otherwise force a separate transaction — and,
    under the old ``synchronous=FULL``, a separate fsync — for every single
    email. It commits once when the loop is done instead.
    """
    conn.execute(
        """
        INSERT INTO classifications
            (message_pk, category, confidence, company, role, deadline,
             action_required, summary, model, prompt_version, source, retryable, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_pk, model, prompt_version) DO UPDATE SET
            category = excluded.category,
            confidence = excluded.confidence,
            company = excluded.company,
            role = excluded.role,
            deadline = excluded.deadline,
            action_required = excluded.action_required,
            summary = excluded.summary,
            source = excluded.source,
            retryable = excluded.retryable,
            created_at = excluded.created_at
        """,
        (
            message_pk,
            result.category,
            result.confidence,
            result.company,
            result.role,
            result.deadline,
            int(result.action_required),
            result.summary,
            model,
            prompt_version,
            result.source,
            int(result.retryable),
            _now(),
        ),
    )
    from .payments import sync_receipts
    sync_receipts(conn, message_pk)
    if result.category == 'application_ack':
        from .application_confirmation import enrolled, match_email
        message = conn.execute("""SELECT account_id,message_id,subject,substr(body_text,1,16000) AS body,
            substr(original_html,1,64000) AS html FROM messages WHERE id=?""", (message_pk,)).fetchone()
        if message and enrolled(message["account_id"]):
            match_email(conn, message["account_id"], message["message_id"],
                        " ".join(message[field] or "" for field in ("subject", "body", "html")))
        conn.execute("""INSERT INTO sourcing_pending_verification(account_id, generation)
            SELECT account_id, 1 FROM messages WHERE id=?
            ON CONFLICT(account_id) DO UPDATE SET generation=generation+1""", (message_pk,))
    if commit:
        conn.commit()


# ------------------------------------------------------------------------------ runs


def start_run(conn: sqlite3.Connection) -> int:
    cur = conn.execute("INSERT INTO runs (started_at) VALUES (?)", (_now(),))
    conn.commit()
    return int(cur.lastrowid)


def finish_run(
    conn: sqlite3.Connection,
    run_id: int,
    *,
    accounts_checked: int,
    fetched: int,
    classified: int,
    from_cache: int,
    errors: list[str],
    fetch_seconds: float = 0.0,
    classification_seconds: float = 0.0,
    llm_requests: int = 0,
    llm_timeouts: int = 0,
    llm_busy_responses: int = 0,
    llm_retries: int = 0,
) -> None:
    conn.execute(
        "UPDATE runs SET finished_at = ?, accounts_checked = ?, fetched = ?,"
        " classified = ?, from_cache = ?, errors = ?, fetch_seconds = ?,"
        " classification_seconds = ?, llm_requests = ?, llm_timeouts = ?,"
        " llm_busy_responses = ?, llm_retries = ? WHERE id = ?",
        (
            _now(),
            accounts_checked,
            fetched,
            classified,
            from_cache,
            "\n".join(errors) or None,
            fetch_seconds,
            classification_seconds,
            llm_requests,
            llm_timeouts,
            llm_busy_responses,
            llm_retries,
            run_id,
        ),
    )
    conn.commit()


def last_run(conn: sqlite3.Connection) -> sqlite3.Row | None:
    return conn.execute(
        "SELECT * FROM runs WHERE finished_at IS NOT NULL ORDER BY id DESC LIMIT 1"
    ).fetchone()


# ----------------------------------------------------------------------- reporting

#: Joins each message to its most recent classification, and nothing else.
#:
#: The join predicate is on ``c.id`` — the primary key — rather than on
#: ``c.message_pk`` with the newest-row test moved into the WHERE clause. Both
#: forms return the same rows, but the latter makes SQLite produce every
#: classification a message ever had and then throw away all but one of them,
#: which is O(revisions) rows discarded per message. Matching the primary key
#: directly means the subquery (covered by ``idx_class_latest``) resolves to a
#: single id and the join is one row lookup.
#: When a message counts as having arrived: its Date header, or the time it was
#: fetched when the header is missing or unparseable. Every date window uses
#: this, so undated mail is neither hidden nor immortal.
RECEIVED = "COALESCE(m.date_utc, m.fetched_at)"

LATEST_CLASSIFICATION = """
        JOIN classifications c ON c.id = (
            SELECT id FROM classifications
            WHERE message_pk = m.id ORDER BY created_at DESC, id DESC LIMIT 1
        )
"""


def bidder_info_scope(bidder_id):
    """Bidder inbox access follows current account assignments, never client filters."""
    from .payments import today
    day=today().isoformat()
    return (""" AND a.enabled=1 AND EXISTS (
        SELECT 1 FROM bidder_assignments ba JOIN bidders b ON b.id=ba.bidder_id
        WHERE ba.bidder_id=? AND b.removed_at IS NULL AND ba.account_id=m.account_id
        AND ba.start_date<=? AND (ba.end_date IS NULL OR ba.end_date>=?))""",[bidder_id,day,day])


def latest_bidder_mail_after(conn, bidder_id: int, after: str, after_id: int):
    scope, values = bidder_info_scope(bidder_id)
    return conn.execute(
        """SELECT m.id, m.fetched_at
        FROM messages m JOIN accounts a ON a.id=m.account_id
        WHERE (m.fetched_at,m.id) > (?,?)""" + scope +
        " ORDER BY m.fetched_at DESC,m.id DESC LIMIT 1",
        [after, after_id, *values],
    ).fetchone()


def category_counts(
    conn: sqlite3.Connection,
    *,
    since_iso: str | None = None,
    account_label: str | None = None,
    handled: bool | None = None,
    search: str | None = None,
    bidder_id: int | None = None,
) -> dict[str, int]:
    """Counts per category over the latest classification of each message."""
    sql = (
        """
        SELECT c.category AS category, COUNT(*) AS n
        FROM messages m
        JOIN accounts a ON a.id = m.account_id
        """
        + LATEST_CLASSIFICATION
        + " WHERE 1 = 1"
    )
    params: list = []
    if bidder_id is not None:
        scope, values = bidder_info_scope(bidder_id)
        sql += scope
        params.extend(values)
    search_sql, search_params = mail_search.predicate(conn, search)
    sql += search_sql
    params.extend(search_params)
    if since_iso:
        sql += f" AND julianday({RECEIVED}) >= julianday(?)"
        params.append(since_iso)
    if account_label:
        sql += " AND a.label = ?"
        params.append(account_label)
    if handled is True:
        sql += " AND m.handled_at IS NOT NULL"
    elif handled is False:
        sql += " AND m.handled_at IS NULL"
    sql += " GROUP BY c.category"
    return {r["category"]: r["n"] for r in conn.execute(sql, params)}


APPLICATION_MATCHED_SQL = """(c.category='application_ack' AND EXISTS (
    SELECT 1 FROM sourcing_check_activity e
    JOIN native_rows r ON r.id=e.row_id
    JOIN native_tabs t ON t.id=r.tab_id AND t.account_id=m.account_id
    JOIN native_books b ON b.id=t.book_id
    JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL
    JOIN native_columns hc ON hc.tab_id=t.id AND hc.kind='check'
    JOIN native_cells checked ON checked.row_id=r.id AND checked.column_id=hc.id AND checked.value='true'
    JOIN native_columns lc ON lc.tab_id=t.id AND lc.kind='link'
    JOIN native_cells link ON link.row_id=r.id AND link.column_id=lc.id AND trim(link.value)!=''
    WHERE e.message_id=m.message_id AND e.account_id=m.account_id AND e.confirmed_at IS NOT NULL
)) AS application_matched"""


def query_triaged(
    conn: sqlite3.Connection,
    *,
    categories: list[str] | None = None,
    account_label: str | None = None,
    since_iso: str | None = None,
    handled: bool | None = None,
    limit: int = 500,
    search: str | None = None,
    bidder_id: int | None = None,
) -> list[sqlite3.Row]:
    """Latest classification per message, joined with the message and account.

    ``handled`` filters on the local Done state: False = still in the queue,
    True = completed, None = both.
    """
    # ``body_text`` is deliberately not selected: full email bodies for every row
    # dominate both this result set and the HTML built from it, and the console
    # only ever shows one at a time, on demand — see get_triaged() and the
    # /api/messages/{pk}/reader fragment it feeds.
    sql = (
        """
        SELECT m.id AS pk, m.message_id, m.subject, m.from_addr, m.from_name,
               m.date_utc, m.snippet, m.provider_url, m.handled_at,
               a.label AS account_label, a.email AS account_email, a.provider, a.imap_host,
               c.category, c.confidence, c.company, c.role, c.deadline,
               c.action_required, c.summary, c.source, c.retryable, c.created_at,
        """ + APPLICATION_MATCHED_SQL + """
        FROM messages m
        JOIN accounts a ON a.id = m.account_id
        """
        + LATEST_CLASSIFICATION
        + " WHERE 1 = 1"
    )
    params: list = []
    if bidder_id is not None:
        scope, values = bidder_info_scope(bidder_id)
        sql += scope
        params.extend(values)
    search_sql, search_params = mail_search.predicate(conn, search)
    sql += search_sql
    params.extend(search_params)
    if categories:
        sql += f" AND c.category IN ({','.join('?' * len(categories))})"
        params += categories
    if account_label:
        sql += " AND a.label = ?"
        params.append(account_label)
    if since_iso:
        sql += f" AND julianday({RECEIVED}) >= julianday(?)"
        params.append(since_iso)
    if handled is True:
        sql += " AND m.handled_at IS NOT NULL"
    elif handled is False:
        sql += " AND m.handled_at IS NULL"
    # Completed reads best most-recently-finished first; everything else by date.
    # The bidder Inbox is one timeline: always newest received first.
    sql += f" ORDER BY m.handled_at DESC, {RECEIVED} DESC LIMIT ?" if handled and bidder_id is None and not search else \
           f" ORDER BY {RECEIVED} DESC, m.id DESC LIMIT ?"
    params.append(limit)
    return list(conn.execute(sql, params))


def last_handled(conn: sqlite3.Connection) -> sqlite3.Row | None:
    """The message marked Done most recently, if any.

    Backs the console's Ctrl+Z once the page has no history of its own: a
    finished check reloads the page, and undo should not quietly stop meaning
    anything because the tab was rebuilt underneath the reader.
    """
    return conn.execute(
        """
        SELECT id AS pk, subject, handled_at
        FROM messages
        WHERE handled_at IS NOT NULL
        ORDER BY handled_at DESC, id DESC
        LIMIT 1
        """
    ).fetchone()


def get_triaged(conn: sqlite3.Connection, pk: int) -> sqlite3.Row | None:
    """One message with its latest classification, body included.

    The list query deliberately leaves ``body_text`` out, because 500 full
    bodies are most of a page's weight. This is the other half of that trade:
    the reader asks for one message at a time and gets everything it needs to
    render in a single round trip.
    """
    return conn.execute(
        """
        SELECT m.id AS pk, m.account_id, m.message_id, m.subject, m.from_addr, m.from_name,
               m.date_utc, m.fetched_at, m.snippet, m.body_text, m.original_html, m.provider_url, m.handled_at,
               a.label AS account_label, a.email AS account_email, a.provider, a.imap_host,
               c.category, c.confidence, c.company, c.role, c.deadline,
               c.action_required, c.summary, c.source, c.retryable, c.created_at,
        """ + APPLICATION_MATCHED_SQL + """
        FROM messages m
        JOIN accounts a ON a.id = m.account_id
        """
        + LATEST_CLASSIFICATION
        + " WHERE m.id = ?",
        (pk,),
    ).fetchone()


def triage_counts(
    conn: sqlite3.Connection,
    *,
    since_iso: str | None = None,
    account_label: str | None = None,
    search: str | None = None,
    bidder_id: int | None = None,
    handled: bool | None = None,
    after_pk: int | None = None,
) -> tuple[dict[str, int], dict[str, int]]:
    """Headline numbers for the action queue: actionable, informational, done.

    "Actionable" matches exactly what the queue view itself shows — including
    ``unclassified`` mail, which needs a manual look precisely because
    automatic classification failed on it and it must never go unseen.
    """
    from .taxonomy import is_queue_category

    # One pass grouped by (category, done) rather than two full passes over the
    # same join — every page render needs all three numbers at once.
    sql = (
        """
        SELECT c.category AS category,
               m.handled_at IS NOT NULL AS done,
               COUNT(*) AS n
        FROM messages m
        JOIN accounts a ON a.id = m.account_id
        """
        + LATEST_CLASSIFICATION
        + " WHERE 1 = 1"
    )
    params: list = []
    if bidder_id is not None:
        scope, values = bidder_info_scope(bidder_id)
        sql += scope
        params.extend(values)
    search_sql, search_params = mail_search.predicate(conn, search)
    sql += search_sql
    params.extend(search_params)
    if since_iso:
        sql += f" AND julianday({RECEIVED}) >= julianday(?)"
        params.append(since_iso)
    if account_label:
        sql += " AND a.label = ?"
        params.append(account_label)
    if after_pk is not None:
        # Messages stored after the newest one a person has already seen.
        sql += " AND m.id > ?"
        params.append(after_pk)
    sql += " GROUP BY c.category, done"

    categories: dict[str, int] = {}
    actionable = informational = done = 0
    for row in conn.execute(sql, params):
        category = row["category"]
        if handled is None or bool(row["done"]) == handled:
            categories[category] = categories.get(category, 0) + row["n"]
        if row["done"]:
            done += row["n"]
        elif bidder_id is not None or is_queue_category(category):
            actionable += row["n"]
        else:
            informational += row["n"]
    return categories, {"actionable": actionable, "informational": informational, "done": done}


def queue_counts(
    conn: sqlite3.Connection,
    *,
    since_iso: str | None = None,
    account_label: str | None = None,
    search: str | None = None,
    after_pk: int | None = None,
) -> dict[str, int]:
    _, summary = triage_counts(conn, since_iso=since_iso, account_label=account_label, search=search, after_pk=after_pk)
    return summary


def latest_message_pk(conn: sqlite3.Connection) -> int:
    """The newest stored message id; ids only grow, so it marks "seen up to here"."""
    return int(conn.execute("SELECT COALESCE(MAX(id), 0) FROM messages").fetchone()[0])


def messages_in_categories(
    conn: sqlite3.Connection,
    categories: list[str],
    *,
    pks: list[int] | None = None,
    account_label: str | None = None,
    since_iso: str | None = None,
    limit: int = 200,
) -> list[sqlite3.Row]:
    """Full message rows (bodies included) whose *latest* classification is one
    of ``categories`` — what a re-classification run needs as its input.

    Nothing is re-fetched from the mail provider: the cleaned body captured on
    the original run is still in the database, so a retry costs one LLM call and
    no mailbox traffic at all.
    """
    if not categories:
        return []
    sql = (
        """
        SELECT m.id AS pk, m.account_id, m.message_id, m.uid, m.folder,
               m.from_addr, m.from_name, m.subject, m.date_utc, m.body_text,
               m.provider_url, a.label AS account_label,
               c.retryable AS retryable
        FROM messages m
        JOIN accounts a ON a.id = m.account_id
        """
        + LATEST_CLASSIFICATION
        + f" WHERE c.category IN ({','.join('?' * len(categories))})"
    )
    params: list = [*categories]
    if pks:
        sql += f" AND m.id IN ({','.join('?' * len(pks))})"
        params += pks
    if account_label:
        sql += " AND a.label = ?"
        params.append(account_label)
    if since_iso:
        sql += f" AND julianday({RECEIVED}) >= julianday(?)"
        params.append(since_iso)
    sql += f" ORDER BY {RECEIVED} DESC LIMIT ?"
    params.append(limit)
    return list(conn.execute(sql, params))
