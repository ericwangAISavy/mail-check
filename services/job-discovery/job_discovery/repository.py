"""Registry, coverage, job search, per-user state, and saved searches.

Every read and write is scoped to the caller's trusted workspace and user key.
"""

from __future__ import annotations

import json
import sqlite3
import time
from typing import Literal

from pydantic import BaseModel, Field, field_validator

from .boards import BoardRef, ImportResult, classify_urls, extract_boards, parse_board_line, validate_board
from .identity import Identity
from .matching import clean_keywords

MAX_BOARDS_PER_WORKSPACE = 3000
MANUAL_SYNC_COOLDOWN = 60.0
RANGES = {"24h": 86400, "3d": 3 * 86400, "7d": 7 * 86400, "14d": 14 * 86400, "30d": 30 * 86400}
WORKPLACES = ("remote", "hybrid", "onsite", "unknown")
EMPLOYMENT = ("full_time", "part_time", "contract", "internship", "temporary", "unknown")


class JobFilters(BaseModel):
    include: list[str] = Field(default_factory=list)
    exclude: list[str] = Field(default_factory=list)
    locations: list[str] = Field(default_factory=list, max_length=20)
    workplace: list[Literal["remote", "hybrid", "onsite", "unknown"]] = Field(default_factory=list)
    employment: list[Literal["full_time", "part_time", "contract", "internship", "temporary", "unknown"]] = Field(default_factory=list)
    providers: list[Literal["greenhouse", "ashby"]] = Field(default_factory=list)
    companies: list[int] = Field(default_factory=list, max_length=500)
    time_field: Literal["published", "discovered"] = "published"
    # A relative range stays relative: it is stored as its token and resolved at query time.
    range: Literal["24h", "3d", "7d", "14d", "30d", "all", "custom"] = "all"
    since: float | None = None
    until: float | None = None
    hide_applied: bool = True
    hide_dismissed: bool = True
    hide_closed: bool = True
    only_saved: bool = False
    sort: Literal["newest", "discovered", "company", "title"] = "newest"

    @field_validator("include", "exclude")
    @classmethod
    def _keywords(cls, value):
        return clean_keywords(value)

    @field_validator("locations")
    @classmethod
    def _locations(cls, value):
        return [" ".join(v.split())[:80] for v in value if isinstance(v, str) and v.strip()]


class JobSearch(JobFilters):
    page: int = Field(1, ge=1, le=10000)
    page_size: int = Field(50, ge=10, le=100)
    as_of: float | None = None


def _like(value: str) -> str:
    return "%" + value.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_") + "%"


def _time_window(filters: JobFilters, now: float) -> tuple[float | None, float | None]:
    if filters.range == "all":
        return None, None
    if filters.range == "custom":
        return filters.since, filters.until
    return now - RANGES[filters.range], None


def _where(filters: JobFilters, identity: Identity, now: float) -> tuple[str, list]:
    clauses = ["wb.workspace_id=?"]
    params: list = [identity.workspace_id]
    if filters.include or filters.exclude:
        clauses.append("discovery_title_match(j.title, ?)=1")
        params.append(json.dumps({"include": filters.include, "exclude": filters.exclude}, sort_keys=True))
    if filters.locations:
        clauses.append("(" + " OR ".join("j.location LIKE ? ESCAPE '\\'" for _ in filters.locations) + ")")
        params.extend(_like(v) for v in filters.locations)
    for column, values in (("j.workplace", filters.workplace), ("j.employment_type", filters.employment), ("b.provider", filters.providers), ("b.id", filters.companies)):
        if values:
            clauses.append(f"{column} IN ({','.join('?' * len(values))})")
            params.extend(values)
    since, until = _time_window(filters, now)
    column = "j.published_at" if filters.time_field == "published" else "j.first_seen_at"
    if since is not None or until is not None:
        if filters.time_field == "published":
            clauses.append("j.published_at IS NOT NULL")
        else:
            clauses.append("j.initial_import=0")
    if since is not None:
        clauses.append(f"{column}>=?")
        params.append(since)
    if until is not None:
        clauses.append(f"{column}<=?")
        params.append(until)
    if filters.hide_closed:
        clauses.append("j.status='open'")
    if filters.hide_dismissed:
        clauses.append("s.dismissed_at IS NULL")
    if filters.hide_applied:
        clauses.append("s.applied_at IS NULL AND a.external_id IS NULL")
    if filters.only_saved:
        clauses.append("s.saved_at IS NOT NULL")
    return " AND ".join(clauses), params


_FROM = """FROM jobs j JOIN boards b ON b.id=j.board_pk
  JOIN workspace_boards wb ON wb.board_pk=b.id
  LEFT JOIN user_job_state s ON s.job_id=j.id AND s.workspace_id=wb.workspace_id AND s.user_key=?
  LEFT JOIN workspace_applications a ON a.workspace_id=wb.workspace_id AND a.provider=b.provider
       AND a.board_id=b.board_id AND a.external_id=j.external_id"""

_ORDER = {
    # Newest by publication date; postings without one follow, newest-discovered first.
    "newest": "j.published_at IS NULL, j.published_at DESC, j.first_seen_at DESC, j.id DESC",
    "discovered": "j.first_seen_at DESC, j.id DESC",
    "company": "COALESCE(NULLIF(b.company_name,''), j.company) COLLATE NOCASE, j.title COLLATE NOCASE, j.id",
    "title": "j.title COLLATE NOCASE, j.id",
}

_LIST_COLUMNS = """j.id, j.title, COALESCE(NULLIF(b.company_name,''), j.company) AS company, b.id AS board_pk, b.provider, b.board_id,
  j.location, j.workplace, j.employment_type, j.department, j.compensation, j.published_at, j.source_updated_at,
  j.first_seen_at, j.last_seen_at, j.initial_import, j.status, j.closed_at, j.reopened_at,
  s.viewed_at, s.saved_at, s.dismissed_at, s.applied_at, a.external_id AS applied_external"""


def _job_item(row: sqlite3.Row) -> dict:
    return {
        "id": row["id"], "title": row["title"], "company": row["company"],
        "board": {"id": row["board_pk"], "provider": row["provider"], "board_id": row["board_id"]},
        "location": row["location"], "workplace": row["workplace"], "employment_type": row["employment_type"],
        "department": row["department"], "compensation": row["compensation"],
        "published_at": row["published_at"], "source_updated_at": row["source_updated_at"],
        "first_seen_at": row["first_seen_at"], "last_seen_at": row["last_seen_at"],
        "initial_import": bool(row["initial_import"]), "status": row["status"],
        "closed_at": row["closed_at"], "reopened_at": row["reopened_at"],
        "state": {
            "viewed": row["viewed_at"] is not None, "saved": row["saved_at"] is not None,
            "dismissed": row["dismissed_at"] is not None,
            "applied": row["applied_at"] is not None or row["applied_external"] is not None,
            "applied_source": "offerpath" if row["applied_external"] is not None else ("marked" if row["applied_at"] is not None else None),
        },
    }


def search_jobs(conn: sqlite3.Connection, identity: Identity, query: JobSearch, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    as_of = min(query.as_of, now) if query.as_of else now
    where, params = _where(query, identity, now)
    # Rows discovered after as_of are held back so paging never shifts under the user.
    where += " AND j.first_seen_at<=?"
    params.append(as_of)
    base_params = [identity.user_key, *params]
    total = conn.execute(f"SELECT COUNT(*) {_FROM} WHERE {where}", base_params).fetchone()[0]
    rows = conn.execute(
        f"SELECT {_LIST_COLUMNS} {_FROM} WHERE {where} ORDER BY {_ORDER[query.sort]} LIMIT ? OFFSET ?",
        [*base_params, query.page_size, (query.page - 1) * query.page_size]).fetchall()
    return {"items": [_job_item(r) for r in rows], "total": total, "page": query.page, "page_size": query.page_size,
            "as_of": as_of, "server_time": now}


def count_new(conn: sqlite3.Connection, identity: Identity, filters: JobFilters, since: float, now: float | None = None) -> int:
    now = time.time() if now is None else now
    where, params = _where(filters, identity, now)
    where += " AND j.first_seen_at>? AND j.initial_import=0"
    params.append(since)
    return conn.execute(f"SELECT COUNT(*) {_FROM} WHERE {where}", [identity.user_key, *params]).fetchone()[0]


def get_job(conn: sqlite3.Connection, identity: Identity, job_id: int) -> dict | None:
    row = conn.execute(
        f"SELECT {_LIST_COLUMNS}, j.description_html, j.job_url, j.apply_url {_FROM} WHERE wb.workspace_id=? AND j.id=?",
        (identity.user_key, identity.workspace_id, job_id)).fetchone()
    if not row:
        return None
    item = _job_item(row)
    item.update(description_html=row["description_html"], job_url=row["job_url"], apply_url=row["apply_url"] or row["job_url"])
    return item


def set_job_state(conn: sqlite3.Connection, identity: Identity, job_id: int, changes: dict[str, bool], now: float | None = None) -> dict | None:
    now = time.time() if now is None else now
    visible = conn.execute("SELECT 1 FROM jobs j JOIN workspace_boards wb ON wb.board_pk=j.board_pk WHERE j.id=? AND wb.workspace_id=?",
                           (job_id, identity.workspace_id)).fetchone()
    if not visible:
        return None
    conn.execute("INSERT INTO user_job_state(workspace_id, user_key, job_id) VALUES(?,?,?) ON CONFLICT DO NOTHING",
                 (identity.workspace_id, identity.user_key, job_id))
    for name in ("viewed", "saved", "dismissed", "applied"):
        if name in changes and changes[name] is not None:
            column = f"{name}_at"
            if changes[name]:
                conn.execute(f"UPDATE user_job_state SET {column}=COALESCE({column}, ?) WHERE workspace_id=? AND user_key=? AND job_id=?",
                             (now, identity.workspace_id, identity.user_key, job_id))
            else:
                conn.execute(f"UPDATE user_job_state SET {column}=NULL WHERE workspace_id=? AND user_key=? AND job_id=?",
                             (identity.workspace_id, identity.user_key, job_id))
    return get_job(conn, identity, job_id)


# ---- Registry -----------------------------------------------------------------------------

def _board_health(row: sqlite3.Row, now: float) -> str:
    if row["status"] == "invalid":
        return "invalid"
    if row["status"] == "paused":
        return "paused"
    if row["consecutive_failures"]:
        return "failing"
    if row["last_success_at"] is None:
        return "pending"
    if now - row["last_success_at"] > 3 * row["interval_seconds"] + 3600:
        return "stale"
    return "healthy"


def list_boards(conn: sqlite3.Connection, identity: Identity, now: float | None = None) -> list[dict]:
    now = time.time() if now is None else now
    rows = conn.execute(
        """SELECT b.*, wb.added_at, wb.source FROM boards b JOIN workspace_boards wb ON wb.board_pk=b.id
           WHERE wb.workspace_id=? ORDER BY COALESCE(NULLIF(b.company_name,''), b.board_id) COLLATE NOCASE""",
        (identity.workspace_id,)).fetchall()
    return [{
        "id": r["id"], "provider": r["provider"], "board_id": r["board_id"], "company_name": r["company_name"] or r["board_id"],
        "status": r["status"], "health": _board_health(r, now), "source": r["source"], "added_at": r["added_at"],
        "last_success_at": r["last_success_at"], "last_attempt_at": r["last_attempt_at"], "last_error": r["last_error"],
        "consecutive_failures": r["consecutive_failures"], "next_sync_at": r["next_sync_at"],
        "interval_seconds": r["interval_seconds"], "open_jobs": r["open_jobs"],
        "syncing": bool(r["lease_owner"] and (r["lease_expires_at"] or 0) > now),
    } for r in rows]


def _add_boards(conn: sqlite3.Connection, identity: Identity, refs: list[BoardRef], source: str, now: float,
                company: str | None = None) -> tuple[list[int], int]:
    """Register boards for the workspace. Returns (new workspace board ids, already present count)."""
    existing_count = conn.execute("SELECT COUNT(*) FROM workspace_boards WHERE workspace_id=?", (identity.workspace_id,)).fetchone()[0]
    added: list[int] = []
    already = 0
    for ref in refs:
        row = conn.execute("SELECT id, status FROM boards WHERE provider=? AND board_id=?", ref.key).fetchone()
        if row is None:
            board_pk = conn.execute(
                "INSERT INTO boards(provider, board_id, company_name, created_at, next_sync_at) VALUES(?,?,?,?,?)",
                (ref.provider, ref.board_id, (company or "").strip()[:200] or None, now, now)).lastrowid
        else:
            board_pk = row["id"]
            if row["status"] == "invalid":
                conn.execute("UPDATE boards SET status='active', not_found_count=0, next_sync_at=? WHERE id=?", (now, board_pk))
            if company:
                conn.execute("UPDATE boards SET company_name=COALESCE(NULLIF(company_name,''), ?) WHERE id=?", (company.strip()[:200], board_pk))
        if existing_count + len(added) >= MAX_BOARDS_PER_WORKSPACE:
            raise ValueError(f"A workspace can track at most {MAX_BOARDS_PER_WORKSPACE} boards.")
        cur = conn.execute(
            "INSERT INTO workspace_boards(workspace_id, board_pk, added_by, added_at, source) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
            (identity.workspace_id, board_pk, identity.user_key, now, source))
        if cur.rowcount:
            added.append(board_pk)
        else:
            already += 1
    return added, already


def add_board(conn: sqlite3.Connection, identity: Identity, *, url: str | None = None, provider: str | None = None,
              board_id: str | None = None, company_name: str | None = None, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    if url:
        ref = parse_board_line(url)
    else:
        ref = validate_board(provider or "", board_id or "")
    conn.execute("BEGIN IMMEDIATE")
    try:
        added, _ = _add_boards(conn, identity, [BoardRef(ref.provider, ref.board_id)], "manual", now, company_name)
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    return {"added": bool(added), "provider": ref.provider, "board_id": ref.board_id}


def _import(conn: sqlite3.Connection, identity: Identity, result: ImportResult, source: str, now: float) -> dict:
    conn.execute("BEGIN IMMEDIATE")
    try:
        added, already = _add_boards(conn, identity, list(result.boards.values()), source, now)
        for provider, board_id, job_id in result.applications:
            conn.execute("INSERT INTO workspace_applications(workspace_id, provider, board_id, external_id, recorded_at) VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
                         (identity.workspace_id, provider, board_id, job_id, now))
        conn.execute("COMMIT")
    except BaseException:
        conn.execute("ROLLBACK")
        raise
    return {"seen": result.seen, "supported": result.supported, "unsupported": result.unsupported, "invalid": result.invalid,
            "boards_found": len(result.boards), "added": len(added), "already_tracked": already,
            "applications_recorded": len(result.applications),
            "unsupported_hosts": dict(sorted(result.unsupported_hosts.items(), key=lambda kv: -kv[1])[:10]),
            "invalid_examples": result.invalid_examples}


def import_boards(conn: sqlite3.Connection, identity: Identity, text: str, fmt: str, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    source = {"csv": "csv", "bulk": "bulk"}.get(fmt, "text")
    return _import(conn, identity, extract_boards(text, fmt="csv" if fmt == "csv" else "text"), source, now)


def bootstrap(conn: sqlite3.Connection, identity: Identity, urls: list[str], now: float | None = None) -> dict:
    """Register boards (and already-applied jobs) found in the workspace's existing OfferPath links."""
    now = time.time() if now is None else now
    result = classify_urls([u for u in urls if isinstance(u, str)])
    report = _import(conn, identity, result, "bootstrap", now)
    conn.execute(
        """INSERT INTO bootstrap_reports(workspace_id, ran_at, urls_seen, supported_urls, unsupported_urls, invalid_urls, boards_found, boards_added)
           VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(workspace_id) DO UPDATE SET ran_at=excluded.ran_at, urls_seen=excluded.urls_seen,
           supported_urls=excluded.supported_urls, unsupported_urls=excluded.unsupported_urls, invalid_urls=excluded.invalid_urls,
           boards_found=excluded.boards_found, boards_added=excluded.boards_added""",
        (identity.workspace_id, now, result.seen, result.supported, result.unsupported, result.invalid, len(result.boards), report["added"]))
    return report


def remove_board(conn: sqlite3.Connection, identity: Identity, board_pk: int) -> bool:
    return conn.execute("DELETE FROM workspace_boards WHERE workspace_id=? AND board_pk=?", (identity.workspace_id, board_pk)).rowcount > 0


def request_sync(conn: sqlite3.Connection, identity: Identity, board_pk: int, now: float | None = None) -> str:
    now = time.time() if now is None else now
    row = conn.execute("SELECT b.* FROM boards b JOIN workspace_boards wb ON wb.board_pk=b.id WHERE wb.workspace_id=? AND b.id=?",
                       (identity.workspace_id, board_pk)).fetchone()
    if not row:
        return "not_found"
    if row["lease_owner"] and (row["lease_expires_at"] or 0) > now:
        return "syncing"
    if row["last_attempt_at"] and now - row["last_attempt_at"] < MANUAL_SYNC_COOLDOWN:
        return "too_soon"
    blocked = conn.execute("SELECT blocked_until FROM provider_limits WHERE provider=?", (row["provider"],)).fetchone()
    conn.execute("UPDATE boards SET next_sync_at=?, status=CASE WHEN status='invalid' THEN 'active' ELSE status END, not_found_count=0 WHERE id=?",
                 (max(now, blocked[0] if blocked else 0), board_pk))
    return "queued"


def coverage(conn: sqlite3.Connection, identity: Identity, now: float | None = None) -> dict:
    now = time.time() if now is None else now
    boards = list_boards(conn, identity, now)
    health: dict[str, int] = {}
    for board in boards:
        health[board["health"]] = health.get(board["health"], 0) + 1
    jobs = conn.execute(
        """SELECT COUNT(*) AS open_jobs,
                  SUM(CASE WHEN j.initial_import=0 AND j.first_seen_at>? THEN 1 ELSE 0 END) AS new_24h
           FROM jobs j JOIN workspace_boards wb ON wb.board_pk=j.board_pk WHERE wb.workspace_id=? AND j.status='open'""",
        (now - 86400, identity.workspace_id)).fetchone()
    last_sync = max((b["last_success_at"] for b in boards if b["last_success_at"]), default=None)
    beat = conn.execute("SELECT MAX(beat_at) FROM worker_heartbeats").fetchone()[0]
    report = conn.execute("SELECT * FROM bootstrap_reports WHERE workspace_id=?", (identity.workspace_id,)).fetchone()
    return {
        "boards": len(boards), "health": health,
        "providers": {p: sum(1 for b in boards if b["provider"] == p) for p in ("greenhouse", "ashby")},
        "open_jobs": jobs["open_jobs"] or 0, "new_24h": jobs["new_24h"] or 0,
        "last_sync_at": last_sync,
        "worker": {"alive": bool(beat and now - beat < 120), "last_beat_at": beat},
        "bootstrap": dict(report) if report else None,
        "server_time": now,
    }


# ---- Saved searches -----------------------------------------------------------------------

MAX_SAVED_SEARCHES = 50


def list_saved(conn: sqlite3.Connection, identity: Identity) -> list[dict]:
    rows = conn.execute("SELECT * FROM saved_searches WHERE workspace_id=? AND user_key=? ORDER BY name COLLATE NOCASE",
                        (identity.workspace_id, identity.user_key)).fetchall()
    return [{"id": r["id"], "name": r["name"], "filters": json.loads(r["query_json"]), "created_at": r["created_at"],
             "updated_at": r["updated_at"]} for r in rows]


def save_search(conn: sqlite3.Connection, identity: Identity, name: str, filters: JobFilters, search_id: int | None = None,
                now: float | None = None) -> dict:
    now = time.time() if now is None else now
    name = " ".join((name or "").split())[:80]
    if not name:
        raise ValueError("Name the saved search.")
    payload = filters.model_dump_json()
    try:
        if search_id is None:
            count = conn.execute("SELECT COUNT(*) FROM saved_searches WHERE workspace_id=? AND user_key=?",
                                 (identity.workspace_id, identity.user_key)).fetchone()[0]
            if count >= MAX_SAVED_SEARCHES:
                raise ValueError(f"You can keep at most {MAX_SAVED_SEARCHES} saved searches.")
            search_id = conn.execute(
                "INSERT INTO saved_searches(workspace_id, user_key, name, query_json, created_at, updated_at) VALUES(?,?,?,?,?,?)",
                (identity.workspace_id, identity.user_key, name, payload, now, now)).lastrowid
        else:
            cur = conn.execute("UPDATE saved_searches SET name=?, query_json=?, updated_at=? WHERE id=? AND workspace_id=? AND user_key=?",
                               (name, payload, now, search_id, identity.workspace_id, identity.user_key))
            if not cur.rowcount:
                raise LookupError("Saved search not found.")
    except sqlite3.IntegrityError as exc:
        raise ValueError("You already have a saved search with that name.") from exc
    return next(s for s in list_saved(conn, identity) if s["id"] == search_id)


def delete_saved(conn: sqlite3.Connection, identity: Identity, search_id: int) -> bool:
    return conn.execute("DELETE FROM saved_searches WHERE id=? AND workspace_id=? AND user_key=?",
                        (search_id, identity.workspace_id, identity.user_key)).rowcount > 0
