"""Board sync lifecycle: durable leases, adaptive scheduling, change detection, and close/reopen.

Invariants:
- A board is synced only while this worker holds an unexpired lease, and results are written only
  if the lease is still held (fencing), so overlapping syncs of one board cannot both commit.
- Unchanged postings (same content hash) only have last_seen_at refreshed.
- A job is closed only after `close_after_misses` consecutive *complete* snapshots omit it.
  Incomplete or suspiciously empty snapshots never count toward closing.
- A closed job that reappears is reopened (reopened_at), keeping its first_seen_at.
- Jobs found on a board's first successful sync are flagged initial_import, so they are not
  presented as newly discovered.
"""

from __future__ import annotations

import asyncio
import logging
import random
import sqlite3
import time
from dataclasses import dataclass, asdict

from .boards import BoardRef
from .config import Settings
from .providers import ProviderError, Snapshot, fetch_snapshot

log = logging.getLogger(__name__)
SUSPICIOUS_EMPTY_THRESHOLD = 3
NOT_FOUND_INVALID_AFTER = 3


@dataclass
class SyncStats:
    outcome: str = "ok"
    complete: bool = False
    fetched: int = 0
    inserted: int = 0
    updated: int = 0
    unchanged: int = 0
    closed: int = 0
    reopened: int = 0
    note: str = ""


def jittered(seconds: float, jitter: float, rng: random.Random | None = None) -> float:
    rng = rng or random
    return max(1.0, seconds * (1 + rng.uniform(-jitter, jitter)))


def activity_interval(conn: sqlite3.Connection, board_pk: int, now: float, settings: Settings) -> float:
    """Busy boards are checked often; quiet boards less; dormant boards rarely."""
    new_week = conn.execute(
        "SELECT COUNT(*) FROM jobs WHERE board_pk=? AND initial_import=0 AND first_seen_at>?",
        (board_pk, now - 7 * 86400)).fetchone()[0]
    last_change = conn.execute("SELECT last_change_at FROM boards WHERE id=?", (board_pk,)).fetchone()[0]
    if new_week >= 10:
        interval = 15 * 60
    elif new_week >= 3:
        interval = 30 * 60
    elif new_week >= 1:
        interval = 3600
    elif last_change and now - last_change < 30 * 86400:
        interval = 3 * 3600
    else:
        interval = 12 * 3600
    return float(min(settings.max_interval, max(settings.min_interval, interval)))


def failure_backoff(failures: int, settings: Settings, retry_after: float | None = None) -> float:
    base = max(settings.min_interval, 15 * 60)
    backoff = min(settings.max_backoff, base * (2 ** max(0, failures - 1)))
    if retry_after:
        backoff = max(backoff, min(retry_after, settings.max_backoff))
    return backoff


def blocked_providers(conn: sqlite3.Connection, now: float) -> set[str]:
    return {row[0] for row in conn.execute("SELECT provider FROM provider_limits WHERE blocked_until>?", (now,))}


def claim_due_boards(conn: sqlite3.Connection, worker_id: str, now: float, limit: int, settings: Settings) -> list[sqlite3.Row]:
    if limit <= 0:
        return []
    blocked = blocked_providers(conn, now)
    rows = conn.execute(
        """SELECT id FROM boards WHERE status='active' AND next_sync_at<=?
           AND (lease_owner IS NULL OR lease_expires_at<?)
           AND EXISTS (SELECT 1 FROM workspace_boards w WHERE w.board_pk=boards.id)
           ORDER BY next_sync_at LIMIT ?""", (now, now, limit * 3)).fetchall()
    claimed: list[sqlite3.Row] = []
    for row in rows:
        if len(claimed) >= limit:
            break
        board = conn.execute("SELECT provider FROM boards WHERE id=?", (row["id"],)).fetchone()
        if board is None or board["provider"] in blocked:
            continue
        cur = conn.execute(
            "UPDATE boards SET lease_owner=?, lease_expires_at=? WHERE id=? AND (lease_owner IS NULL OR lease_expires_at<?)",
            (worker_id, now + settings.lease_seconds, row["id"], now))
        if cur.rowcount == 1:
            claimed.append(conn.execute("SELECT * FROM boards WHERE id=?", (row["id"],)).fetchone())
    return claimed


def _holds_lease(conn: sqlite3.Connection, board_pk: int, worker_id: str, now: float) -> bool:
    row = conn.execute("SELECT lease_owner, lease_expires_at FROM boards WHERE id=?", (board_pk,)).fetchone()
    return bool(row and row["lease_owner"] == worker_id and (row["lease_expires_at"] or 0) > now)


def release_lease(conn: sqlite3.Connection, board_pk: int, worker_id: str) -> None:
    conn.execute("UPDATE boards SET lease_owner=NULL, lease_expires_at=NULL WHERE id=? AND lease_owner=?", (board_pk, worker_id))


_JOB_FIELDS = ("title", "company", "location", "workplace", "employment_type", "department", "job_url", "apply_url",
               "description_html", "compensation", "published_at", "source_updated_at")


def apply_snapshot(conn: sqlite3.Connection, board: sqlite3.Row, worker_id: str, snapshot: Snapshot,
                   now: float, settings: Settings, *, http_status: int = 200, started_at: float | None = None,
                   rng: random.Random | None = None) -> SyncStats:
    stats = SyncStats(fetched=len(snapshot.postings))
    conn.execute("BEGIN IMMEDIATE")
    try:
        if not _holds_lease(conn, board["id"], worker_id, now):
            conn.execute("ROLLBACK")
            return SyncStats(outcome="lease_lost", note="Another worker took over this board; results discarded.")
        first_sync = board["last_success_at"] is None
        existing = {row["external_id"]: row for row in conn.execute(
            "SELECT id, external_id, content_hash, status, missing_count FROM jobs WHERE board_pk=?", (board["id"],))}
        seen_ids: set[str] = set()
        unchanged_ids: list[int] = []
        for posting in snapshot.postings:
            if posting.external_id in seen_ids:
                continue
            seen_ids.add(posting.external_id)
            digest = posting.content_hash()
            values = [getattr(posting, name) for name in _JOB_FIELDS]
            row = existing.get(posting.external_id)
            if row is None:
                conn.execute(
                    f"""INSERT INTO jobs(board_pk, external_id, {', '.join(_JOB_FIELDS)}, first_seen_at, last_seen_at,
                        initial_import, status, missing_count, content_hash, updated_at)
                        VALUES(?, ?, {', '.join('?' * len(_JOB_FIELDS))}, ?, ?, ?, 'open', 0, ?, ?)""",
                    (board["id"], posting.external_id, *values, now, now, 1 if first_sync else 0, digest, now))
                stats.inserted += 1
                continue
            reopening = row["status"] == "closed"
            if reopening or row["content_hash"] != digest:
                assignments = ", ".join(f"{name}=?" for name in _JOB_FIELDS)
                conn.execute(
                    f"""UPDATE jobs SET {assignments}, content_hash=?, last_seen_at=?, missing_count=0, updated_at=?,
                        status='open', closed_at=CASE WHEN ? THEN NULL ELSE closed_at END,
                        reopened_at=CASE WHEN ? THEN ? ELSE reopened_at END WHERE id=?""",
                    (*values, digest, now, now, reopening, reopening, now, row["id"]))
                if reopening:
                    stats.reopened += 1
                else:
                    stats.updated += 1
            else:
                unchanged_ids.append(row["id"])
        stats.unchanged = len(unchanged_ids)
        for start in range(0, len(unchanged_ids), 500):
            chunk = unchanged_ids[start:start + 500]
            conn.execute(f"UPDATE jobs SET last_seen_at=?, missing_count=0 WHERE id IN ({','.join('?' * len(chunk))})", (now, *chunk))

        open_missing = [row for key, row in existing.items() if key not in seen_ids and row["status"] == "open"]
        previously_open = sum(1 for row in existing.values() if row["status"] == "open")
        suspicious_empty = not snapshot.postings and previously_open >= SUSPICIOUS_EMPTY_THRESHOLD
        stats.complete = snapshot.complete and not suspicious_empty
        if suspicious_empty:
            stats.note = f"The board returned no jobs after listing {previously_open}; treated as incomplete."
        elif not snapshot.complete:
            stats.note = snapshot.reason
        if stats.complete:
            for row in open_missing:
                misses = row["missing_count"] + 1
                if misses >= settings.close_after_misses:
                    conn.execute("UPDATE jobs SET status='closed', closed_at=?, missing_count=?, updated_at=? WHERE id=?",
                                 (now, misses, now, row["id"]))
                    stats.closed += 1
                else:
                    conn.execute("UPDATE jobs SET missing_count=? WHERE id=?", (misses, row["id"]))
        changed = stats.inserted + stats.updated + stats.closed + stats.reopened > 0
        if changed and not first_sync:
            conn.execute("UPDATE boards SET last_change_at=? WHERE id=?", (now, board["id"]))
        elif first_sync:
            conn.execute("UPDATE boards SET last_change_at=COALESCE(last_change_at, ?) WHERE id=?", (now, board["id"]))
        interval = activity_interval(conn, board["id"], now, settings)
        open_jobs = conn.execute("SELECT COUNT(*) FROM jobs WHERE board_pk=? AND status='open'", (board["id"],)).fetchone()[0]
        conn.execute(
            """UPDATE boards SET last_attempt_at=?, last_success_at=?, consecutive_failures=0, not_found_count=0,
               last_error=?, last_error_at=CASE WHEN ? IS NULL THEN last_error_at ELSE ? END, last_http_status=?,
               interval_seconds=?, next_sync_at=?, open_jobs=?, snapshot_count=snapshot_count+1,
               company_name=COALESCE(NULLIF(company_name,''), NULLIF(?, '')), lease_owner=NULL, lease_expires_at=NULL
               WHERE id=?""",
            (now, now, None if stats.complete else stats.note, None if stats.complete else 1, now, http_status,
             interval, now + jittered(interval, settings.jitter, rng), open_jobs, snapshot.company_name, board["id"]))
        _record_run(conn, board["id"], started_at or now, now, stats, http_status, None)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    return stats


def record_failure(conn: sqlite3.Connection, board: sqlite3.Row, worker_id: str, error: ProviderError | Exception,
                   now: float, settings: Settings, *, started_at: float | None = None, rng: random.Random | None = None) -> SyncStats:
    status = getattr(error, "status", None)
    retry_after = getattr(error, "retry_after", None)
    not_found = getattr(error, "not_found", False)
    message = str(error)[:500] or type(error).__name__
    stats = SyncStats(outcome="not_found" if not_found else "error", note=message)
    conn.execute("BEGIN IMMEDIATE")
    try:
        if not _holds_lease(conn, board["id"], worker_id, now):
            conn.execute("ROLLBACK")
            return SyncStats(outcome="lease_lost")
        failures = board["consecutive_failures"] + 1
        not_found_count = board["not_found_count"] + 1 if not_found else 0
        delay = failure_backoff(failures, settings, retry_after)
        new_status = "invalid" if not_found_count >= NOT_FOUND_INVALID_AFTER else board["status"]
        conn.execute(
            """UPDATE boards SET last_attempt_at=?, last_error=?, last_error_at=?, last_http_status=?, consecutive_failures=?,
               not_found_count=?, status=?, next_sync_at=?, lease_owner=NULL, lease_expires_at=NULL WHERE id=?""",
            (now, message, now, status, failures, not_found_count, new_status,
             now + max(jittered(delay, settings.jitter, rng), retry_after or 0), board["id"]))
        if status == 429:
            conn.execute(
                "INSERT INTO provider_limits(provider, blocked_until) VALUES(?, ?) ON CONFLICT(provider) DO UPDATE SET blocked_until=MAX(blocked_until, excluded.blocked_until)",
                (board["provider"], now + (retry_after or 60)))
        _record_run(conn, board["id"], started_at or now, now, stats, status, message)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    return stats


def _record_run(conn, board_pk, started, finished, stats: SyncStats, http_status, error):
    conn.execute(
        """INSERT INTO sync_runs(board_pk, started_at, finished_at, outcome, http_status, complete, fetched, inserted, updated,
           unchanged, closed, reopened, error) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)""",
        (board_pk, started, finished, stats.outcome, http_status, int(stats.complete), stats.fetched, stats.inserted,
         stats.updated, stats.unchanged, stats.closed, stats.reopened, error or (stats.note or None)))
    # Keep the run log bounded: the last 50 runs per board.
    conn.execute("""DELETE FROM sync_runs WHERE board_pk=? AND id NOT IN
                    (SELECT id FROM sync_runs WHERE board_pk=? ORDER BY id DESC LIMIT 50)""", (board_pk, board_pk))


class ProviderRateLimiter:
    """At most one request start per provider every `min_interval` seconds."""

    def __init__(self, min_interval: float, clock=time.monotonic):
        self.min_interval = min_interval
        self.clock = clock
        self._next: dict[str, float] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    async def wait(self, provider: str) -> None:
        lock = self._locks.setdefault(provider, asyncio.Lock())
        async with lock:
            now = self.clock()
            ready = self._next.get(provider, 0.0)
            if ready > now:
                await asyncio.sleep(ready - now)
            self._next[provider] = max(now, ready) + self.min_interval


async def sync_board(conn: sqlite3.Connection, client, board: sqlite3.Row, worker_id: str, settings: Settings,
                     limiter: ProviderRateLimiter) -> SyncStats:
    ref = BoardRef(board["provider"], board["board_id"])
    started = time.time()
    try:
        if board["provider"] in blocked_providers(conn, started):
            release_lease(conn, board["id"], worker_id)
            return SyncStats(outcome="deferred", note="Provider rate limit in effect.")
        await limiter.wait(board["provider"])
        snapshot, status = await fetch_snapshot(client, ref, max_bytes=settings.max_response_bytes, now=time.time())
    except ProviderError as exc:
        return record_failure(conn, board, worker_id, exc, time.time(), settings, started_at=started)
    except Exception as exc:  # network errors, timeouts
        log.warning("Sync of %s:%s failed: %s", ref.provider, ref.board_id, type(exc).__name__)
        return record_failure(conn, board, worker_id, ProviderError(f"Network error: {type(exc).__name__}"), time.time(),
                              settings, started_at=started)
    stats = apply_snapshot(conn, board, worker_id, snapshot, time.time(), settings, http_status=status, started_at=started)
    log.info("Synced %s:%s %s", ref.provider, ref.board_id, asdict(stats))
    return stats
