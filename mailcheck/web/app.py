"""Management console with file-backed admin and guest authentication."""

from __future__ import annotations

import asyncio
import logging
import re
from contextlib import asynccontextmanager, nullcontext
from ..maintenance import MaintenanceLock,lock_path,shared_writer
import threading
import sqlite3
import time
import tomllib
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urlparse
from uuid import UUID

from starlette.concurrency import run_in_threadpool
from fastapi import FastAPI, Query, Request
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, PlainTextResponse, RedirectResponse, Response
from .static_files import CompressedStaticFiles, PortableStaticFiles, install_confirmation_download
from fastapi.templating import Jinja2Templates
from pydantic import BaseModel, Field, ValidationError

from .. import config as cfgmod
from .. import followups, db, mini as mini_status, replies, reply_attachments, outgoing, outlook_auth, secrets, interviews, interview_processes, payments, sourcing_verification, account_profiles
from ..analytics import DashboardFilters, dashboard_data
from .. import bidder_visits
from .. import desktop_release
from ..pipeline import build_source, check_once, reclassify
from .. import pipeline
from .. import read_marking, realtime_coverage
from ..live_inbox import LiveInbox
from .. import queue_actions
from ..sources import IMAPSource, SourceError
from ..sources.presets import PRESETS, guess_from_email
from ..taxonomy import (
    CATEGORIES,
    TIER_ACT,
    TIER_META,
    TIER_ORDER,
    UNCLASSIFIED,
    is_queue_category,
    label_of,
    tier_of,
)
from . import bodyhtml
from .auth import AuthFileError, AuthStore, COOKIE, SESSION_SECONDS

#: Categories that make up the daily action queue, excluding info requests. A failed classification
#: (``unclassified``) is exactly the kind of thing that must not go unseen, so
#: it belongs here alongside what needs a reply — never only in All mail.
ACTIONABLE_CATEGORIES = [c.name for c in CATEGORIES if is_queue_category(c.name)]

HERE = Path(__file__).parent
FRONTEND_DIST = HERE / "frontend_dist"
TEMPLATES = Jinja2Templates(directory=str(HERE / "templates"))


def _asset_version() -> str:
    """Newest mtime across the static files, as a cache-busting stamp.

    The stylesheet and the script are served without a Cache-Control header, so
    a browser is free to reuse whatever it already has — which during any UI
    work means an old layout rendered over new markup, and no way to tell that
    from a bug. Stamping the URL makes an edited file a different URL, and the
    question stops coming up.
    """
    newest = max(
        (f.stat().st_mtime for f in (HERE / "static").glob("*") if f.is_file()),
        default=0.0,
    )
    return str(int(newest))


#: The function, not its result: a stylesheet edited while the server is up
#: is exactly when a stale copy is most confusing, and a few stat() calls
#: per render cost nothing on a single-user local app.
TEMPLATES.env.globals["asset_v"] = _asset_version

#: ``testserver`` is Starlette's TestClient host; it is not resolvable on a real
#: network, so allowing it costs nothing.
_LOCAL_HOSTS = {"127.0.0.1", "localhost", "::1", "[::1]", "testserver"}

_interview_scan = {"running":False,"processed":0,"total":0,"found":0,"errors":0}
_job_lock = threading.Lock()
_job: dict = {"running": False, "message": "", "detail": "", "at": None,
              "ok": True, "stage_started": None, "completion_id": 0}

#: In-flight Outlook device-code sign-in. Memory only — never written to disk.
#: ``active_id`` names the one flow whose eventual result should be honoured;
#: a background thread checks it before writing anything, so a cancelled or
#: superseded attempt can never save a token or create an account after the
#: fact — see the staleness checks in ``api_outlook_start``.
_outlook: dict = {"pending": None, "active_id": None, "state": "idle", "message": "", "email": ""}
#: Makes "is this flow still the active one?" and "save the account" one step.
#: Without it a cancel landing between the two leaves an account behind that
#: the user just cancelled.
_outlook_lock = threading.Lock()

#: Wall-clock epoch seconds of the next automatic check, or None when auto is off.
_sched: dict = {"next_due": None}
_live_inbox = LiveInbox()
_scheduler_started = threading.Event()

# Legacy mode retains its original objects; shared requests/jobs resolve these
# values through an explicit immutable context, never a changed environment.
from ..shared.web_state import WorkspaceValue
from ..workspaces import current_workspace, current_commit_guard, start_workspace_thread
_interview_scan = WorkspaceValue(_interview_scan, lambda: dict(running=False,processed=0,total=0,found=0,errors=0))
_job_lock = WorkspaceValue(_job_lock, threading.Lock, name='job-lock')
_job = WorkspaceValue(_job, dict, name='job')
_outlook = WorkspaceValue(_outlook, lambda: dict(pending=None,active_id=None,state='idle',message='',email=''))
_outlook_lock = WorkspaceValue(_outlook_lock, threading.Lock)
_sched = WorkspaceValue(_sched, lambda: {'next_due':None}, name='schedule')
_live_inbox = WorkspaceValue(_live_inbox, LiveInbox, name='live-inbox')
_scheduler_started = WorkspaceValue(_scheduler_started, threading.Event)


def _check_interval_minutes(cfg) -> int:
    """The configured interval, or the housekeeping interval while real-time
    collection keeps every enabled account current."""
    try:
        with db.session() as conn:
            return realtime_coverage.interval_minutes(conn, cfg)
    except Exception:  # noqa: BLE001 - never stop scheduling over a status read
        return cfg.watch.interval_minutes


def _reschedule(cfg=None) -> None:
    """Push the next automatic check one full interval into the future."""
    cfg = cfg or cfgmod.load()
    if cfg.watch.auto_check:
        _sched["next_due"] = time.time() + _check_interval_minutes(cfg) * 60
    else:
        _sched["next_due"] = None


# ------------------------------------------------------------------ request bodies


class QueueClearBody(BaseModel):
    model_config = {"extra":"forbid"}
    operation: UUID | None = None


class LoginBody(BaseModel):
    username: str = Field(default="owner", max_length=192)
    role: Literal["admin", "bidder"] | None = None
    bidder_id: int | None = None
    password: str = Field(min_length=1, max_length=256)


class PasswordBody(BaseModel):
    role: Literal["admin"]
    password: str = Field(min_length=1, max_length=256)


class BidderPasswordBody(BaseModel):
    password: str | None = Field(default=None,min_length=8,max_length=256)
    enabled: bool = True

class OwnPasswordBody(BaseModel):
    current_password: str = Field(min_length=1,max_length=256)
    password: str = Field(min_length=8,max_length=256)


class MetricsRefreshBody(BaseModel):
    week: date | None = Field(default=None, ge=date(1971, 1, 1), le=date(2100, 12, 31))
    mode: Literal["refresh", "rebuild"] = "refresh"


class CheckBody(BaseModel):
    mode: Literal["mail", "calendar"] = "mail"
    account: str | None = None
    since_days: int | None = Field(default=None, ge=1, le=3650)
    no_cache: bool = False


class ReclassifyBody(BaseModel):
    """Scope for a retry run. All fields optional: an empty body means
    "everything still unclassified", which is what the queue-wide button sends."""

    pks: list[int] | None = None
    account: str | None = None
    days: int | None = Field(default=None, ge=1, le=3650)


class ProcessCreateBody(BaseModel):
    name: str = Field(min_length=1, max_length=253)


class ProcessPinBody(BaseModel):
    account_id: int | None = Field(default=None, ge=1)
    organization: str | None = Field(default=None, max_length=253)
    pinned: bool


class ProcessRemovalBody(BaseModel):
    account_id: int | None = Field(default=None, ge=1)
    organization: str | None = Field(default=None, max_length=253)
    removed: bool


class AccountBody(BaseModel):
    label: str
    email: str
    host: str
    port: int = 993
    use_ssl: bool = True
    folder: str = "INBOX"
    password: str


class ImapReconnectBody(BaseModel):
    password: str = Field(min_length=1, max_length=1024, repr=False)


class OutlookStartBody(BaseModel):
    label: str
    reconnect: bool = False
    calendar_write: bool = False


class CreateCalendarEventBody(BaseModel):
    operation: UUID
    account_id: int = Field(gt=0)
    title: str = Field(min_length=1, max_length=255)
    start: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")
    end: str = Field(pattern=r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$")
    timezone: str = Field(min_length=1, max_length=100)
    attendees: list[str] = Field(default_factory=list, max_length=50)
    location: str = Field(default="", max_length=500)
    notes: str = Field(default="", max_length=10000)


class SettingsBody(BaseModel):
    auto_check: bool | None = None
    outlook_client_id: str | None = None
    base_url: str | None = None
    model: str | None = None
    timeout_seconds: int | None = None
    classification_deadline_seconds: int | None = None
    batch_size: int | None = None
    max_body_chars: int | None = None
    concurrency: int | None = None
    check_mode: Literal["lookback", "since_last"] | None = None
    lookback_days: int | None = None
    retain_days: int | None = None
    interval_minutes: int | None = None
    other_interval_minutes: int | None = None
    privacy_ack: bool | None = None


class RuleBody(BaseModel):
    category: str
    sender: str | None = None
    sender_domain: str | None = None
    subject_contains: str | None = None


class MessageSummary(BaseModel):
    pk: int
    has_conversation: bool = False
    message_id: str
    subject: str
    from_addr: str
    from_name: str
    date_utc: str | None = None
    snippet: str = ""
    provider_url: str | None = None
    handled_at: str | None = None
    application_matched: bool = False
    account_label: str
    provider: str = "imap"
    category: str
    confidence: float = 0
    company: str | None = None
    role: str | None = None
    deadline: str | None = None
    action_required: bool = False
    summary: str = ""
    source: str = "llm"
    retryable: bool = False
    tier: str
    category_label: str
    date_estimated: bool
    date_display: str
    deadline_display: str
    open_url: str | None = None
    open_label: str = ""


class TriageGroup(BaseModel):
    tier: str
    label: str
    items: list[MessageSummary]


class TriageResponse(BaseModel):
    check_schedule: dict[str, Any] | None = None
    view: str
    groups: list[TriageGroup]
    summary: dict[str, int]
    counts: dict[str, int]
    accounts: list[dict[str, Any]]
    selected_account: str | None
    selected_category: str | None
    days: int
    total: int


class CalendarColorBody(BaseModel):
    color: int | None = None


class PublicAccount(BaseModel):
    pending_read_updates: int = 0
    read_updates_need_permission: bool = False
    last_checked_at: str | None = None
    last_synced_at: str | None = None
    live: bool = False
    # Why automatic collection is failing, in safe fixed wording; None when fine.
    sync_error: str | None = None
    id: int
    label: str
    email: str
    provider: str
    imap_host: str
    imap_port: int
    use_ssl: bool
    folder: str
    enabled: bool


class AccountsResponse(BaseModel):
    accounts: list[PublicAccount]
    outlook_ready: bool


class ConversationMessage(BaseModel):
    pk: int
    subject: str
    sender: str
    snippet: str
    sent_at: datetime | None
    date_display: str


class ConversationReply(BaseModel):
    operation: str
    body: str
    sent_at: datetime | None
    date_display: str


class MessageConversation(BaseModel):
    messages: list[ConversationMessage]
    sent: list[ConversationReply]
    limited: bool = False


class ReaderResponse(BaseModel):
    message: MessageSummary
    body_html: str
    original_html: str | None = None
    replies: list[dict] = Field(default_factory=list)
    conversation: MessageConversation | None = None


class BootstrapReadiness(BaseModel):
    model: bool
    accounts: bool
    privacy_ack: bool
    outlook: bool


class BootstrapResponse(BaseModel):
    readiness: BootstrapReadiness
    counts: dict[str, int]
    taxonomy: list[dict[str, str]]
    presets: list[dict[str, Any]]
    last_run: str
    account_count: int


class SettingsResponse(BaseModel):
    settings: dict[str, Any]
    rules: list[dict[str, Any]]
    categories: list[dict[str, str]]
    config_path: str
    db_path: str


# ------------------------------------------------------------------------- helpers


def _err(message: str, status: int = 400) -> JSONResponse:
    return JSONResponse({"ok": False, "error": message}, status_code=status,
                        headers={"Cache-Control": "no-store"})


def _state(conn=None, accounts=None, summary=None) -> dict:
    """Everything the shell needs to render nav badges and setup prompts.

    Takes an open connection (and an already-read account list) when the caller
    has one: a page render would otherwise open a second database connection and
    repeat two queries it just ran.
    """
    cfg = cfgmod.load()
    if conn is None:
        with db.session() as own:
            accounts = db.list_accounts(own)
            if summary is None:
                summary = db.queue_counts(own, since_iso=_default_since())
    else:
        if accounts is None:
            accounts = db.list_accounts(conn)
        # Same definition as the queue itself (unhandled act/reply/unknown), so
        # the nav dot means exactly "there is something in your queue" — not a
        # lifetime count that includes mail already marked Done.
        if summary is None:
            summary = db.queue_counts(conn, since_iso=_default_since())
    due = _sched["next_due"]
    return {
        "llm_ready": cfg.is_llm_ready(),
        "has_accounts": any(a.enabled for a in accounts),
        "account_count": len(accounts),
        "urgent_count": summary.get("actionable", 0),
        "auto_check": cfg.watch.auto_check,
        # Seeds the countdown so it reads correctly before the first status poll.
        "next_in": max(0, int(due - time.time())) if due else None,
        "cfg": cfg,
    }


URGENT_CATEGORIES = [c.name for c in CATEGORIES if c.tier == TIER_ACT]

#: The queue's default window (``days=30``). The nav badge and bootstrap counts
#: use the same one, so the number on the badge is the number the queue shows —
#: mail older than that can outlive it locally when ``retain_days`` is larger.
DEFAULT_DAYS = 30


def _default_since() -> str:
    return (datetime.now(timezone.utc) - timedelta(days=DEFAULT_DAYS)).isoformat()


def _start_job(work, *, failed: str, on_finish=None, verify_sourcing=True, background=False) -> None:
    """Run ``work`` on a thread against the shared ``_job`` status block.

    The caller must already hold ``_job_lock``; this releases it. Both the
    check and the re-classify run report through the same block, so the
    progress bar, status line and toasts work for either with no extra client
    plumbing.
    """

    def runner():
        _job.update(running=True, message="Connecting…", detail="", ok=True, background=background, interview_changes=[],
                    stage_started=time.time())
        try:
            work()
            if verify_sourcing:
                previous_message = _job["message"]
                _job.update(message="Checking applications across sourcing sheets…", stage_started=time.time())
                with db.session() as conn:
                    sourcing = sourcing_verification.verify_all(conn)
                _job["message"] = f"{previous_message} · {sourcing['checked']} sourcing links checked across {sourcing['tabs']} tabs"
        except Exception as exc:  # noqa: BLE001 - surface it in the UI, never 500
            _job.update(message=failed, detail=str(exc), ok=False)
            if current_workspace() is not None:
                raise
        finally:
            from ..shared.manual import current_manual_job
            if current_manual_job() is None:
                _job.update(running=False, at=datetime.now().strftime("%H:%M"),
                            stage_started=None, completion_id=_job["completion_id"] + 1)
            else:
                _job.update(stage_started=None)
            try:
                if on_finish is not None:
                    on_finish()
            except Exception:
                _job.update(ok=False, detail="Could not update the automatic schedule. Review Settings and try again.")
                logging.getLogger(__name__).warning("Background job completion callback failed; check lock released.")
            finally:
                _job_lock.release()

    try:
        if current_workspace() is not None:
            # Shared jobs already execute in a bounded consumer executor.
            runner()
        else:
            threading.Thread(target=runner, daemon=True).start()
    except Exception:
        from ..shared.manual import current_manual_job
        _job.update(running=current_manual_job() is not None, ok=False, message=failed, stage_started=None)
        if current_workspace() is None or _job_lock.locked():
            _job_lock.release()
        raise


def _run_check(body: CheckBody, *, include_calendar: bool = False, scheduled: bool = False) -> None:
    if body.mode == "calendar":
        _run_calendar_check(body)
        return

    def work():
        cfg = cfgmod.load()
        # Scheduled checks leave accounts that real-time collection is keeping
        # current to it; Check now still checks every account.
        account_ids = None
        covered = set()
        if scheduled:
            with db.session() as conn:
                covered = realtime_coverage.covered_accounts(conn)
                if covered:
                    account_ids = {a.id for a in db.list_accounts(conn, only_enabled=True)} - covered

        def event(values: dict) -> None:
            if values.get("type") == "llm_request_started":
                _job.update(
                    message=(f"Classifying batch {values['batch_index']} of "
                             f"{values['total_batches']} · {values['completed']} of "
                             f"{values.get('total', '?')} complete"),
                    stage_started=time.time(),
                )
            elif values.get("type") == "model_loading":
                _job.update(message="Loading the model…",
                            stage_started=time.time())
            elif values.get("type") == "llm_request" and values.get("outcome") in {
                "timeout", "busy", "deadline"
            }:
                _job.update(message="Model busy; remaining mail will retry")

        calendar_changes = []
        calendar_errors = []
        if include_calendar:
            try:
                with db.session() as conn:
                    # Only Microsoft accounts have calendars; IMAP accounts are a
                    # mail-only choice, not a calendar failure in a mail check.
                    calendar_ids = {a.id for a in db.list_accounts(conn, only_enabled=True)
                                    if a.provider == "outlook" and (not body.account or a.label == body.account)}
                    if account_ids is not None:
                        calendar_ids &= account_ids
                    calendar = interviews.collect_calendar_events(conn, cfg,
                        since_days=body.since_days, defer_analysis=True, incremental=scheduled,
                        # Asking for an explicit period still reads that whole period again.
                        refresh=not scheduled and body.since_days is None,
                        account_ids=calendar_ids, status=lambda message: _job.update(message=message)
                    ) if calendar_ids else {"changes": [], "errors": []}
                calendar_changes = calendar['changes']
                calendar_errors = calendar['errors']
            except Exception as exc:
                calendar_errors = [f"Calendar collection failed: {exc}"]
            _job['interview_changes'] = calendar_changes

        with db.session() as conn:
            result = check_once(
                conn,
                cfg,
                account_label=body.account,
                since_days=body.since_days,
                account_ids=account_ids,
                use_cache=not body.no_cache,
                status=lambda m: _job.update(message=m),
                progress=lambda done, total: _job.update(
                    message=f"Classifying… {done} of {total}"
                ),
                event=event,
            )
        _job["interview_changes"] = list({item["id"]: item for item in [*calendar_changes, *result.interview_changes]}.values())
        bits = [f"{result.fetched} messages", f"{result.classified} classified"]
        if include_calendar:
            bits.append(f"{len(calendar_changes)} calendar event updates")
        if result.from_cache:
            bits.append(f"{result.from_cache} cached")
        if result.prefiltered:
            bits.append(f"{result.prefiltered} filtered locally")
        if result.pruned:
            bits.append(f"{result.pruned} aged out")
        if result.retryable:
            bits.append(f"{result.retryable} deferred")
        if covered:
            bits.append(f"{len(covered)} live")
        _job.update(
            message=" · ".join(bits),
            detail="\n".join((calendar_errors + result.errors)[:5]),
            ok=not result.errors and not calendar_errors,
        )

    # A manual check counts as a check: restart the clock from now.
    _start_job(work, failed="Check failed", on_finish=_reschedule)


def _run_calendar_check(body: CheckBody) -> None:
    def work():
        cfg = cfgmod.load()
        with db.session() as conn:
            # IMAP accounts have no calendar to read; that is not a failed refresh.
            calendar_ids = None if body.account else {
                a.id for a in db.list_accounts(conn, only_enabled=True) if a.provider == "outlook"}
            if calendar_ids is not None and not calendar_ids:
                _job.update(message="No connected calendars. Sign in with Microsoft to read a calendar.", ok=True)
                return
            result = interviews.collect_calendar_events(conn, cfg, account_label=body.account, account_ids=calendar_ids,
                since_days=body.since_days,defer_analysis=True, refresh=body.since_days is None, status=lambda message: _job.update(message=message))
        _job.update(interview_changes=list({item["id"]:item for item in result["changes"]}.values()),
            message=((f"Calendars checked · {len(result['changes'])} event updates" if result["changes"] else "Calendars are up to date")
                + f" · {result['accounts']} accounts"
                + (f" · {result['analyzed']} analyzed" if result.get('analyzed') else "")
                + (f" · {result['analysis_pending']} queued for automatic analysis" if result.get('analysis_pending') else "")),
            detail="\n".join(result["errors"][:5]),ok=not result["errors"])
    _start_job(work, failed="Calendar collection failed", on_finish=_reschedule, verify_sourcing=False)


def _run_reclassify(body: ReclassifyBody) -> None:
    def work():
        cfg = cfgmod.load()

        def event(values: dict) -> None:
            if values.get("type") == "llm_request_started":
                _job.update(
                    message=(f"Re-classifying batch {values['batch_index']} of "
                             f"{values['total_batches']} · {values['completed']} of "
                             f"{values.get('total', '?')} complete"),
                    stage_started=time.time(),
                )
            elif values.get("type") == "model_loading":
                _job.update(message="Loading the model…",
                            stage_started=time.time())
            elif values.get("type") == "llm_request" and values.get("outcome") in {
                "timeout", "busy", "deadline"
            }:
                _job.update(message="Model busy; try again shortly")

        with db.session() as conn:
            result = reclassify(
                conn,
                cfg,
                pks=body.pks or None,
                account_label=body.account,
                since_days=body.days,
                status=lambda m: _job.update(message=m),
                progress=lambda done, total: _job.update(
                    message=f"Re-classifying… {done} of {total}"
                ),
                event=event,
            )
        _job["interview_changes"] = list({item["id"]: item for item in result.interview_changes}.values())
        if not result.fetched:
            _job.update(message="Nothing left to re-classify.", detail="", ok=True)
            return
        still = result.fetched - result.classified - result.prefiltered
        bits = [f"{result.classified + result.prefiltered} of {result.fetched} resolved"]
        if still:
            bits.append(f"{still} still unclassified")
        if result.retryable:
            bits.append("model busy, try again shortly")
        _job.update(
            message=" · ".join(bits),
            detail="\n".join(result.errors[:5]),
            ok=not result.errors,
        )

    _start_job(work, failed="Re-classification failed")


def _run_calendar_analysis():
    def work():
        cfg = cfgmod.load()
        with db.session() as conn:
            # A small batch per run: classification shares this model worker.
            result = interviews.resume_calendar_analysis(conn,cfg,status=lambda message:_job.update(message=message),limit=10)
        review_note = f" · {result['needs_review']} need review" if result.get('needs_review') else ''
        _job.update(interview_changes=result['changes'],message=f"Calendar analysis · {result['done']} of {result['total']} complete · {result['pending']} remaining{review_note}",
            detail=result['last_error'],ok=True)
    _start_job(work,failed="Calendar analysis paused; saved work will retry",verify_sourcing=False,background=True)


def _resume_calendar_if_due(cfg):
    if not cfg.is_llm_ready() or _job['running']:return False
    from ..calendar_queue import due
    with db.session() as conn:
        ready = due(conn)
    if ready and _job_lock.acquire(blocking=False):
        _run_calendar_analysis()
        return True
    return False


def _live_assigned_accounts(conn):
    """Assigned accounts that need live polling: real-time collection already
    keeps covered accounts current, so polling them again only adds load."""
    return _live_viewer_accounts(conn) - realtime_coverage.covered_accounts(conn)


def _inbox_updated_at(accounts, live_checked_at):
    """When every assigned mailbox was last collected.

    Each account counts its latest full check, real-time sync, or live poll (live
    polls cover only accounts real-time is not keeping current); the Inbox is as
    fresh as its least recently collected account.
    """
    from ..mail_checkpoints import snapshot
    now = datetime.now(timezone.utc)
    try:
        live = datetime.fromisoformat(live_checked_at) if live_checked_at else None
    except ValueError:
        live = None
    with db.session() as conn:
        checks = snapshot(conn, accounts)
        syncs = realtime_coverage.last_syncs(conn)
        covered = realtime_coverage.covered_accounts(conn)
    oldest = None
    for account in accounts:
        candidates = [checks.get(account.id)]
        if syncs.get(account.id):
            candidates.append(datetime.fromtimestamp(syncs[account.id], timezone.utc))
        if live and account.id not in covered:
            candidates.append(live)
        valid = [stamp for stamp in candidates if stamp is not None and stamp <= now]
        if not valid:
            return None  # an assigned mailbox has never been collected
        latest = max(valid)
        oldest = latest if oldest is None or latest < oldest else oldest
    return oldest.isoformat() if oldest else None


def _live_viewer_accounts(conn):
    viewers = sorted(_live_inbox.active())
    if not viewers:return set()
    day = payments.today().isoformat()
    marks = ','.join('?' for _ in viewers)
    return {row[0] for row in conn.execute(
        "SELECT DISTINCT a.account_id FROM bidder_assignments a "
        "JOIN accounts m ON m.id=a.account_id AND m.enabled=1 "
        "JOIN bidders b ON b.id=a.bidder_id AND b.removed_at IS NULL "
        "WHERE a.bidder_id IN ("+marks+") AND a.start_date<=? "
        "AND (a.end_date IS NULL OR a.end_date>=?)", [*viewers,day,day])}


_payment_refresh_lock = threading.Lock()
_payment_refresh_lock = WorkspaceValue(_payment_refresh_lock, threading.Lock)


def _refresh_payment_week(conn, start):
    """Opportunistic matching must not queue page loads behind a writer."""
    if not _payment_refresh_lock.acquire(blocking=False):
        return
    timeout = None
    try:
        timeout = conn.execute("PRAGMA busy_timeout").fetchone()[0]
        conn.execute("PRAGMA busy_timeout=0")
        sourcing_verification.verify_all(conn, refresh_since=start,
            refresh_until=start + timedelta(days=6), sample=False, week_only=True)
    except sqlite3.OperationalError as exc:
        code = getattr(exc, "sqlite_errorcode", 0) or 0
        if (code & 255) not in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED):
            raise
        # Existing persisted counts are readable in WAL mode. Normal checks
        # or the explicit refresh action will retry matching later.
        logging.getLogger(__name__).debug("Payment refresh deferred during database contention.")
    finally:
        try:
            if timeout is not None:
                conn.execute(f"PRAGMA busy_timeout={timeout}")
        finally:
            _payment_refresh_lock.release()


def _resume_live_inbox(cfg, *, admit=None):
    if not cfg.watch.auto_check or not cfg.is_llm_ready() or not _live_inbox.due():return False
    if not _job_lock.acquire(blocking=False):return False
    try:
        if admit is not None:
            admit()
        reserved = _live_inbox.reserve()
    except BaseException:
        _job_lock.release()
        raise
    if not reserved:
        _job_lock.release()
        return False
    try:
        with db.session() as conn:
            pending = _live_assigned_accounts(conn)
    except Exception:
        _live_inbox.finish()
        _job_lock.release()
        raise
    if not pending:
        # Nothing to poll: real-time collection keeps every assigned account current.
        _live_inbox.finish(True)
        _job_lock.release()
        return True
    succeeded = [False]
    def work():
        current_cfg = cfgmod.load()
        if not current_cfg.watch.auto_check or not current_cfg.is_llm_ready():return
        with db.session() as conn:
            accounts = _live_assigned_accounts(conn)
            if not accounts:
                # Nothing to poll is not a failed check: assignments may have
                # ended, or real-time collection now covers every account.
                succeeded[0] = True
                _job.update(message="Bidder Inbox accounts are already current." if _live_viewer_accounts(conn)
                            else "No active assigned Inbox accounts to refresh.")
                return
            result = check_once(conn, current_cfg, account_ids=accounts,
                recent_since=datetime.now(timezone.utc)-timedelta(minutes=10),
                status=lambda message: _job.update(message=message),
                progress=lambda done,total: _job.update(message=f"Updating bidder Inbox… {done} of {total}"))
        # Read updates retry on their own; only collection or classification
        # problems make a live check fail (and back off for every bidder).
        failures = list(result.errors)
        for warning in result.read_errors:
            if warning in failures:
                failures.remove(warning)
        succeeded[0] = not failures
        _job.update(message=f"Bidder Inbox refreshed: {result.fetched} recent messages, {result.classified} classified.",
                    detail="\n".join(result.errors[:5]),ok=succeeded[0])
    try:
        _start_job(work, failed="Live Inbox refresh failed", verify_sourcing=False,
                   background=True, on_finish=lambda: _live_inbox.finish(succeeded[0]))
    except Exception:
        _live_inbox.finish()
        raise
    return True


def _scheduler() -> None:
    """Resume saved calendar work independently of the optional mail schedule."""
    from ..link_history import expire_links
    from ..native_sourcing import LINK_CLEANUP_INTERVAL

    coverage_checked = 0.0
    next_link_cleanup = 0.0
    while True:
        time.sleep(2)
        if time.monotonic() >= next_link_cleanup:
            next_link_cleanup = time.monotonic() + LINK_CLEANUP_INTERVAL
            try:
                if cfgmod.db_path().is_file():
                    with db.session() as conn:
                        expire_links(conn)
            except Exception:
                logging.getLogger(__name__).exception('Job sourcing link cleanup failed.')
        try:
            cfg = cfgmod.load()
            if not cfg.watch.auto_check:
                _sched['next_due'] = None
            elif _sched['next_due'] is None:
                _reschedule(cfg)
            else:
                if time.time() - coverage_checked >= 30:
                    # A housekeeping wait shortens as soon as real-time stops covering an account.
                    coverage_checked = time.time()
                    _sched['next_due'] = realtime_coverage.tightened(_sched['next_due'], _check_interval_minutes(cfg))
                if not _job['running'] and time.time() >= _sched['next_due']:
                    if _state()['has_accounts'] and _job_lock.acquire(blocking=False):
                        _reschedule(cfg)
                        _run_check(CheckBody(),include_calendar=True,scheduled=True)
                        continue
                    if not _state()['has_accounts']:_reschedule(cfg)
            if _resume_live_inbox(cfg):continue
            _resume_calendar_if_due(cfg)
        except Exception:
            _sched['next_due'] = None


# ----------------------------------------------------------------------------- app


@shared_writer
def create_app(*, allowed_hosts: list[str] | None = None, secure_cookies: bool = False, worker_secret: str | None = None, shared: bool = False) -> FastAPI:
    if worker_secret is not None and not worker_secret:
        raise ValueError("A private workspace worker requires an authentication secret.")
    from ..shared.auth_flows import SharedAuthFlows
    auth_flows = SharedAuthFlows(outlook_auth.abort) if shared else None

    @asynccontextmanager
    async def lifespan(app):
        if shared:
            try:
                yield
            finally:
                await run_in_threadpool(auth_flows.stop)
            return
        from ..realtime.runtime import Runtime
        import asyncio
        with MaintenanceLock(lock_path()):
            app.state.realtime = await asyncio.to_thread(Runtime.from_env, job_lock=_job_lock)
            if app.state.realtime:
                await asyncio.to_thread(app.state.realtime.start)
            try:
                yield
            finally:
                if app.state.realtime:
                    await asyncio.to_thread(app.state.realtime.stop)
    app = FastAPI(title="OfferPath", docs_url=None, redoc_url=None, openapi_url=None, lifespan=lifespan)
    auth = AuthStore(lambda: cfgmod.config_path().parent / "web-auth.json")
    app.state.auth_store = auth
    from ..realtime.routes import install as install_realtime
    install_realtime(app)
    from .sourcing_routes import install as install_sourcing
    from .pipeline_routes import install as install_pipeline
    install_pipeline(app)
    from .pipeline_engine_routes import install as install_pipeline_engine
    install_pipeline_engine(app, gateway_managed=bool(worker_secret))
    # Register after the local frontend helper is defined below.
    trusted_hosts = _LOCAL_HOSTS | {host.lower() for host in (allowed_hosts or [])}
    app.mount("/static", CompressedStaticFiles(PortableStaticFiles(directory=str(HERE / "static"))), name="static")
    if (FRONTEND_DIST / "assets").is_dir():
        app.mount("/assets", CompressedStaticFiles(PortableStaticFiles(directory=str(FRONTEND_DIST / "assets"))), name="assets")

    def frontend_page():
        index = FRONTEND_DIST / "index.html"
        if index.is_file():
            # The shell points at content-hashed assets. Always revalidate the
            # shell so a browser cannot keep references from an older build.
            return FileResponse(index, headers={"Cache-Control": "no-cache, must-revalidate"})
        return None

    install_sourcing(app, frontend_page, secure_cookies, gateway_managed=bool(worker_secret))
    install_confirmation_download(app, FRONTEND_DIST)
    if worker_secret:
        from .auto_bid_routes import install as install_auto_bid
        install_auto_bid(app)
    from .feedback_routes import install as install_feedback
    install_feedback(app,gateway_managed=bool(worker_secret))

    @app.exception_handler(tomllib.TOMLDecodeError)
    async def unreadable_config(request: Request, exc: tomllib.TOMLDecodeError):
        # The parser's message can quote the offending line, so it is not echoed.
        return PlainTextResponse(
            f"The saved configuration at {cfgmod.config_path()} is not valid TOML.\n\n"
            "Fix or delete the file, then reload this page.",
            status_code=503,
        )

    @app.exception_handler(ValidationError)
    async def invalid_saved_config(request: Request, exc: ValidationError):
        # Validation errors may contain old endpoint credentials or other values.
        # Show recovery instructions without echoing the invalid input.
        return PlainTextResponse(
            f"The saved configuration at {cfgmod.config_path()} needs updating.\n\n"
            "For an old model endpoint, run:\n"
            "mail-check init --base-url http://192.168.2.230:11440 "
            "--model qwen3.5:35b-a3b\n\n"
            "This backs up the existing configuration and preserves other settings. "
            "If another setting is invalid, correct it in the configuration file, "
            "then reload this page. Automatic checks cannot run until it is valid.",
            status_code=503,
        )

    if not shared and not _scheduler_started.is_set():
        _scheduler_started.set()
        threading.Thread(target=_scheduler, daemon=True).start()

    def bidder_member(bidder_id, *, require_login=False):
        with db.session() as conn:
            return conn.execute(
                "SELECT id FROM bidders WHERE id=? AND removed_at IS NULL"
                + (" AND login_enabled=1" if require_login else ""),
                (bidder_id,),
            ).fetchone()

    @app.middleware("http")
    async def same_origin_only(request: Request, call_next):
        if worker_secret:
            import hmac
            if not hmac.compare_digest(request.headers.get("x-offerpath-worker", ""), worker_secret):
                return _err("Internal workspace access denied.", 403)
            if request.url.path.startswith("/api/auth/"):
                return _err("Authentication is managed by the workspace gateway.", 403)
        # DNS rebinding: a page on an attacker's domain that resolves to
        # 127.0.0.1 makes same-origin GETs to this server, and the Origin check
        # below never sees them. Its requests still carry the attacker's Host.
        host = urlparse("//" + request.headers.get("host", "")).hostname or ""
        if host.lower() not in trusted_hosts:
            return _err("Unrecognised Host header.", 403)
        if request.method not in ("GET", "HEAD", "OPTIONS"):
            origin = request.headers.get("origin")
            expected_origin = f"{request.url.scheme}://{request.headers.get('host', '')}"
            if ((origin and origin != expected_origin) or
                    request.headers.get("sec-fetch-site") == "cross-site"):
                return _err("Cross-origin requests are not allowed.", 403)
        path = request.url.path
        viewer_id = None
        request.state.viewer_read_only = bool(worker_secret and request.headers.get('x-offerpath-viewer') == 'bidder')
        if request.state.viewer_read_only:
            from ..bidder_access import viewer_read_allowed
            if not viewer_read_allowed(path,request.method):
                return _err('Bidder access is read-only.',403)
            viewer_id=request.headers.get('x-offerpath-bidder')
            if not viewer_id or not viewer_id.isdigit():return _err('Bidder identity is required.',401)
            member = await run_in_threadpool(bidder_member, viewer_id)
            if not member:return _err('Bidder access is no longer available.',401)
        public = path in ("/login", "/api/auth/login", "/api/auth/logout", "/api/auth/session") or path.startswith(("/assets/", "/static/"))
        try:
            if worker_secret:
                # The gateway authenticates credentials; the worker still enforces
                # the actual bidder role and scope on every data endpoint.
                identity = {"role":"bidder", "bidder_id":int(viewer_id)} if viewer_id else {"role":"admin", "bidder_id":None}
            else:
                identity = await run_in_threadpool(auth.identity, request.cookies.get(COOKIE))
            if identity and identity["role"] == "bidder" and not worker_secret:
                enabled = await run_in_threadpool(bidder_member, identity["bidder_id"], require_login=True)
                if not enabled:
                    identity = None
            role = identity["role"] if identity else None
            request.state.role = role
            request.state.bidder_id = identity.get("bidder_id") if identity else None
            # Behind the gateway (worker_secret) the gateway records visits itself.
            if role == "bidder" and not worker_secret and path != "/api/auth/logout":
                await run_in_threadpool(note_visit, request, identity.get("bidder_id"))
            if not public:
                if role is None:
                    if path.startswith("/api/"):
                        return _err("Sign in to continue.", 401)
                    return RedirectResponse("/login", status_code=303)
                if role == "bidder":
                    if path == "/" and request.method in ("GET", "HEAD"):
                        return RedirectResponse("/dashboard", status_code=303)
                    allowed = path in ("/sourcing", "/api/sourcing", "/dashboard", "/api/dashboard", "/api/dashboard/accounts", "/api/dashboard/metrics", "/api/applications/today", "/payments", "/api/bootstrap", "/api/payments", "/api/payments/activity", "/api/auth/password/self")
                    from ..bidder_access import viewer_read_allowed
                    allowed |= viewer_read_allowed(path,request.method)
                    allowed |= path.startswith("/api/sourcing/") or path.startswith("/sourcing/")
                    if not allowed:
                        return _err("Admin access is required.", 403)
            response = await call_next(request)
        except AuthFileError:
            return _err("The local sign-in file is unavailable. Restore web-auth.json from a trusted backup.", 503)
        if path.startswith("/api/") or path in ("/login", "/dashboard", "/accounts", "/settings", "/interviews", "/interview-processes", "/payments", "/sourcing", "/job-links", "/inbox", "/"):
            response.headers["Cache-Control"] = "no-store"
        response.headers["X-Content-Type-Options"] = "nosniff"
        response.headers["Referrer-Policy"] = "same-origin"
        response.headers["X-Frame-Options"] = "DENY"
        return response

    from ..shared.state import RuntimeStateUnavailable

    @app.exception_handler(RuntimeStateUnavailable)
    async def runtime_state_unavailable(request: Request, exc: RuntimeStateUnavailable):
        logging.getLogger(__name__).warning('Shared job status is unreadable; request deferred.')
        return JSONResponse({"error":"Shared job status is temporarily unavailable. Check access to runtime files from the server account."},
                            status_code=503, headers={"Retry-After":"1", "Cache-Control":"no-store"})

    @app.exception_handler(db.ReadDeadlineExpired)
    async def database_read_timeout(request: Request, exc: db.ReadDeadlineExpired):
        return JSONResponse({"error": "This page took too long to load. Try again shortly."},
                            status_code=504, headers={"Retry-After": "1", "Cache-Control": "no-store"})

    def page_read_deadline(request: Request) -> float | None:
        # Only the authenticated gateway may supply an upstream deadline.
        value = request.headers.get("x-offerpath-read-deadline") if worker_secret else None
        return min(float(value), time.monotonic() + 20) if value else None

    @app.post("/_internal/settings-updated")
    def shared_settings_updated():
        if not worker_secret:return _err("Private worker endpoint.",403)
        _reschedule(cfgmod.load())
        return {"ok":True}

    @app.get("/_internal/bidders/{bidder_id}")
    def workspace_bidder(bidder_id:int):
        if not worker_secret:return _err("Private worker endpoint.",403)
        with db.session() as conn:
            row=conn.execute("SELECT id,name FROM bidders WHERE id=? AND removed_at IS NULL",(bidder_id,)).fetchone()
        return dict(row) if row else _err("Bidder not found.",404)

    @app.get("/_internal/ready")
    async def workspace_ready():
        return {"ok": True}

    @app.get("/login")
    def login_page():
        return frontend_page() or PlainTextResponse("Build the React console to enable sign-in.", status_code=503)

    @app.get("/api/auth/session")
    def auth_session(request: Request):
        return {"role": request.state.role, **({"bidder_id": request.state.bidder_id} if request.state.bidder_id else {})}

    def visits_path():
        return cfgmod.db_path().parent / bidder_visits.FILENAME

    def note_visit(request: Request, bidder_id, *, sign_in=False):
        host = request.client.host if request.client else None
        if not bidder_visits.due(str(visits_path()), bidder_id, host, request.headers.get("user-agent", "")) and not sign_in:
            return
        bidder_visits.record(visits_path(), "", bidder_id, bidder_visits.describe(host, request.headers), sign_in=sign_in)

    @app.get("/api/auth/location")
    def own_location(request: Request):
        return bidder_visits.place(request.client.host if request.client else None, request.headers)

    @app.get("/api/auth/bidder-locations")
    def bidder_locations(request: Request):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        return {"bidders": bidder_visits.latest(visits_path(), "")}

    @app.get("/api/auth/bidder-timeline")
    def bidder_timeline(request: Request, day: str | None = None):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        try:
            when = date.fromisoformat(day) if day else None
        except ValueError:
            return _err("Dates must use YYYY-MM-DD.")
        return bidder_visits.timeline(visits_path(), "", when)

    @app.get("/api/auth/bidders/{bidder_id}/visits")
    def bidder_visit_history(bidder_id: int, request: Request):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        return {"visits": bidder_visits.visits(visits_path(), "", bidder_id)}

    @app.post("/api/auth/login")
    def auth_login(body: LoginBody, request: Request):
        role = body.role or ("admin" if body.username == "owner" and body.bidder_id is None else "bidder")
        if role == "bidder":
            if body.bidder_id is None:
                with db.session() as conn:
                    matches=conn.execute("SELECT id FROM bidders WHERE name=? AND removed_at IS NULL AND login_enabled=1",(body.username.strip(),)).fetchall()
                    body.bidder_id=matches[0]['id'] if len(matches)==1 else None
            with db.session() as conn:
                enabled = conn.execute("SELECT 1 FROM bidders WHERE id=? AND removed_at IS NULL AND login_enabled=1", (body.bidder_id,)).fetchone()
            if not enabled:
                # Still hash/rate-limit a failed request, without allowing disabled credentials.
                token, limited = auth.login("invalid", body.password, request.client.host if request.client else "unknown")
            else:
                token, limited = auth.login(role, body.password, request.client.host if request.client else "unknown", body.bidder_id)
        else:
            token, limited = auth.login(role if body.username == "owner" else "invalid", body.password, request.client.host if request.client else "unknown")
        if limited:
            response = _err("Too many sign-in attempts. Try again in a minute.", 429)
            response.headers["Retry-After"] = "60"
            return response
        if token is None:
            return _err("Incorrect username or password.", 401)
        if role == "bidder":
            note_visit(request, body.bidder_id, sign_in=True)
        response = JSONResponse({"role": role, **({"bidder_id": body.bidder_id} if role == "bidder" else {})})
        response.set_cookie(COOKIE, token, max_age=SESSION_SECONDS, httponly=True,
                            secure=secure_cookies, samesite="strict", path="/")
        return response

    @app.get("/api/auth/admins")
    def admin_names():
        return {"admins": [{"username": "owner"}]}

    @app.get("/api/auth/bidders")
    def bidder_names():
        with db.session() as conn:
            return {"bidders": [dict(row) for row in conn.execute("SELECT id,name FROM bidders WHERE removed_at IS NULL AND login_enabled=1 ORDER BY name")]}

    @app.post("/api/auth/bidders/{bidder_id}/password")
    def bidder_password(bidder_id: int, body: BidderPasswordBody):
        with db.session() as conn:
            if not conn.execute("SELECT 1 FROM bidders WHERE id=? AND removed_at IS NULL", (bidder_id,)).fetchone():
                return _err("Bidder not found",404)
            if body.enabled and not body.password:
                return _err("Enter an initial password to enable sign-in.")
            if body.password:
                auth.set_bidder_password(bidder_id, body.password)
            if body.enabled and conn.execute("SELECT 1 FROM bidders WHERE id=? AND disabled_at IS NOT NULL", (bidder_id,)).fetchone():
                return _err("Enable this bidder before turning on web access.", 400)
            conn.execute("UPDATE bidders SET login_enabled=? WHERE id=?", (int(body.enabled),bidder_id))
        return {"ok": True}

    @app.post("/api/auth/password/self")
    def own_password(body: OwnPasswordBody, request: Request):
        if request.state.role != "bidder":
            return _err("Use the admin password setting.")
        try:
            token=auth.change_bidder_password(request.state.bidder_id,body.current_password,body.password)
        except ValueError as exc:
            return _err(str(exc))
        response=JSONResponse({"ok":True})
        response.set_cookie(COOKIE,token,max_age=SESSION_SECONDS,httponly=True,secure=secure_cookies,samesite="strict",path="/")
        return response

    @app.post("/api/auth/logout")
    def auth_logout():
        response = JSONResponse({"ok": True})
        response.delete_cookie(COOKIE, httponly=True, secure=secure_cookies, samesite="strict", path="/")
        return response

    @app.post("/api/auth/password")
    def auth_password(body: PasswordBody):
        auth.change_password(body.role, body.password)
        return {"ok": True, "message": f"{body.role.capitalize()} password updated. Existing {body.role} sessions have been signed out."}

    @app.post("/api/interview-processes")
    def api_process_create(body: ProcessCreateBody):
        try:
            with db.session() as conn:
                interview_processes.create_process(conn, body.name)
            return {"ok": True}
        except ValueError as exc:
            return _err(str(exc))

    @app.post("/api/interview-processes/pin")
    def api_process_pin(body: ProcessPinBody):
        try:
            with db.session() as conn:
                interview_processes.set_pin(conn, body.organization, body.pinned, account_id=body.account_id)
            return {"ok": True}
        except ValueError as exc:
            return _err(str(exc))

    @app.post("/api/interview-processes/remove")
    def api_process_remove(body: ProcessRemovalBody):
        try:
            with db.session() as conn:
                interview_processes.set_removed(conn, body.organization, body.removed, account_id=body.account_id)
            return {"ok": True}
        except ValueError as exc:
            return _err(str(exc))

    @app.get("/api/interview-processes")
    def api_interview_processes():
        with db.session() as conn:
            return {"processes": interview_processes.list_processes(conn), "removed": interview_processes.list_removed(conn)}

    @app.get("/api/interviews")
    def api_interviews(account: str | None = None, status: str | None = None, company: str | None = None):
        if status and status not in interviews.STATUSES:
            return _err("Unknown interview status")
        with db.session() as conn:
            events = [event for event in interviews.list_events(conn, account=account, status=status, company=company) if event["extraction_rank"] >= 2 and event["start_at"]]
            sources = interviews.event_sources_many(conn, (event['id'] for event in events))
            for event in events:
                active_sources = [source for source in sources[event['id']] if source["account_enabled"] and source["calendar_present"]]
                event["account_labels"] = sorted({source["account_label"] for source in active_sources})
                event["analysis_pending"] = any(source["analysis_pending"] for source in active_sources if not account or source["account_label"] == account)
            from .. import calendar_colors
            chosen = calendar_colors.colors(conn)
            defaults = calendar_colors.default_colors(conn)
            accounts = [
                {"id": a.id, "label": a.label, "email": a.email, "provider": a.provider, "calendar_color": chosen.get(a.id),
                 "calendar_default_color": defaults.get(a.id)}
                for a in db.list_accounts(conn, only_enabled=True)
            ]
            companies = [r[0] for r in conn.execute("SELECT DISTINCT e.company FROM interview_events e WHERE NOT EXISTS (SELECT 1 FROM interview_event_removals r WHERE r.event_id=e.id) AND e.extraction_rank>=2 AND e.start_at IS NOT NULL AND e.company IS NOT NULL AND EXISTS (SELECT 1 FROM interview_sources s JOIN accounts a ON a.id=s.account_id WHERE s.event_id=e.id AND a.enabled=1) ORDER BY e.company")]
            from ..calendar_queue import progress
            analysis = progress(conn)
        return {"events":events,"accounts":accounts,"companies":companies,"stages":interviews.STAGES,"statuses":interviews.STATUSES,"analysis":analysis}

    @app.post("/api/interviews/account-colors/{account_id}")
    def set_calendar_color(account_id: int, body: CalendarColorBody):
        """Pick one of the calendar's palette colors for an account (null = automatic)."""
        from ..calendar_colors import set_color
        try:
            with db.session() as conn:
                set_color(conn, account_id, body.color)
        except LookupError as exc:
            return _err(str(exc), 404)
        except ValueError as exc:
            return _err(str(exc), 422)
        return {"ok": True, "account_id": account_id, "color": body.color}

    @app.get('/api/interviews/analysis')
    def calendar_analysis_progress():
        from ..calendar_queue import progress
        with db.session() as conn:return progress(conn)

    @app.post('/api/interviews/analysis/retry')
    def retry_calendar_analysis():
        from ..calendar_queue import retry_now
        with db.session() as conn:retry_now(conn)
        return {'ok':True}

    @app.get("/api/interviews/scan")
    def interview_scan_status():
        return dict(_interview_scan)

    @app.post("/api/interviews/scan")
    def interview_scan():
        return _err("Saved-mail scanning has been retired. Use calendar collection to read native meeting events.", 410)

    @app.post("/api/interviews/sync")
    def interview_sync(body: CheckBody | None = None):
        return api_check((body or CheckBody()).model_copy(update={"mode": "calendar"}))

    @app.post("/api/interviews/events", status_code=201)
    def create_interview_event(request: Request, body: CreateCalendarEventBody):
        from ..sources.outlook import CalendarWritePermissionError

        if request.state.role != "admin":
            return _err("Admin access required", 403)
        title = body.title.strip()
        if not title:
            return _err("Enter an event title.", 422)
        start, bad_start = interviews.instant(body.start, body.timezone)
        end, bad_end = interviews.instant(body.end, body.timezone)
        if bad_start or bad_end:
            return _err("Choose an unambiguous start and end time in the displayed time zone.", 422)
        if end <= start:
            return _err("End time must be after start time.", 422)
        attendees = list(dict.fromkeys(address.strip().lower() for address in body.attendees))
        if any(len(address) > 254 or not re.fullmatch(r"[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+", address) for address in attendees):
            return _err("Enter a valid email address for each attendee.", 422)
        with db.session() as conn:
            account = db.get_account_by_id(conn, body.account_id)
        if not account or not account.enabled or account.provider != "outlook":
            return _err("Choose an enabled Outlook calendar.", 404)
        attendees = [address for address in attendees if address != account.email.lower()]
        event = {
            "transactionId": str(body.operation), "subject": title,
            "start": {"dateTime": start.removesuffix("+00:00"), "timeZone": "UTC"},
            "end": {"dateTime": end.removesuffix("+00:00"), "timeZone": "UTC"},
            "location": {"displayName": body.location.strip()},
            "body": {"contentType": "text", "content": body.notes.strip()},
            "attendees": [{"type": "required", "emailAddress": {"address": address}} for address in attendees],
        }
        try:
            booking = build_source(account, cfgmod.load()).create_calendar_event(event)
        except CalendarWritePermissionError as exc:
            return _err(str(exc), 409)
        except SourceError as exc:
            return _err(str(exc), 502)
        try:
            with db.session() as conn:
                event_id = interviews.save_created_booking(conn, account, booking)
        except sqlite3.Error:
            return _err("Outlook saved the event. Retry this draft to finish syncing it to OfferPath.", 503)
        return {"id": event_id, "start_at": booking.start.isoformat(), "invited": len(attendees)}

    @app.get("/api/interviews/{event_id}/job-matches")
    def interview_job_matches(request: Request, event_id: int,
                              cursor: str | None = Query(default=None, max_length=2048),
                              limit: int = Query(default=25, ge=1, le=100)):
        if request.state.role == "bidder":
            return _err("Admin access required", 403)
        from ..interview_job_matches import match_jobs
        with db.session() as conn:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("BEGIN")
            row = conn.execute("SELECT * FROM interview_events WHERE id=?", (event_id,)).fetchone()
            if not row:
                return _err("Interview not found", 404)
            try:
                return match_jobs(conn, dict(row), interviews.event_sources(conn, event_id), cursor=cursor, limit=limit)
            except ValueError as exc:
                return _err(str(exc), 400)

    @app.get("/api/interviews/{event_id}")
    def interview_detail(event_id: int):
        with db.session() as conn:
            row = conn.execute("SELECT * FROM interview_events WHERE id=?",(event_id,)).fetchone()
            if not row: return _err("Interview not found",404)
            return {"event":interviews.display_event(dict(row)),"sources":interviews.event_sources(conn,event_id),"stages":interviews.STAGES,"statuses":interviews.STATUSES}

    @app.post("/api/interviews/{event_id}/remove")
    def interview_remove(event_id: int):
        try:
            with db.session() as conn:
                interviews.remove_event(conn, event_id)
            return {"ok": True}
        except LookupError as exc:
            return _err(str(exc), 404)

    @app.post("/api/interviews/{event_id}")
    def interview_update(event_id: int, changes: dict):
        try:
            with db.session() as conn:
                return {"event":interviews.correct_event(conn,event_id,changes)}
        except LookupError as exc:
            return _err(str(exc),404)
        except (ValueError,TypeError) as exc:
            return _err(str(exc))

    @app.get("/payments")
    def payments_page():
        return frontend_page() or PlainTextResponse("Build the React console first.", status_code=503)

    @app.post("/api/payments/refresh")
    def refresh_application_metrics(body: MetricsRefreshBody):
        first = payments.monday(body.week or payments.today())
        last = first + timedelta(days=6)
        with db.session() as conn:
            result = sourcing_verification.verify_all(conn, refresh_since=first, refresh_until=last,
                week_only=True, rebuild=body.mode == "rebuild", sample=False)
            report = payments.report(conn, first, admin=True, read_only=True)
        return {"ok":True,"mode":body.mode,"from":first.isoformat(),"through":last.isoformat(),
            "estimated":sum(report["daily"]),"completed":sum(report["checked_daily"]),**result}

    @app.get("/api/payments/activity")
    def bidder_activity(request: Request, day: date | None = Query(default=None, ge=date(1971, 1, 1), le=date(2100, 12, 30)), week: date | None = Query(default=None, ge=date(1971, 1, 1), le=date(2100, 12, 31)), bidder: int | None = Query(default=None, ge=1)):
        from ..sourcing_activity import report
        with db.session() as conn:
            viewer = request.state.bidder_id if request.state.role=='bidder' else None
            share = payments.visibility(conn,viewer)['other_work_visible'] if viewer else False
            result = report(conn,week,bidder_id=None if share else viewer or bidder,day=day)
            if viewer and share:
                for key in ('accounts','account_timeline','account_confirmation_timeline'):result.pop(key,None)
                if result.get('workday'):
                    result['workday'].pop('account_confirmations',None)
                    result['workday'].pop('account_runs',None)
                    result['workday'].pop('account_totals',None)
                    result['workday'].pop('account_workload_totals',None)
                    result['workday'].pop('account_checked_intervals',None)
                    result['workday'].pop('account_untimed_checks',None)
            return result

    @app.get("/api/payments")
    def payment_report(request: Request, week: date | None = Query(default=None, ge=date(1971, 1, 1), le=date(2100, 12, 31)),
                       refresh: bool = True):
        with db.session() as conn:
            is_bidder = request.state.role == "bidder"
            if refresh and not is_bidder:
                _refresh_payment_week(conn, payments.monday(week or payments.today()))
            else:
                conn.execute("PRAGMA query_only=ON")
            viewer = request.state.bidder_id if is_bidder else None
            policy = payments.visibility(conn,viewer) if viewer else None
            scope = None if viewer and policy['other_work_visible'] else viewer
            if not conn.in_transaction:
                conn.execute("BEGIN")
            report = payments.report(conn,week,admin=viewer is None,bidder_id=scope,read_only=True,include_workload=True)
            return payments.bidder_report(report,viewer,policy) if viewer else report

    def payment_write(action):
        try:
            with db.session() as conn:
                conn.execute("BEGIN IMMEDIATE")
                action(conn)
            return {"ok": True}
        except LookupError as exc:
            return _err(str(exc), 404)
        except (ValueError, sqlite3.IntegrityError) as exc:
            return _err("A bidder with that name or payment already exists." if isinstance(exc, sqlite3.IntegrityError) else str(exc), 400)

    @app.get('/api/payments/management')
    def bidder_management_settings():
        with db.session() as conn:
            return payments.management(conn)

    @app.get('/api/payments/visibility')
    def bidder_visibility_options():
        with db.session() as conn:
            return {'bidders':[dict(row) for row in conn.execute('SELECT id,name,payment_visible,other_work_visible,visibility_revision FROM bidders WHERE removed_at IS NULL ORDER BY name')]}

    @app.post('/api/payments/bidders/{bidder_id}/visibility')
    def update_bidder_visibility(bidder_id:int,body:payments.VisibilityBody):
        return payment_write(lambda conn:payments.save_visibility(conn,bidder_id,body))

    @app.post("/api/payments/deduction-rule")
    def update_deduction_rule(body: payments.DeductionRuleBody):
        return payment_write(lambda conn: payments.save_deduction_rule(conn, body))

    @app.post("/api/payments/bidders")
    def create_bidder(body: payments.BidderBody):
        def create(conn):
            from ..native_sourcing import _create_book
            cursor = conn.execute("INSERT INTO bidders(name,created_at) VALUES(?,?)",
                                  (body.name, datetime.now(timezone.utc).isoformat()))
            _create_book(conn, cursor.lastrowid, "Applications")
        return payment_write(create)

    @app.post("/api/payments/bidders/{bidder_id}/remove")
    def remove_bidder(bidder_id: int):
        return payment_write(lambda conn: payments.remove_bidder(conn, bidder_id))

    @app.post("/api/payments/bidders/{bidder_id}/disable")
    def disable_bidder(bidder_id: int):
        return payment_write(lambda conn: payments.disable_bidder(conn, bidder_id))

    @app.post("/api/payments/bidders/{bidder_id}/enable")
    def enable_bidder(bidder_id: int, new_person: bool = False):
        result = payment_write(lambda conn: payments.enable_bidder(conn, bidder_id))
        # Behind the gateway, sign-in history lives with the gateway, which clears it.
        if new_person and not worker_secret and isinstance(result, dict):
            bidder_visits.forget(visits_path(), "", bidder_id)
        return result

    @app.post("/api/payments/bidders/{bidder_id}")
    def update_bidder(bidder_id: int, body: payments.BidderBody):
        def update(conn):
            payments.bidder(conn, bidder_id)
            conn.execute("UPDATE bidders SET name=? WHERE id=?", (body.name, bidder_id))
        return payment_write(update)

    @app.post("/api/payments/bidders/{bidder_id}/rate")
    def update_bidder_rate(bidder_id: int, body: payments.RateBody):
        return payment_write(lambda conn: payments.save_rate(conn,bidder_id,body))

    @app.post("/api/payments/bidders/{bidder_id}/amount")
    def update_bidder_amount(bidder_id: int, body: payments.AmountBody):
        return payment_write(lambda conn: payments.save_amount(conn,bidder_id,body))

    @app.post("/api/payments/bidders/{bidder_id}/wallet")
    def update_bidder_wallet(bidder_id: int, body: payments.WalletBody):
        return payment_write(lambda conn: payments.save_wallet(conn,bidder_id,body))

    @app.post("/api/payments/bidders/{bidder_id}/assignments")
    def assign_bidder(bidder_id: int, body: payments.AssignmentBody):
        def assign(conn):
            payments.assign(conn, bidder_id, body)
            # The assigned account's profile sheet is created with the assignment.
            from ..native_sourcing import ensure_assigned_sheets
            ensure_assigned_sheets(conn, payments.today().isoformat(), bidder_id)
        return payment_write(assign)

    @app.post("/api/payments/assignments/{assignment_id}")
    def edit_bidder_assignment(assignment_id: int, body: payments.AssignmentBody):
        return payment_write(lambda conn: payments.edit_assignment(conn, assignment_id, body))

    @app.post("/api/payments/assignments/{assignment_id}/remove")
    def remove_bidder_assignment(assignment_id: int):
        return payment_write(lambda conn: payments.remove_assignment(conn, assignment_id))

    @app.post("/api/payments/assignments/{assignment_id}/end")
    def end_assignment(assignment_id: int, body: payments.EndAssignmentBody):
        def finish(conn):
            row = payments.assignment_row(conn, assignment_id)
            payments.edit_assignment(conn, assignment_id, payments.AssignmentBody(
                account_id=row["account_id"], start_date=row["start_date"], end_date=body.end_date))
        return payment_write(finish)

    @app.post("/api/payments/bidders/{bidder_id}/paid")
    def pay_bidder(bidder_id: int, body: payments.PayBody):
        return payment_write(lambda conn: payments.record_payment(conn, bidder_id, body))

    @app.post("/api/payments/bidders/{bidder_id}/paid/edit")
    def edit_paid_bidder(bidder_id: int, body: payments.EditPayBody):
        return payment_write(lambda conn: payments.edit_payment(conn,bidder_id,body))

    @app.get("/api/dashboard/accounts")
    def dashboard_accounts(request: Request):
        with db.session() as conn:
            if request.state.role=="bidder":
                return {"accounts":[{"label":row[0]} for row in conn.execute("SELECT DISTINCT a.label FROM accounts a JOIN bidder_assignments b ON b.account_id=a.id WHERE b.bidder_id=? ORDER BY a.label",(request.state.bidder_id,))],"bidders":[]}
            return {
                "accounts": [{"label": a.label} for a in db.list_accounts(conn)],
                "bidders": [dict(row) for row in conn.execute("SELECT id, name FROM bidders WHERE removed_at IS NULL ORDER BY name COLLATE NOCASE, id")],
            }

    # ------------------------------------------------------------------- pages

    @app.get("/dashboard", response_class=HTMLResponse)
    def analytics_dashboard(request: Request):
        page = frontend_page()
        if page:
            return page
        with db.session() as conn:
            accounts = db.list_accounts(conn)
            state = _state(conn, accounts)
        return TEMPLATES.TemplateResponse(request, "analytics.html", {
            "page": "analytics", "main_class": "wide", "accounts": accounts,
            "categories": CATEGORIES, **state,
        })

    @app.get("/api/dashboard")
    def api_dashboard(request: Request):
        values = dict(request.query_params)
        if request.headers.get("prefer") == "offerpath-overview":
            values.setdefault("include_messages", False)
        values.pop("category", None)
        values["categories"] = request.query_params.getlist("category")
        try:
            filters = DashboardFilters.model_validate(values)
        except ValidationError as exc:
            return _err(exc.errors()[0]["msg"])
        cfg = cfgmod.load()
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            if request.state.role=='bidder':
                filters=filters.model_copy(update={'bidder':request.state.bidder_id,'q':'','focus_date':None,'focus_category':None,'status':'all','action':'all'})
            return dashboard_data(conn, filters, retention_days=cfg.check.retain_days,graphs_only=request.state.role=='bidder')

    @app.get("/api/dashboard/metrics")
    def api_dashboard_metrics(request: Request, weeks: int | None = None, start: str | None = None, end: str | None = None,
                              account: str | None = None, bidder: int | None = None):
        """Operational dashboard metrics (docs/METRICS.md); read-only."""
        from .. import dashboard_metrics
        try:
            first = date.fromisoformat(start) if start else None
            last = date.fromisoformat(end) if end else None
        except ValueError:
            return _err("Dates must use YYYY-MM-DD.")
        admin = request.state.role == "admin"
        if request.state.role == "bidder":
            bidder = request.state.bidder_id
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("BEGIN")
            try:
                return dashboard_metrics.report(conn, weeks=weeks, start=first, end=last, account=account or None,
                                                bidder=bidder, admin=admin)
            except ValueError as exc:
                return _err(str(exc))

    @app.get("/api/queue-counts")
    def api_queue_counts(request: Request, seen: int | None = None):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            since = _default_since()

            def classified(**scope):
                # Mail still waiting for classification may turn out to be ordinary, so it is
                # reported separately and never counted as a queue item.
                categories, summary = db.triage_counts(conn, since_iso=since, handled=False, **scope)
                waiting = categories.get("unclassified", 0)
                return {**summary, "actionable": max(0, summary["actionable"] - waiting), "waiting": waiting}

            counts = classified()
            # "latest" lets the browser remember what was seen; "new" counts actionable
            # queue items stored after that point.
            counts["latest"] = db.latest_message_pk(conn)
            if seen is not None:
                counts["new"] = classified(after_pk=max(seen, 0))["actionable"]
            return counts

    @app.get("/api/applications/today")
    def api_applications_today(request: Request):
        # Header count must work even when Settings or Admin management is used
        # to recover invalid configuration. This path never loads model settings.
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            if request.state.role=='bidder':
                return {'applications_today':payments.checked_today(conn,bidder_id=request.state.bidder_id)}
            return {"applications_today": payments.checked_today(conn)}

    @app.get("/api/mini/summary")
    def api_mini_summary(request: Request, details: bool = True, subjects: bool = False, seen: int | None = None):
        """Read-only status for OfferPath Mini. Admin only; it never marks anything read or handled."""
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            conn.execute("PRAGMA query_only=ON")
            conn.execute("BEGIN")
            data = mini_status.summary(conn, details=details, subjects=subjects, seen=seen)
        cfg = cfgmod.load()
        due = _sched["next_due"]
        # Same fields the header sync indicator reads from /api/status.
        data["sync"] = {"running": bool(_job["running"]), "ok": bool(_job.get("ok", True)), "message": _job.get("message") or "",
                        "updated_at": _mail_updated_at(), "auto": bool(cfg.watch.auto_check),
                        "interval_minutes": cfg.watch.interval_minutes,
                        "next_in": max(0, int(due - time.time())) if due else None}
        return data

    @app.get("/api/mini/interviews/{event_id}/meeting")
    def api_mini_meeting(event_id: int, request: Request):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        with db.session() as conn:
            url = mini_status.meeting_url(conn, event_id)
        return {"url": url} if url else _err("No meeting link.", 404)

    @app.get("/api/desktop/latest")
    def api_desktop_latest(request: Request):
        """The newest OfferPath desktop installer, the same one installed apps update to. Admin only."""
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        try:
            return desktop_release.latest()
        except desktop_release.FeedError as exc:
            return _err(f"{exc} Try again shortly, or open {desktop_release.RELEASES_URL}.", 502)

    @app.get("/api/bootstrap", response_model=BootstrapResponse)
    def api_bootstrap(request: Request, include_counts: bool = True):
        """Small, non-sensitive shell data shared by every React page."""
        if request.state.role == "bidder":
            return {"readiness":{"model":False,"accounts":False,"privacy_ack":True,"outlook":False},"counts":{},"taxonomy":[{"name":c.name,"label":c.label,"tier":c.tier} for c in CATEGORIES],"presets":[],"last_run":"","account_count":0}
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            accounts = db.list_accounts(conn)
            summary = db.queue_counts(conn, since_iso=_default_since()) if include_counts else {}
            state = _state(conn, accounts, summary)
            run = db.last_run(conn)
            if include_counts:
                summary["applications_today"] = payments.checked_today(conn)
        return {
            "readiness": {
                "model": state["llm_ready"],
                "accounts": state["has_accounts"],
                "privacy_ack": state["cfg"].privacy_ack,
                "outlook": bool(state["cfg"].outlook.client_id),
            },
            "counts": summary,
            "taxonomy": [{"name": c.name, "label": c.label, "tier": c.tier}
                         for c in CATEGORIES],
            "presets": [{"key": p.key, "name": p.name, "host": p.host,
                         "port": p.port, "use_ssl": p.use_ssl, "note": p.note,
                         "supported": p.supported} for p in PRESETS],
            "last_run": _fmt_run(run),
            "account_count": state["account_count"],
        }

    def bidder_message_allowed(conn, viewer, pk):
        scope,values=db.bidder_info_scope(viewer)
        return conn.execute("SELECT 1 FROM messages m JOIN accounts a ON a.id=m.account_id "
            +db.LATEST_CLASSIFICATION+" WHERE m.id=?"+scope,[pk,*values]).fetchone() is not None

    def bidder_inbox_summary(conn,viewer,*,since=None,account=None,search=None):
        _, summary = db.triage_counts(conn, bidder_id=viewer, since_iso=since, account_label=account, search=search)
        return summary

    @app.get('/inbox')
    def bidder_inbox_page():
        return frontend_page() or PlainTextResponse('Build the React console first.',status_code=503)

    @app.get("/api/inbox/alerts")
    def bidder_inbox_alerts(request: Request, after: datetime | None = None, after_id: int = Query(0, ge=0, le=2**63-1)):
        """A lightweight cursor over newly collected mail in the bidder's current inbox."""
        if request.state.role != "bidder":
            return _err("Bidder access required.", 403)
        if after is None:
            return {"cursor": {"after": datetime.now(timezone.utc).isoformat(), "after_id": 0}, "message": None}
        if after.tzinfo is None:
            return _err("The mail cursor needs a time zone.", 422)
        stamp = after.astimezone(timezone.utc).isoformat()
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            conn.execute("PRAGMA query_only=ON")
            newest = db.latest_bidder_mail_after(conn, request.state.bidder_id, stamp, after_id)
        if newest:
            return {"cursor": {"after": newest["fetched_at"], "after_id": newest["id"]}, "message": newest["id"]}
        return {"cursor": {"after": stamp, "after_id": after_id}, "message": None}

    @app.get("/api/triage", response_model=TriageResponse)
    def api_triage(request: Request, view: str = "queue", category: str | None = None,
                   account: str | None = None, days: int | None = None, q: str = Query(default="", max_length=200), live: bool = False):
        """Read the same bounded, body-free rows as the original console."""
        from .. import mail_threads

        if view not in ("queue", "all", "completed"):
            return _err("Unknown mail view.")
        q = q.strip()
        days = (-1 if q else 30) if days is None else days
        if days not in (-1, 0, 1, 2, 3, 7, 14, 30, 90):
            return _err("Choose a supported time range.")
        now = datetime.now(timezone.utc)
        # Match the Chicago accounting day used by Bidder management.
        since = None if days == -1 else (
            datetime.combine(now.astimezone(payments.ZONE).date(), datetime.min.time(), payments.ZONE).astimezone(timezone.utc)
            if days == 0 else now - timedelta(days=days)
        ).isoformat()
        handled = {"queue": False, "completed": True, "all": None}[view]
        viewer=request.state.bidder_id if request.state.role=='bidder' else None
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            if viewer:
                conn.execute('PRAGMA query_only=ON')
                conn.execute('BEGIN')
            rows = db.query_triaged(
                conn,
                categories=([category] if category else
                            None if viewer else
                            ACTIONABLE_CATEGORIES if view == "queue" else None),
                account_label=account,
                since_iso=since,
                handled=handled,
                limit=500,
                search=q,
                bidder_id=viewer,
            ) if viewer or view != "queue" or not category or category in ACTIONABLE_CATEGORIES else []
            marked = mail_threads.marked_messages(conn, [row["pk"] for row in rows], include_sent=not viewer)
            counts, summary = db.triage_counts(conn, since_iso=since, account_label=account,
                                        handled=handled, search=q,bidder_id=viewer)
            if view == "queue" and not viewer:
                counts = {name: count for name, count in counts.items() if is_queue_category(name)}
            if viewer:
                day=payments.today().isoformat()
                ids={r[0] for r in conn.execute("SELECT account_id FROM bidder_assignments WHERE bidder_id=? AND start_date<=? AND (end_date IS NULL OR end_date>=?)",(viewer,day,day))}
                accounts=[a for a in db.list_accounts(conn) if a.id in ids and a.enabled]
            else:
                accounts = db.list_accounts(conn)
        grouped: dict[str, list] = {tier: [] for tier in TIER_ORDER}
        timeline: list = []
        for row in rows:
            item = _decorate(row)
            item["has_conversation"] = row["pk"] in marked
            if viewer:item.update(open_url=None,provider_url=None)
            grouped[item["tier"]].append(item)
            timeline.append(item)
        cfg = cfgmod.load()
        due = _sched["next_due"] if cfg.watch.auto_check else None
        schedule = {"automatic": cfg.watch.auto_check, "running": bool(_job["running"]),
                    "next_at": datetime.fromtimestamp(due, timezone.utc).isoformat() if due else None}
        if viewer and live:
            reason = ('Automatic mail checks are off.' if not cfg.watch.auto_check else
                      'No active assigned mailboxes.' if not accounts else
                      'The mail classification model is not configured.' if not cfg.is_llm_ready() else None)
            enabled = reason is None
            if enabled:_live_inbox.heartbeat(viewer)
            schedule['live'] = _live_inbox.snapshot(enabled, reason)
            schedule['live']['updated_at'] = _inbox_updated_at(accounts, schedule['live'].get('last_checked_at')) if accounts else None
        return {
            "check_schedule": schedule,
            "view": view,
            "groups": ([{"tier": "all", "label": "Search results" if q else "Inbox", "items": timeline}] if timeline else [])
                      if viewer or q else
                      [{"tier": tier, "label": TIER_META[tier][0],
                        "items": grouped[tier]} for tier in TIER_ORDER if grouped[tier]],
            "summary": summary,
            "counts": counts,
            "accounts": [{"label": a.label, "enabled": a.enabled} for a in accounts],
            "selected_account": account,
            "selected_category": category,
            "days": days,
            "total": (counts.get(category, 0) if category else sum(counts.values())) if q else len(rows),
        }

    @app.get("/api/messages/{pk}", response_model=ReaderResponse)
    def api_message(pk: int, request: Request, conversation: bool = True):
        from .. import mail_threads
        from ..confirmation_counts import receipt_stamp

        with db.session() as conn:
            viewer=request.state.bidder_id if request.state.role=='bidder' else None
            conn.execute('PRAGMA query_only=ON')
            conn.execute('BEGIN')
            if viewer and not bidder_message_allowed(conn,viewer,pk):return _err('No such message.',404)
            row = db.get_triaged(conn, pk)
            if not row:
                return _err("No such message.", 404)
            body_html = bodyhtml.render_body(row["body_text"])
            sent_replies = [] if viewer or not conversation else replies.history(conn,pk)
            thread = None
            if conversation:
                related = mail_threads.related_messages(conn, row["account_id"], pk)
                messages = related[:mail_threads.LIMIT]
                sent = [] if viewer else mail_threads.sent_replies(conn, row["account_id"], [item["pk"] for item in messages])
                thread = {
                    "messages": [{
                        "pk": item["pk"], "subject": item["subject"] or "(no subject)",
                        "sender": item["from_name"] or item["from_addr"] or "Unknown sender",
                        "snippet": item["snippet"] or "", "sent_at": receipt_stamp(item["sent_at"]),
                        "date_display": _fmt_date(item["sent_at"]),
                    } for item in messages],
                    "sent": [{
                        "operation": item["operation"], "body": item["body"],
                        "sent_at": receipt_stamp(item["sent_at"]), "date_display": _fmt_date(item["sent_at"]),
                    } for item in sent[:mail_threads.LIMIT]],
                    "limited": len(related) > mail_threads.LIMIT or len(sent) > mail_threads.LIMIT,
                }
        message=_decorate(row)
        if viewer:message.update(open_url=None,provider_url=None)
        return {"message": message, "body_html": str(body_html), "replies":sent_replies, "conversation":thread,
                "original_html": bodyhtml.sanitize_original(row["original_html"]) if row["original_html"] else None}

    @app.get("/followups")
    def followups_page():
        return frontend_page() or PlainTextResponse("Build the React console first.", status_code=503)

    @app.get("/api/agent/followups")
    def assistant_followups(account_id: int | None = None):
        with db.session() as conn: return followups.list_followups(conn,account_id=account_id)

    @app.post("/api/agent/followups/{item_id}")
    def update_assistant_followup(item_id: str, body: followups.FollowupAction):
        try:
            with db.session() as conn: followups.update_state(conn,item_id,body)
            return {"ok":True}
        except ValueError as exc: return _err(str(exc),404)

    @app.get("/api/messages/{pk}/reply")
    def reply_context(pk: int, mode: Literal['reply','reply_all'] = 'reply'):
        try:
            with db.session() as conn: return replies.context(conn,pk,mode)
        except replies.ReplyError as exc: return _err(str(exc),exc.status)

    @app.post("/api/messages/{pk}/reply/attachments")
    async def stage_reply_attachment(pk: int, request: Request, name: str = Query(min_length=1, max_length=400)):
        data = await request.body()
        def stage():
            with db.session() as conn: row = replies.account_message(conn, pk)
            return reply_attachments.stage(pk, row['account_id'], name, request.headers.get('content-type'), data)
        try: return await asyncio.to_thread(stage)
        except replies.ReplyError as exc: return _err(str(exc), exc.status)
        except reply_attachments.AttachmentError as exc: return _err(str(exc), exc.status)

    @app.delete("/api/messages/{pk}/reply/attachments/{attachment_id}")
    def discard_reply_attachment(pk: int, attachment_id: str):
        try:
            with db.session() as conn: row = replies.account_message(conn, pk)
        except replies.ReplyError as exc: return _err(str(exc), exc.status)
        reply_attachments.discard(attachment_id, pk, row['account_id'])
        return {"ok": True}

    @app.post("/api/messages/{pk}/reply")
    def send_reply(pk: int, body: replies.ReplyBody):
        try: return replies.send(pk,body)
        except replies.ReplyError as exc: return _err(str(exc),exc.status)

    def _realtime_sync_state(conn):
        """{account_id: (live, last real-time sync, failure reason)}; live needs the background service."""
        from ..realtime.sync_status import failure_reason
        from ..realtime import storage as realtime_storage
        from ..realtime.settings import Settings as RealtimeSettings
        try:
            configured = RealtimeSettings.from_env().enabled
        except ValueError:
            configured = False
        try:
            rows = realtime_storage.status(conn)
        except sqlite3.Error:
            return {}
        state = {}
        for row in rows:
            stamp = None
            if row["last_sync"]:
                try:
                    stamp = datetime.fromtimestamp(float(row["last_sync"]), timezone.utc)
                except (TypeError, ValueError, OverflowError, OSError):
                    stamp = None
            state[row["account_id"]] = (configured and bool(row["enabled"]), stamp, failure_reason(row["last_error"]))
        return state

    def _latest(*stamps):
        """Latest valid instant; future values (clock skew, bad data) are ignored."""
        now = datetime.now(timezone.utc)
        valid = [stamp for stamp in stamps if stamp is not None and stamp <= now]
        return max(valid).isoformat() if valid else None

    @app.get("/api/accounts", response_model=AccountsResponse)
    def api_accounts():
        from ..mail_checkpoints import snapshot as checkpoint_snapshot
        with db.session() as conn:
            accounts = db.list_accounts(conn)
            last_checks = checkpoint_snapshot(conn, accounts)
            synced = _realtime_sync_state(conn)
            pending_reads = {(row[0], row[1]): row[2] for row in conn.execute(
                "SELECT account_id,mailbox,count(*) FROM outlook_read_tasks GROUP BY account_id,mailbox")}
        return {
            "accounts": [{
                "id": a.id, "label": a.label, "email": a.email,
                "provider": a.provider, "imap_host": a.imap_host,
                "imap_port": a.imap_port, "use_ssl": a.use_ssl,
                "folder": a.folder, "enabled": a.enabled,
                "last_checked_at": last_checks[a.id].isoformat() if last_checks[a.id] else None,
                # One "last synced" time: the latest full check or real-time collection.
                "last_synced_at": _latest(last_checks[a.id], synced.get(a.id, (False, None, None))[1]),
                "live": bool(a.enabled and synced.get(a.id, (False, None, None))[0]),
                "sync_error": synced.get(a.id, (False, None, None))[2] if a.enabled and synced.get(a.id, (False, None, None))[0] else None,
                "pending_read_updates": pending_reads.get((a.id, a.email.casefold()), 0) if a.provider == "outlook" else 0,
                "read_updates_need_permission": bool(
                    a.provider == "outlook" and pending_reads.get((a.id, a.email.casefold()))
                    and read_marking.needs_permission(a.id, a.email)),
            } for a in accounts],
            "outlook_ready": bool(cfgmod.load().outlook.client_id),
        }

    @app.get("/api/settings", response_model=SettingsResponse)
    def api_settings():
        cfg = cfgmod.load()
        return {
            "settings": {
                "llm": cfg.llm.model_dump(),
                "check": cfg.check.model_dump(),
                "watch": cfg.watch.model_dump(),
                "outlook": cfg.outlook.model_dump(),
                "privacy_ack": cfg.privacy_ack,
            },
            "rules": [rule.model_dump() for rule in cfg.prefilter_rules],
            "categories": [{"name": c.name, "label": c.label}
                           for c in CATEGORIES if c.name != UNCLASSIFIED],
            "config_path": str(cfgmod.config_path()),
            "db_path": str(cfgmod.db_path()),
        }

    @app.get("/", response_class=HTMLResponse)
    def dashboard(
        request: Request,
        view: str = "queue",
        category: str | None = None,
        account: str | None = None,
        days: int = Query(30, ge=1, le=3650),
    ):
        """One template, three views.

        queue     — unhandled act + reply only. The default: the daily to-do list.
        all       — everything, grouped by tier.
        completed — locally handled items, most recent first.
        """
        page = frontend_page()
        if page:
            return page
        if view not in ("queue", "all", "completed"):
            view = "queue"
        since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
        # Matches each view's own filter, so the category dropdown's counts
        # describe what is actually on screen rather than every message ever
        # stored regardless of Done state.
        view_handled = {"queue": False, "completed": True, "all": None}[view]

        with db.session() as conn:
            if view == "queue":
                rows = db.query_triaged(
                    conn,
                    categories=[category] if category else ACTIONABLE_CATEGORIES,
                    account_label=account,
                    since_iso=since,
                    handled=False,
                ) if not category or category in ACTIONABLE_CATEGORIES else []
            elif view == "completed":
                rows = db.query_triaged(
                    conn,
                    categories=[category] if category else None,
                    account_label=account,
                    since_iso=since,
                    handled=True,
                )
            else:
                rows = db.query_triaged(
                    conn,
                    categories=[category] if category else None,
                    account_label=account,
                    since_iso=since,
                )
            counts = db.category_counts(
                conn, since_iso=since, account_label=account, handled=view_handled
            )
            if view == "queue":
                counts = {name: count for name, count in counts.items() if is_queue_category(name)}
            summary = db.queue_counts(conn, since_iso=since, account_label=account)
            accounts = db.list_accounts(conn)
            last = db.last_run(conn)
            state = _state(conn, accounts)

        groups: dict[str, list] = {t: [] for t in TIER_ORDER}
        for row in rows:
            item = _decorate(row)
            groups[item["tier"]].append(item)

        return TEMPLATES.TemplateResponse(
            request,
            "dashboard.html",
            {
                "page": "triage",
                # Triage is the one page laid out in two panes; the rest are
                # single-column reading width and must stay that way.
                "main_class": "wide",
                "view": view,
                "groups": groups,
                "tier_order": TIER_ORDER,
                "tier_meta": TIER_META,
                "summary": summary,
                "categories": [c for c in CATEGORIES if counts.get(c.name)],
                "counts": counts,
                "accounts": accounts,
                "selected_category": category,
                "selected_account": account,
                "days": days,
                "total": len(rows),
                "last_run": _fmt_run(last),
                "unclassified_count": counts.get("unclassified", 0),
                **state,
            },
        )

    @app.get("/api/notifications")
    def api_notifications():
        """Urgent mail the browser has not announced yet.

        Does NOT mark anything as announced — the client does that via
        ``/api/notifications/ack`` only for the popups it actually managed to
        construct. Marking here instead, before the client had a chance to try,
        would permanently lose an alert to a denied permission, a constructor
        error, or the tab closing mid-flight.
        """
        with db.session() as conn:
            rows = db.pending_notifications(conn, URGENT_CATEGORIES, since_iso=_default_since())
            items = [
                {
                    "pk": r["pk"],
                    "category": r["category"],
                    "title": label_of(r["category"]),
                    "who": r["company"] or r["role"] or r["subject"],
                    "summary": r["summary"] or r["subject"],
                    "deadline": _fmt_deadline(r["deadline"]),
                    # No deep link exists for this provider (e.g. non-Gmail
                    # IMAP) — fall back to the queue rather than a null URL.
                    "url": _open_link(r)[0] or "/?view=queue",
                }
                for r in rows
            ]
        return {"ok": True, "items": items}

    @app.post("/api/notifications/ack")
    def api_notifications_ack(pks: list[int]):
        """Mark only the popups the browser actually managed to show."""
        if pks:
            with db.session() as conn:
                db.mark_announced(conn, pks)
        return {"ok": True}

    @app.post("/api/messages/{pk}/handled")
    def api_set_handled(pk: int, request: Request, done: bool = True):
        """Local Done / Undo. Never touches the provider mailbox.

        Returns the recomputed headline counts so the page can update its
        badges in place. Reloading to refresh three numbers meant re-running
        every dashboard query and rebuilding the whole card list on each click.
        """
        viewer=request.state.bidder_id if request.state.role=='bidder' else None
        with db.session() as conn:
            if viewer:conn.execute('BEGIN IMMEDIATE')
            row = db.get_message(conn, pk)
            if not row:
                return _err("No such message.", 404)
            if viewer and not bidder_message_allowed(conn,viewer,pk):return _err('No such message.',404)
            db.set_handled(conn, pk, done)
            summary = bidder_inbox_summary(conn,viewer,since=_default_since()) if viewer else db.queue_counts(conn, since_iso=_default_since())
        return {
            "ok": True,
            "message": "Marked done." if done else "Restored to the queue.",
            "pk": pk,
            "done": done,
            "summary": summary,
        }

    @app.post("/api/messages/clear-queue")
    def api_clear_queue(request: Request, body: QueueClearBody | None = None):
        if request.state.role != "admin":return _err("Admin access required.",403)
        with db.session() as conn:
            result = queue_actions.clear(conn,str(body.operation) if body and body.operation else None)
            summary = db.queue_counts(conn, since_iso=_default_since())
        count = result['count']
        return {"ok":True, **result, "summary":summary,
                "message":("This Queue action was already processed. No additional messages were changed." if result['replayed'] else
                           f"Marked {count} queued messages as done." if count else "Your queue is already clear.")}

    @app.post("/api/messages/clear-queue/{operation}/undo")
    def api_restore_queue(operation: UUID, request: Request):
        if request.state.role != "admin":return _err("Admin access required.",403)
        with db.session() as conn:
            count = queue_actions.restore(conn,str(operation))
            summary = db.queue_counts(conn,since_iso=_default_since())
        return {"ok":True,"count":count,"summary":summary,
                "message":f"Restored {count} messages." if count else "Nothing left to restore from this action."}

    @app.post("/api/messages/undo-last")
    def api_undo_last():
        """Restore the most recent completion, including a bulk action as a batch."""
        with db.session() as conn:
            row = queue_actions.undo_last(conn)
            if not row:
                return {"ok": True, "pk": None, "count":0,"message": "Nothing to undo."}
            summary = db.queue_counts(conn, since_iso=_default_since())
        subject = (row["subject"] or "").strip()
        message = (f"Restored {row['count']} messages." if row['bulk'] else
                   f"Restored “{subject[:60]}”." if subject else "Restored to the queue.")
        return {"ok":True,"pk":row['pk'],"count":row['count'],"message":message,"summary":summary}

    @app.get("/api/messages/{pk}/reader", response_class=HTMLResponse)
    def api_message_reader(request: Request, pk: int):
        """The right-hand pane for one message, rendered server-side.

        Sending this with the page instead — a hidden block per row — put half
        the document's bytes into detail for mail the reader looks at one at a
        time, which is the same trade already rejected for bodies. Fetching it
        on selection also keeps every formatted value coming from the same
        template as the list, rather than being rebuilt in JavaScript.
        """
        with db.session() as conn:
            row = db.get_triaged(conn, pk)
            if not row:
                return HTMLResponse("<p class=\"reader-placeholder\">No such message.</p>", 404)
            state = _state(conn)
        return TEMPLATES.TemplateResponse(
            request,
            "reader.html",
            {
                "i": _decorate(row),
                "llm_ready": state["llm_ready"],
                # Rendered here rather than in the template: it is escaping
                # work on hostile input, which belongs in tested code and not
                # in a filter chain.
                "body_html": bodyhtml.render_body(row["body_text"]),
            },
        )

    @app.get("/api/messages/{pk}/body")
    def api_message_body(pk: int):
        """The stored body on its own, as JSON.

        The console no longer calls this — the reader fragment above arrives
        with the body already in it, in one round trip instead of two. Kept
        because it is the one way to read a stored body without asking for a
        page of markup around it.
        """
        with db.session() as conn:
            body = db.get_message_body(conn, pk)
        if body is None:
            return _err("No such message.", 404)
        return {"ok": True, "body": body}

    @app.get("/accounts", response_class=HTMLResponse)
    def accounts_page(request: Request):
        page = frontend_page()
        if page:
            return page
        with db.session() as conn:
            accounts = db.list_accounts(conn)
            state = _state(conn, accounts)
        return TEMPLATES.TemplateResponse(
            request,
            "accounts.html",
            {
                "page": "accounts",
                "accounts": accounts,
                "presets": [p for p in PRESETS],
                "outlook_ready": bool(state["cfg"].outlook.client_id),
                **state,
            },
        )

    @app.get("/settings", response_class=HTMLResponse)
    def settings_page(request: Request):
        page = frontend_page()
        if page:
            return page
        if request.state.role == "bidder":
            return PlainTextResponse("Build the React console first.", status_code=503)
        state = _state()
        return TEMPLATES.TemplateResponse(
            request,
            "settings.html",
            {
                "page": "settings",
                "categories": [c for c in CATEGORIES if c.name != "unclassified"],
                "config_path": str(cfgmod.config_path()),
                "db_path": str(cfgmod.db_path()),
                **state,
            },
        )

    # --------------------------------------------------------------------- api

    @app.post("/api/check")
    def api_check(body: CheckBody):
        state = _state()
        if not state["has_accounts"]:
            return _err("Add a mail account first.")
        if body.mode == "mail" and not state["llm_ready"]:
            return _err("The model endpoint is not configured yet.")
        if not _job_lock.acquire(blocking=False):
            return _err("A check is already running.", 409)
        # Check now syncs calendar events with mail, like scheduled checks.
        _run_check(body, include_calendar=True)
        return {"ok": True}

    @app.post("/api/reclassify")
    def api_reclassify(body: ReclassifyBody):
        """Retry the mail that came back unclassified.

        Shares the check's lock and status block — the two both write
        classifications and drive the same progress UI, so they must not
        overlap.
        """
        if not _state()["llm_ready"]:
            return _err("The model endpoint is not configured yet.")
        with db.session() as conn:
            waiting = db.messages_in_categories(
                conn,
                [UNCLASSIFIED],
                pks=body.pks or None,
                account_label=body.account,
                since_iso=(
                    (datetime.now(timezone.utc) - timedelta(days=body.days)).isoformat()
                    if body.days
                    else None
                ),
            )
        if not waiting:
            return _err("Nothing is waiting to be re-classified.", 404)
        if not _job_lock.acquire(blocking=False):
            return _err("A check is already running.", 409)
        _run_reclassify(body)
        return {"ok": True, "count": len(waiting)}

    def _mail_updated_at():
        """Most recent mail collection in this workspace: a full check or real-time sync."""
        from ..mail_checkpoints import snapshot
        try:
            with db.session() as conn:
                accounts = db.list_accounts(conn, only_enabled=True)
                checks = [stamp for stamp in snapshot(conn, accounts).values() if stamp]
                syncs = [datetime.fromtimestamp(value, timezone.utc)
                         for value in realtime_coverage.last_syncs(conn).values() if value]
        except Exception:  # noqa: BLE001 - status must stay available
            return None
        return _latest(*checks, *syncs)

    @app.get("/api/status")
    def api_status():
        cfg = cfgmod.load()
        due = _sched["next_due"]
        return {
            **_job,
            "updated_at": _mail_updated_at(),
            "completion_id": _job["completion_id"],
            "auto": cfg.watch.auto_check,
            "interval_minutes": cfg.watch.interval_minutes,
            # Seconds remaining, so the browser never has to trust its own clock
            # agreeing with the server's.
            "next_in": max(0, int(due - time.time())) if due else None,
            "stage_elapsed": (
                max(0, int(time.time() - _job["stage_started"]))
                if _job["running"] and _job.get("stage_started") else None
            ),
        }

    @app.post("/api/autocheck")
    def api_autocheck(enabled: bool):
        with cfgmod.update_lock():
            cfg = cfgmod.load()
            cfg.watch.auto_check = enabled
            cfgmod.save(cfg)
            _reschedule(cfg)
            if not enabled:
                return {"ok": True, "message": "Automatic checks turned off."}
            return {
                "ok": True,
                "message": f"Checking automatically every {cfg.watch.interval_minutes} min.",
            }

    @app.get("/api/preset")
    def api_preset(email: str):
        preset = guess_from_email(email)
        if not preset:
            return {"ok": True, "preset": None}
        return {
            "ok": True,
            "preset": {
                "key": preset.key,
                "name": preset.name,
                "host": preset.host,
                "port": preset.port,
                "use_ssl": preset.use_ssl,
                "note": preset.note,
                "supported": preset.supported,
            },
        }

    @app.post("/api/accounts")
    def api_add_account(body: AccountBody):
        label = body.label.strip()
        if not label or not body.email.strip() or not body.host.strip():
            return _err("Label, email and IMAP host are all required.")
        with db.session() as conn:
            if db.get_account(conn, label):
                return _err(f"An account labelled “{label}” already exists.")
        try:
            secrets.set_account_password(label, body.password)
        except secrets.SecretError as exc:
            return _err(str(exc))
        try:
            IMAPSource(
                host=body.host,
                port=body.port,
                username=body.email,
                password=secrets.get_account_password(label),
                use_ssl=body.use_ssl,
                folder=body.folder,
            ).test()
        except (SourceError, secrets.SecretError) as exc:
            try:
                secrets.delete_account_password(label)
            except secrets.SecretError as cleanup_error:
                return _err(f"{exc} Could not remove the stored credential: {cleanup_error}")
            return _err(str(exc))

        with db.session() as conn:
            db.add_account(
                conn,
                label=label,
                email=body.email.strip(),
                imap_host=body.host.strip(),
                imap_port=body.port,
                use_ssl=body.use_ssl,
                folder=body.folder or "INBOX",
            )
        return {"ok": True, "message": f"Connected to {body.email}."}

    @app.get("/api/accounts/{label}/outgoing")
    def outgoing_settings(label: str):
        try:
            with db.session() as conn:return outgoing.public_settings(conn,label)
        except outgoing.OutgoingError as exc:return _err(str(exc),400)

    @app.post("/api/accounts/{label}/outgoing")
    def save_outgoing_settings(label: str, body: outgoing.Settings):
        try:
            with db.session() as conn:outgoing.save_settings(conn,label,body)
            return {"ok":True,"message":"Outgoing mail connected. No test email was sent."}
        except outgoing.OutgoingError as exc:return _err(str(exc),400)

    def _clear_sync_failure(conn, account_id):
        """A fresh sign-in makes the old sync error obsolete; never fail the reconnect."""
        from ..realtime import sync_status
        try:
            sync_status.clear_failure(conn, account_id)
        except sqlite3.Error:
            logging.getLogger(__name__).debug("Could not clear the sync warning.", exc_info=True)

    @app.post("/api/accounts/{label}/reconnect")
    def api_reconnect_imap(label: str, body: ImapReconnectBody):
        with db.session() as conn:
            account = db.get_account(conn, label)
        if not account:
            return _err("No such account.", 404)
        if account.provider != "imap":
            return _err("Use Microsoft sign-in to reconnect this account.")
        password = secrets.clean_password(body.password)
        if not password:
            return _err("Enter a new app password.")
        try:
            secrets.check_ascii(password)
            # Test the candidate directly; failed authentication must never
            # overwrite a credential that another mail check may still use.
            IMAPSource(
                host=account.imap_host, port=account.imap_port,
                username=account.email, password=password,
                use_ssl=account.use_ssl, folder=account.folder,
            ).test()
            with db.session() as conn:
                current = db.get_account(conn, label)
                if not current or current != account:
                    return _err("The account changed while reconnecting. Try again.", 409)
                secrets.set_account_password(label, password)
                _clear_sync_failure(conn, current.id)
        except (SourceError, secrets.SecretError) as exc:
            return _err(str(exc))
        return {"ok": True, "message": f"Reconnected {account.email}."}

    @app.post("/api/accounts/{label}/test")
    def api_test_account(label: str):
        with db.session() as conn:
            account = db.get_account(conn, label)
        if not account:
            return _err("No such account.", 404)
        from ..realtime import sync_status
        cfg = cfgmod.load()
        try:
            build_source(account, cfg).test()
        except (SourceError, secrets.SecretError, outlook_auth.OutlookAuthError) as exc:
            return _err(str(exc))
        try:
            with db.session() as conn:
                failed = sync_status.pending_failure(conn, account.id)
        except sqlite3.Error:
            failed = False  # real-time status is optional
        if failed is False:
            return {"ok": True, "message": "Connection OK."}
        # Signing in worked but the live sync is failing: read the same window it reads, so
        # the test answers whether mail can actually be collected.
        started = datetime.now(timezone.utc)
        since = (min(started, datetime.fromtimestamp(failed, timezone.utc)) - timedelta(minutes=3)
                 if failed else started - timedelta(days=max(1, cfg.check.lookback_days)))
        try:
            pipeline.fetch_account(account, since, cfg)
        except Exception as exc:  # noqa: BLE001 - report exactly why collection fails
            return _err(f"Sign-in works, but reading new mail still fails: {exc}"[:600])
        with db.session() as conn:
            sync_status.clear_failure(conn, account.id)
        return {"ok": True, "message": "Connection OK. New mail can be read, so the sync warning was cleared."}

    @app.post("/api/accounts/{label}/toggle")
    def api_toggle_account(label: str, enabled: bool):
        with db.session() as conn:
            if not db.set_account_enabled(conn, label, enabled):
                return _err("No such account.", 404)
        return {"ok": True, "message": ("Enabled" if enabled else "Paused") + f" {label}."}

    @app.post("/api/accounts/{label}/delete")
    def api_delete_account(label: str):
        with db.session() as conn:
            if not db.get_account(conn, label):
                return _err("No such account.", 404)
        # Keep the account recoverable if credential cleanup cannot finish.
        try:
            secrets.delete_account_password(label)
            outlook_auth.delete_cache(label)
        except (secrets.SecretError, outlook_auth.OutlookAuthError) as exc:
            return _err(str(exc))
        with db.session() as conn:
            db.remove_account(conn, label)
        return {"ok": True, "message": f"Removed {label}."}

    def _bidder_assigned_to_account(conn, bidder_id, account_id):
        day = payments.today().isoformat()
        return bool(conn.execute(
            "SELECT 1 FROM bidder_assignments WHERE account_id=? AND bidder_id=? AND start_date<=? AND (end_date IS NULL OR end_date>=?)",
            (account_id, bidder_id, day, day),
        ).fetchone())

    @app.get("/api/accounts/{account_id}/profile")
    def api_account_profile(account_id: int, request: Request):
        with db.session() as conn:
            if request.state.role == "bidder" and not _bidder_assigned_to_account(conn, request.state.bidder_id, account_id):
                return _err("No such account.", 404)
            if not db.get_account_by_id(conn, account_id):
                return _err("No such account.", 404)
            fields = account_profiles.profile(conn, account_id) or {}
            data = {"text": fields.get("text"), "resume": account_profiles.resume_meta(conn, account_id)}
            if request.state.role == "bidder":
                data["update"] = account_profiles.pending_update(conn, request.state.bidder_id, account_id)
                if data["update"] and data["update"]["text"]:
                    data["previous_text"] = account_profiles.confirmed_text(conn, request.state.bidder_id, account_id)
            else:
                data["readers"] = account_profiles.readers(conn, account_id)
        return data

    @app.get("/api/profile-updates")
    def api_profile_updates(request: Request):
        """Accounts whose resume or info changed since this bidder last confirmed them."""
        if request.state.role != "bidder":
            return _err("Bidder access required.", 403)
        with db.session(read_deadline=page_read_deadline(request)) as conn:
            return {"updates": account_profiles.pending_updates(conn, request.state.bidder_id)}

    @app.post("/api/accounts/{account_id}/profile/confirm")
    def api_confirm_account_profile(account_id: int, body: account_profiles.ProfileConfirm, request: Request):
        if request.state.role != "bidder":
            return _err("Bidder access required.", 403)
        try:
            with db.session() as conn, db.atomic_write(conn):
                account_profiles.confirm(conn, request.state.bidder_id, account_id, body.version)
        except LookupError:
            return _err("No such account.", 404)
        except (FileExistsError, account_profiles.ProfileError) as exc:
            return _err(str(exc), 409)
        return {"ok": True}

    @app.post("/api/accounts/{account_id}/profile")
    def api_save_account_profile(account_id: int, body: account_profiles.ProfileText, request: Request):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        with db.session() as conn:
            if not db.get_account_by_id(conn, account_id):
                return _err("No such account.", 404)
            account_profiles.save_profile(conn, account_id, body)
        return {"ok": True, "message": "Profile info saved."}

    @app.post("/api/accounts/{account_id}/resume")
    def api_upload_account_resume(account_id: int, body: account_profiles.ResumeUpload, request: Request):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        with db.session() as conn:
            if not db.get_account_by_id(conn, account_id):
                return _err("No such account.", 404)
            try:
                revision = account_profiles.save_resume(conn, account_id, body)
            except account_profiles.ProfileError as exc:
                return _err(str(exc))
        return {"ok": True, "message": "Resume uploaded.", "revision": revision}

    @app.post("/api/accounts/{account_id}/resume/remove")
    def api_remove_account_resume(account_id: int, request: Request):
        if request.state.role != "admin":
            return _err("Admin access required.", 403)
        with db.session() as conn:
            if not db.get_account_by_id(conn, account_id):
                return _err("No such account.", 404)
            account_profiles.remove_resume(conn, account_id)
        return {"ok": True, "message": "Resume removed."}

    @app.get("/api/accounts/{account_id}/resume")
    def api_download_account_resume(account_id: int, request: Request):
        with db.session() as conn:
            if request.state.role == "bidder" and not _bidder_assigned_to_account(conn, request.state.bidder_id, account_id):
                return _err("No such account.", 404)
            if not db.get_account_by_id(conn, account_id):
                return _err("No such account.", 404)
            resume = account_profiles.resume_bytes(conn, account_id)
            if resume and request.state.role == "bidder" and request.method == "GET":
                account_profiles.record_download(conn, request.state.bidder_id, account_id)
        if not resume:
            return _err("No resume uploaded.", 404)
        return Response(resume["data"], media_type=resume["content_type"],
                         headers={"Content-Disposition": f'attachment; filename="{resume["filename"]}"',
                                  "Cache-Control": "private, no-store"})

    def _drain_read_updates(label):
        """Apply queued Outlook read updates right after a reconnect grants access.

        Runs on the sign-in thread after the connection is reported, so a slow or
        failing Graph call never changes the sign-in result. Collection also
        drains this queue, and both sides are idempotent.
        """
        try:
            with db.session() as conn:
                account = db.get_account(conn, label)
                if not account or account.provider != "outlook":
                    return
                guard = current_commit_guard()
                for warning in read_marking.drain(conn, account, build_source(account, cfgmod.load()),
                                                  guard or (lambda: None)):
                    logging.getLogger(__name__).warning(warning)
        except Exception:  # noqa: BLE001 - the next mail check retries
            logging.getLogger(__name__).warning("Outlook read updates will retry on the next check.", exc_info=True)

    # ------------------------------------------------------- outlook sign-in

    @app.post("/api/outlook/start")
    def api_outlook_start(body: OutlookStartBody):
        cfg = cfgmod.load()
        if not cfg.outlook.client_id:
            return _err(
                "No Microsoft application client ID configured. Add one under "
                "Settings → Outlook before connecting an account."
            )
        label = body.label.strip()
        if not label:
            return _err("Give the account a label first.")
        with db.session() as conn:
            existing = db.get_account(conn, label)
            if existing and not (body.reconnect and existing.provider == "outlook"):
                return _err(f"An account labelled “{label}” already exists.")
            if body.reconnect and not existing:
                return _err("This Outlook account no longer exists.",404)

        # A new attempt supersedes whatever was in flight — for this label or
        # any other — so two browser tabs, or a restarted attempt, cannot leave
        # an orphaned thread polling Microsoft after the user has moved on.
        old = _outlook.get("pending")
        if old is not None:
            outlook_auth.abort(old)

        try:
            pending = (outlook_auth.begin_device_flow(label, cfg.outlook.client_id, calendar_write=True)
                       if body.calendar_write else outlook_auth.begin_device_flow(label, cfg.outlook.client_id))
        except outlook_auth.OutlookAuthError as exc:
            return _err(str(exc))
        pending.defer_cache_save = True

        with _outlook_lock:
            _outlook.update(
                pending=pending, active_id=pending.id, state="waiting", message="", email=""
            )

        def wait():
            flow_id = pending.id
            connected = False
            try:
                email = outlook_auth.complete_device_flow(pending)
                # Publish only this flow's candidate cache after checking ownership.
                # Stale flows must never delete or overwrite another flow's cache.
                with (auth_flows.persistence(pending) if shared else nullcontext()), _outlook_lock:
                    if _outlook.get("active_id") != flow_id:
                        return
                    with db.session() as conn:
                        current = db.get_account(conn, label)
                        if body.reconnect and (not current or not email or email.casefold() != current.email.casefold()):
                            _outlook.update(pending=None,state="failed",message="Reconnect using the same Microsoft account. Existing calendar data is preserved.")
                            return
                        if pending.completed_cache is not None:
                            if shared and (guard := current_commit_guard()) is not None:
                                guard()
                            outlook_auth.save_cache(label, pending.completed_cache)
                        if not current:
                            if shared and (guard := current_commit_guard()) is not None:
                                guard()
                            db.add_account(
                                conn, label=label, email=email or label, provider="outlook"
                            )
                    with db.session() as conn:
                        reconnected = db.get_account(conn, label)
                        if reconnected:
                            _clear_sync_failure(conn, reconnected.id)
                    _outlook.update(
                        pending=None, state="connected", email=email,
                        message=f"Connected {email}.",
                    )
                    connected = True
            except Exception as exc:  # noqa: BLE001 - surface polling and persistence failures
                with _outlook_lock:
                    if _outlook.get("active_id") == flow_id:
                        message = str(exc) if isinstance(exc, outlook_auth.OutlookAuthError) else f"{type(exc).__name__}: {exc}"
                        _outlook.update(pending=None, state="failed", message=message)
            if connected:
                _drain_read_updates(label)

        if shared:
            try:
                auth_flows.start(pending, wait)
            except RuntimeError as exc:
                outlook_auth.abort(pending)
                with _outlook_lock:
                    if _outlook.get("active_id") == pending.id:
                        _outlook.update(pending=None, active_id=None, state="failed", message=str(exc))
                return _err(str(exc), 503)
        elif current_workspace() is not None:
            start_workspace_thread(wait, daemon=True)
        else:
            threading.Thread(target=wait, daemon=True).start()
        return {
            "ok": True,
            "user_code": pending.user_code,
            "verification_uri": pending.verification_uri,
        }

    @app.get("/api/outlook/status")
    def api_outlook_status():
        pending = _outlook.get("pending")
        if pending is not None and pending.expired:
            # Stop the background thread, not just the state the UI reads —
            # otherwise it keeps polling Microsoft for up to its own ~15 min
            # server-side expiry with nothing left to report the result to.
            with _outlook_lock:
                if _outlook.get("pending") is pending:
                    outlook_auth.abort(pending)
                    _outlook.update(
                        pending=None, active_id=None, state="failed",
                        message="The sign-in code expired. Start again.",
                    )
            pending = None
        return {
            "state": _outlook["state"],
            "message": _outlook["message"],
            "email": _outlook["email"],
            "user_code": pending.user_code if pending else "",
            "verification_uri": pending.verification_uri if pending else "",
        }

    @app.post("/api/outlook/cancel")
    def api_outlook_cancel():
        with _outlook_lock:
            if _outlook["state"] == "connected":
                # The sign-in finished first; the account exists and is kept.
                return {"ok": True, "message": "Already connected."}
            pending = _outlook.get("pending")
            if pending is not None:
                outlook_auth.abort(pending)              # unblocks the background thread
            _outlook.update(pending=None, active_id=None, state="idle", message="", email="")
        return {"ok": True, "message": "Sign-in cancelled."}

    @app.post("/api/settings")
    def api_settings(body: SettingsBody):
        with cfgmod.update_lock():
            cfg = cfgmod.load()
            data = cfg.model_dump()
            for field in (
                "base_url", "model", "batch_size", "max_body_chars", "concurrency",
                "timeout_seconds", "classification_deadline_seconds",
            ):
                value = getattr(body, field)
                if value is not None:
                    data["llm"][field] = value
            if body.check_mode is not None:
                data["check"]["mode"] = body.check_mode
            if body.lookback_days is not None:
                data["check"]["lookback_days"] = body.lookback_days
            if body.retain_days is not None:
                data["check"]["retain_days"] = body.retain_days
            if body.interval_minutes is not None:
                data["watch"]["interval_minutes"] = body.interval_minutes
            if body.other_interval_minutes is not None:
                data["watch"]["other_interval_minutes"] = body.other_interval_minutes
            if body.auto_check is not None:
                data["watch"]["auto_check"] = body.auto_check
            if body.outlook_client_id is not None:
                data["outlook"]["client_id"] = body.outlook_client_id.strip()
            if body.privacy_ack is not None:
                data["privacy_ack"] = body.privacy_ack
            try:
                cfg = cfgmod.Config.model_validate(data)
            except Exception as exc:  # noqa: BLE001 - pydantic's own message is the useful bit
                detail = getattr(exc, "errors", None)
                msg = detail()[0]["msg"] if callable(detail) and detail() else str(exc)
                return _err(msg)
            cfgmod.save(cfg)
            _reschedule(cfg)  # a changed interval takes effect immediately
            return {"ok": True, "message": "Settings saved."}

    @app.post("/api/settings/test")
    def api_settings_test():
        from ..llm import LLMClient, LLMError

        cfg = cfgmod.load()
        if not cfg.is_llm_ready():
            return _err("Set the model server URL and model first.")
        try:
            with LLMClient.from_config(cfg.llm) as client:
                reply = client.ping()
        except LLMError as exc:
            return _err(str(exc))
        return {"ok": True, "message": f"{client.model} replied: {reply.strip()[:120]}"}

    @app.get("/api/settings/model")
    def api_settings_model():
        """Which model the next check would use, without sending it any work."""
        cfg = cfgmod.load()
        if not cfg.is_llm_ready():
            return {"model": None, "loaded": False, "message": "Set the model server URL and model first."}
        return {"model": cfg.llm.model, "loaded": True, "message": "Configured and ready."}

    @app.get("/api/settings/models")
    def api_settings_models(base_url: str = ""):
        """Model ids the server at ``base_url`` offers, for a Settings picklist.

        Takes the URL as a query param (not the saved config) so the list can
        be fetched while the admin is still editing, before saving.
        """
        from ..llm import LLMError, list_models

        try:
            return {"models": list_models(base_url)}
        except LLMError as exc:
            return _err(str(exc))

    @app.post("/api/rules")
    def api_add_rule(body: RuleBody):
        with cfgmod.update_lock():
            if body.category not in {c.name for c in CATEGORIES} or body.category == UNCLASSIFIED:
                return _err("Choose one of the listed categories.")
            if not (body.sender or body.sender_domain or body.subject_contains):
                return _err("A rule needs at least one condition.")
            cfg = cfgmod.load()
            cfg.prefilter_rules.append(cfgmod.PrefilterRule(**body.model_dump()))
            cfgmod.save(cfg)
            return {"ok": True, "message": "Rule added."}

    @app.post("/api/rules/{index}/delete")
    def api_delete_rule(index: int):
        with cfgmod.update_lock():
            cfg = cfgmod.load()
            if not 0 <= index < len(cfg.prefilter_rules):
                return _err("No such rule.", 404)
            cfg.prefilter_rules.pop(index)
            cfgmod.save(cfg)
            return {"ok": True, "message": "Rule removed."}

    @app.get("/{path:path}", include_in_schema=False)
    def frontend_route(path: str):
        if path == "api" or path.startswith("api/"):
            return _err("Not found.", 404)
        # Let the SPA own deep links only after it has been built. The legacy
        # template UI remains available in editable Python installs until then.
        if FRONTEND_DIST.is_dir() and (FRONTEND_DIST / "index.html").is_file():
            index = (FRONTEND_DIST / "index.html").resolve()
            requested = (FRONTEND_DIST / path).resolve()
            if requested.is_relative_to(FRONTEND_DIST.resolve()) and requested.is_file():
                return FileResponse(requested)
            return FileResponse(index, headers={"Cache-Control": "no-cache, must-revalidate"})
        return JSONResponse({"ok": False, "error": "Not found."}, status_code=404)

    from .security import install_http_boundary
    install_http_boundary(app, secure_cookies=secure_cookies, legacy_scripts=True)
    return app


def _short_date(dt: datetime) -> str:
    # %-d is not portable to Windows; strip the zero by hand.
    return dt.strftime("%b %d").replace(" 0", " ")


def _fmt_date(value: str | None) -> str:
    """Relative date that stays sensible for future timestamps.

    A mail dated slightly ahead of the local clock (skewed sender, timezone edge)
    must not render as "-1 days ago".
    """
    if not value:
        return "—"
    try:
        dt = datetime.fromisoformat(value)
    except ValueError:
        return value[:16]
    # Stored dates are UTC — ``date_utc`` as a naive value, ``fetched_at`` with an
    # offset. Convert to local time before comparing against the local clock,
    # or "today" and "Yesterday" flip at the wrong hour and times read as UTC.
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    dt = dt.astimezone().replace(tzinfo=None)
    now = datetime.now()
    days = (dt.date() - now.date()).days

    if days > 0:
        if days == 1:
            return "Tomorrow"
        return f"In {days} days" if days < 7 else _short_date(dt)
    if days == 0:
        return dt.strftime("%H:%M")
    if days == -1:
        return "Yesterday"
    if days > -7:
        return f"{-days} days ago"
    return _short_date(dt)


def _fmt_deadline(value: str | None) -> str:
    """Deadlines are what the queue is really about, so they say how long is left."""
    if not value:
        return ""
    try:
        due = datetime.strptime(value, "%Y-%m-%d").date()
    except ValueError:
        return value
    days = (due - datetime.now().date()).days
    if days < 0:
        return f"Overdue — was {_short_date(datetime.combine(due, datetime.min.time()))}"
    if days == 0:
        return "Due today"
    if days == 1:
        return "Due tomorrow"
    if days < 7:
        return f"Due in {days} days"
    return f"Due {_short_date(datetime.combine(due, datetime.min.time()))}"


def _decorate(row) -> dict:
    """Add the display-only fields the templates read.

    Shared by the list and the reader so a date, a deadline or an open link is
    formatted once, by one piece of code, however it reaches the page.
    """
    item = dict(row)
    item["tier"] = tier_of(row["category"])
    item["category_label"] = label_of(row["category"])
    item["date_estimated"] = not bool(row["date_utc"])
    item["date_display"] = _fmt_date(row["date_utc"] or item.get("fetched_at"))
    item["deadline_display"] = _fmt_deadline(row["deadline"])
    item["open_url"], item["open_label"] = _open_link(row)
    return item


def _open_link(row) -> tuple[str | None, str]:
    """Prefer the provider's own deep link.

    IMAP has no equivalent, but Gmail's web UI supports searching by
    Message-ID, so that link only gets built when the account's own IMAP host
    is actually Gmail/Google Workspace — never assumed for Yahoo, iCloud,
    Fastmail or any other IMAP provider, which have no equivalent URL scheme.
    Those get no link at all: a card with no working deep link is confusing,
    but a wrong one that opens someone else's inbox is worse.
    """
    keys = row.keys()
    url = row["provider_url"] if "provider_url" in keys else None
    provider = (row["provider"] if "provider" in keys else "imap") or "imap"
    if url:
        return url, "Open in Outlook" if provider == "outlook" else "Open original"

    host = ((row["imap_host"] if "imap_host" in keys else "") or "").lower()
    if "gmail" in host or "google" in host:
        # /u/0/ is whichever Google account is signed in first, which is not
        # necessarily this mailbox; authuser names the account explicitly.
        email = (row["account_email"] if "account_email" in keys else "") or ""
        account = f"?authuser={quote(email, safe='')}" if email else ""
        return (
            f"https://mail.google.com/mail/{account}#search/in%3Aanywhere%20rfc822msgid:"
            f"{quote(row['message_id'])}",
            "Open in Gmail",
        )
    return None, ""


def _fmt_run(row) -> str:
    if not row:
        return "Never checked"
    try:
        when = datetime.fromisoformat(row["finished_at"]).astimezone().strftime("%H:%M")
    except (ValueError, TypeError):
        return "Never checked"
    return f"Last checked {when} · {row['fetched']} messages"
