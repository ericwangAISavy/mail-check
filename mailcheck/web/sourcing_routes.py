"""Native sheet endpoints. Resolve ownership before any read, export or mutation."""

from typing import Annotated, Literal
import sqlite3
import uuid
from datetime import date
from fastapi import APIRouter, Request, HTTPException, Query
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, model_validator
from .. import account_profiles, db, native_sourcing as sheets, sourcing_csv, payments

Text = Annotated[str, Field(max_length=50_000)]
Key = Annotated[str, Field(min_length=1, max_length=64)]


class BlockedCompanies(BaseModel):
    companies: list[Annotated[str, Field(min_length=1,max_length=200)]] = Field(max_length=1000)


class CompanyLimits(BaseModel):
    model_config = ConfigDict(extra="forbid")
    completed_period: Literal["30_days", "permanent"]


class BlockInterviewCompany(BaseModel):
    model_config = ConfigDict(extra="forbid")
    event_id: int = Field(gt=0)
    company: str = Field(min_length=1, max_length=200)


class RoleKeywords(BaseModel):
    keywords: list[Annotated[str, Field(min_length=1,max_length=200)]] = Field(max_length=1000)


class Book(BaseModel):
    bidder_id: int
    title: str = Field(default="Applications", min_length=1, max_length=100)


class Tab(BaseModel):
    account_id: int
    title: str = Field(default="", max_length=100)


class OpenedLink(BaseModel):
    model_config = ConfigDict(extra="forbid")
    row_id: Key
    job_created_at: FiniteFloat
    operationId: uuid.UUID | None = None


class ManualOutcome(BaseModel):
    row_id: Key
    operationId: uuid.UUID
    attemptId: Key
    outcome: Literal['submitted', 'needs_verification', 'not_submitted']
    evidence: Literal['operator_reconciliation', 'ambiguous_dispatch', 'no_click_tab_closed'] | None = None


class Style(BaseModel):
    model_config = ConfigDict(extra="forbid")
    bold: bool | None = None
    italic: bool | None = None
    align: Literal["left", "center", "right"] | None = None
    wrap: bool | None = None


class Change(BaseModel):
    row_id: Key
    column_id: Key
    expected_version: int = Field(ge=0)
    value: Text | None = None
    style: Style | None = None
    screenshot_evidence_id: uuid.UUID | None = None

    @model_validator(mode="after")
    def content(self):
        if self.value is None and self.style is None:
            raise ValueError("Provide a cell value or formatting change.")
        return self


class Operation(BaseModel):
    operation: uuid.UUID
    work_date: str = Field(default="all", max_length=10)


class Save(Operation):
    compact_rows: bool = False
    assign_date: str | None = Field(default=None, max_length=10)
    changes: list[Change] = Field(min_length=1, max_length=10_000)


class Versioned(Operation):
    revision: str = Field(min_length=1, max_length=32)


class Append(Versioned):
    rows: list[list[Text]] = Field(min_length=1, max_length=10_000)


class Structure(Versioned):
    action: Literal[
        "insert_rows",
        "delete_rows",
        "add_column",
        "delete_column",
        "rename_column",
        "resize_column",
        "move_date",
    ]
    at_row_id: Key | None = None
    ids: list[Key] = Field(default_factory=list, max_length=1000)
    count: int = Field(default=20, ge=1, le=1000)
    column_id: Key | None = None
    title: str = Field(default="", max_length=100)
    width: int = Field(default=220, ge=70, le=1200)


class Import(Versioned):
    text: str = Field(min_length=1, max_length=2_000_000)
    mode: Literal["append", "replace"] = "append"
    has_header: bool = True


class DeleteTab(BaseModel):
    revision: str = Field(min_length=1, max_length=32)


class Archive(BaseModel):
    archived: bool


class HistoryScope(BaseModel):
    model_config = ConfigDict(extra='forbid')
    bidder_id: int = Field(gt=0)
    start: date | None = None
    end: date | None = None

    @model_validator(mode='after')
    def ordered_dates(self):
        if self.start and self.end and self.start > self.end:
            raise ValueError('The start date must be on or before the end date.')
        return self


class ClearHistory(HistoryScope):
    preview_token: str = Field(pattern=r'^[a-f0-9]{64}$')
    operation: uuid.UUID


def install(app, frontend_page, secure_cookies, *, gateway_managed=False):
    router = APIRouter()
    from ..sourcing_progress import ProgressStore
    from contextlib import nullcontext
    progress = ProgressStore()

    def principal(req):
        if getattr(req.state,'viewer_read_only',False):
            return {'role':'bidder','bidder_id':int(req.headers['x-offerpath-bidder'])}
        return {"role": req.state.role, "bidder_id": req.state.bidder_id}

    def admin(req):
        if req.state.role != "admin" or getattr(req.state, 'viewer_read_only', False):
            raise HTTPException(403, "Admin access required.")

    def job_links_admin(req):
        admin(req)
        if gateway_managed:
            raise HTTPException(403,'Job links is available only through the permission-checked gateway endpoint.')

    @router.get('/api/job-links')
    def universal_job_links(req: Request, q: str = '', cursor: str = '', day: str = '', start_date: str = '', end_date: str = '', limit: int = Query(100,ge=100,le=500), exclude_my_links: bool = True, exclude_one_page: bool = False, only_one_page: bool = False):
        job_links_admin(req)
        if len(q)>200 or len(cursor)>1024:
            raise HTTPException(422,'Search or cursor is too long.')
        from ..job_links import search
        from .. import config
        try:
            return search([('local',config.db_path())],q=q,cursor=cursor,day=day,start_date=start_date,end_date=end_date,limit=limit,
                          exclude_source='local' if exclude_my_links else None,exclude_one_page=exclude_one_page,only_one_page=only_one_page)
        except ValueError as exc:
            raise HTTPException(422,str(exc)) from None

    @router.get('/job-links')
    def job_links_page(req: Request):
        job_links_admin(req)
        return frontend_page()

    def history_call(req, action):
        admin(req)
        with db.session() as conn:
            try:
                return action(conn)
            except LookupError as exc:
                raise HTTPException(404, str(exc))
            except FileExistsError as exc:
                raise HTTPException(409, str(exc))
            except ValueError as exc:
                raise HTTPException(400, str(exc))

    @router.get('/api/accounts/{account_id}/link-history')
    def link_history(account_id: int, req: Request):
        from .. import link_history as history
        return history_call(req, lambda conn: history.bidders(conn, account_id))

    @router.post('/api/accounts/{account_id}/link-history/preview')
    def preview_history(account_id: int, body: HistoryScope, req: Request):
        from .. import link_history as history
        return history_call(req, lambda conn: history.preview(conn, account_id, body.model_dump(mode='json')))

    @router.post('/api/accounts/{account_id}/link-history/clear')
    def clear_history(account_id: int, body: ClearHistory, req: Request):
        from .. import link_history as history
        scope = body.model_dump(mode='json', exclude={'preview_token', 'operation'})
        return history_call(req, lambda conn: history.clear(conn, account_id, scope,
            body.preview_token, str(body.operation)))

    def owned(conn, tab_id, req):
        try:
            return sheets.owned(conn, tab_id, principal(req))
        except PermissionError:
            raise HTTPException(404, "Sheet not found.")

    def mutation(tab_id, req, function, operation=None):
        with db.session() as conn:
            tab = owned(conn, tab_id, req)
            try:
                with progress.track(tab_id, operation) if operation else nullcontext():
                    return function(conn, tab)
            except FileExistsError as exc:
                raise HTTPException(409, str(exc))
            except sheets.SnapshotTooLarge as exc:
                raise HTTPException(413, str(exc))
            except ValueError as exc:
                raise HTTPException(400, str(exc))

    from .. import application_confirmation as confirmation, auto_bid_queue
    import time

    class BrowserLaunch(BaseModel):
        row_id: Key
        job_created_at: FiniteFloat
        operation_id: uuid.UUID | None = None
        link_version: int | None = Field(default=None, ge=1)

    class BrowserGrant(BaseModel):
        grant: str = Field(pattern=r"^[A-Za-z0-9_-]{43}$")

    class BrowserUpload(BrowserGrant):
        operation: uuid.UUID
        image: str = Field(min_length=1, max_length=1_398_104)
        page: str = Field(max_length=512)

    def bidder(req):
        identity = principal(req)
        if identity["role"] != "bidder":
            raise HTTPException(403, "Bidder access required.")
        return identity["bidder_id"]

    def browser_action(action):
        try:
            return action()
        except auto_bid_queue.QueueError as exc:
            from .auto_bid_routes import queue_error
            return queue_error(exc)
        except LookupError:
            raise HTTPException(404, "Application attempt not found.") from None
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from None
        except FileExistsError as exc:
            raise HTTPException(409, str(exc)) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None

    @router.get("/api/browser-confirmation/todo")
    def browser_todo(req: Request, tab_id: int | None = Query(default=None, gt=0),
                     before: FiniteFloat | None = Query(default=None),
                     position: int | None = Query(default=None),
                     limit: int = Query(default=50, ge=1, le=250)):
        who = bidder(req)
        if (before is None) != (position is None):
            raise HTTPException(422, "The To do cursor is incomplete.")
        with db.session() as conn:
            return browser_action(lambda: confirmation.todo(conn, who, tab_id, before, position, limit))

    @router.get("/api/browser-confirmation/review-counts")
    def browser_review_counts(req: Request):
        admin(req)
        with db.session() as conn:
            return JSONResponse(confirmation.pending_review_counts(conn), headers={"Cache-Control": "private, no-store"})

    @router.get("/api/browser-confirmation/reviews")
    def browser_reviews(req: Request, details: bool = True):
        """The one review queue behind Job Sourcing's review window and OfferPath Mini."""
        admin(req)
        with db.session() as conn:
            conn.execute("PRAGMA query_only=ON")
            return JSONResponse(confirmation.review_queue(conn, details=details), headers={"Cache-Control": "private, no-store"})

    @router.post("/api/browser-confirmation/tabs/{tab_id}/launch")
    def browser_launch(tab_id: int, body: BrowserLaunch, req: Request):
        who = bidder(req)
        with db.session() as conn:
            tab = owned(conn, tab_id, req)
            return browser_action(lambda: confirmation.launch(conn, tab, body.row_id, body.job_created_at, who,
                str(body.operation_id) if body.operation_id else None, body.link_version))

    @router.post("/api/browser-confirmation/attempts/{attempt_id}/status")
    def browser_status(attempt_id: str, body: BrowserGrant, req: Request):
        who = bidder(req)
        with db.session() as conn:
            def status():
                attempt = confirmation.scoped_attempt(conn, attempt_id, who, body.grant)
                latest = conn.execute("""SELECT CASE WHEN decision='pending' AND (received_at<=? OR image IS NULL)
                    THEN 'rejected' ELSE decision END AS decision FROM browser_evidence WHERE attempt_id=?
                    ORDER BY received_at DESC,id DESC LIMIT 1""", (time.time()-confirmation.IMAGE_TTL, attempt_id)).fetchone()
                return {"decision": latest["decision"] if latest else "ready",
                        "completed": confirmation.source_completed(conn, attempt)}
            return browser_action(status)

    @router.post("/api/browser-confirmation/attempts/{attempt_id}/upload")
    def browser_upload(attempt_id: str, body: BrowserUpload, req: Request):
        who = bidder(req)
        with db.session() as conn:
            return browser_action(lambda: confirmation.upload(
                conn, attempt_id, who, body.grant, body.operation.hex, body.image, body.page))

    @router.get("/api/browser-confirmation/tabs/{tab_id}/evidence/{evidence_id}")
    def browser_evidence(tab_id: int, evidence_id: uuid.UUID, req: Request, image: bool = False):
        admin(req)
        with db.session() as conn:
            owned(conn, tab_id, req)
            row = confirmation.review_record(conn, tab_id, evidence_id.hex)
            if row is None:
                raise HTTPException(404, "Screenshot not found.")
            available = row["image"] is not None and row["received_at"] > time.time() - confirmation.IMAGE_TTL
            if image:
                if not available:
                    raise HTTPException(410, "This screenshot has expired.")
                return Response(row["image"], media_type=confirmation.image_media_type(row["image"]),
                                headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})
            matches = conn.execute("""SELECT COUNT(*) FROM browser_application_receipts r JOIN browser_attempts a
                ON a.application_id=r.application_id WHERE a.id=?""", (row["attempt_id"],)).fetchone()[0]
            original = confirmation.browser_url(row["original_url"])
            return {"bidder": row["bidder"], "received": row["received_at"], "available": available, "mail_matches": matches,
                    "manual_match": not confirmation.capture_matches_job(row["original_url"], row["capture_page"]),
                    "source_host": original.hostname if original else "", "capture_page": row["capture_page"]}

    @router.post("/api/browser-confirmation/tabs/{tab_id}/evidence/{evidence_id}/reject")
    def browser_reject(tab_id: int, evidence_id: uuid.UUID, req: Request):
        admin(req)
        reviewer = req.headers.get("x-offerpath-auto-bid-operator") if gateway_managed else "admin:standalone"
        if not reviewer:
            raise HTTPException(403, "Reviewer identity is required.")
        with db.session() as conn, db.atomic_write(conn):
            owned(conn, tab_id, req)
            evidence = confirmation.review_record(conn, tab_id, evidence_id.hex)
            if evidence and evidence["decision"] == "pending" and confirmation.row_checked(conn, tab_id, evidence["row_id"]):
                return {"ok": True}
            updated = conn.execute("""UPDATE browser_evidence SET decision='rejected',reviewer=?,decided_at=?
                WHERE id=? AND decision='pending' AND attempt_id IN
                (SELECT id FROM browser_attempts WHERE tab_id=?)""",
                (reviewer, time.time(), evidence_id.hex, tab_id)).rowcount
            if not updated:
                raise HTTPException(409, "The evidence changed. Refresh the row.")
            return {"ok": True}

    @router.post("/api/browser-confirmation/tabs/{tab_id}/evidence/{evidence_id}/accept")
    def browser_accept(tab_id: int, evidence_id: uuid.UUID, req: Request):
        admin(req)
        reviewer = req.headers.get("x-offerpath-auto-bid-operator") if gateway_managed else "admin:standalone"
        if not reviewer:
            raise HTTPException(403, "Reviewer identity is required.")
        with db.session() as conn:
            def save_review():
                with db.atomic_write(conn):
                    tab = owned(conn, tab_id, req)
                    evidence = confirmation.review_record(conn, tab_id, evidence_id.hex)
                    if not evidence:
                        raise HTTPException(404, "Screenshot not found.")
                    row_id = evidence["row_id"]
                    if not confirmation.row_checked(conn, tab_id, row_id):
                        check = conn.execute("""SELECT col.id, COALESCE(cell.version,0) AS version
                            FROM native_columns col LEFT JOIN native_cells cell
                                ON cell.column_id=col.id AND cell.row_id=?
                            WHERE col.tab_id=? AND col.kind='check'""", (row_id, tab_id)).fetchone()
                        if check is None:
                            raise FileExistsError("The Check column changed. Refresh the sheet.")
                        sheets.save(conn, tab, str(uuid.uuid4()), [{
                            "row_id": row_id, "column_id": check["id"], "expected_version": check["version"],
                            "value": "true", "screenshot_evidence_id": evidence_id.hex,
                        }], screenshot_reviewer=reviewer)
                return {"ok": True}
            return browser_action(save_review)

    @router.get("/sourcing")
    def page():
        return frontend_page()

    @router.get("/api/sourcing/filters")
    def filters(req: Request):
        from ..sourcing_filters import companies
        with db.session() as conn:return {"companies":companies(conn)}

    @router.post("/api/sourcing/filters")
    def save_filters(body: BlockedCompanies, req: Request):
        admin(req)
        from ..sourcing_filters import set_companies, companies
        with db.session() as conn:
            try:set_companies(conn,body.companies)
            except ValueError as exc:raise HTTPException(400,str(exc))
            return {"companies":companies(conn)}

    @router.post("/api/sourcing/filters/interview-company")
    def block_interview_company(body: BlockInterviewCompany, req: Request):
        admin(req)
        from .feedback_routes import checked_event_company
        from ..sourcing_filters import add_company, companies
        with db.session() as conn, db.atomic_write(conn):
            try:
                company = checked_event_company(conn, body.event_id, body.company)
                add_company(conn, company)
            except ValueError as exc:
                raise HTTPException(422, str(exc)) from None
            return {"companies": companies(conn)}

    @router.get("/api/sourcing/company-limits")
    def company_limits(req: Request):
        admin(req)
        from ..sourcing_limits import completed_period
        with db.session() as conn:return {"completed_period":completed_period(conn)}

    @router.post("/api/sourcing/company-limits")
    def save_company_limits(body: CompanyLimits, req: Request):
        admin(req)
        from ..sourcing_limits import completed_period, set_completed_period
        with db.session() as conn:
            set_completed_period(conn,body.completed_period)
            return {"completed_period":completed_period(conn)}

    @router.get("/api/sourcing/role-filters")
    def role_filters(req: Request):
        admin(req)
        from ..sourcing_filters import role_settings
        with db.session() as conn:return role_settings(conn)

    @router.post("/api/sourcing/role-filters/{account_id}")
    def save_role_filters(account_id: int, body: RoleKeywords, req: Request):
        admin(req)
        from ..sourcing_filters import set_roles, roles
        with db.session() as conn:
            try:set_roles(conn,account_id,body.keywords)
            except LookupError as exc:raise HTTPException(404,str(exc))
            except ValueError as exc:raise HTTPException(400,str(exc))
            return {"account_id":account_id,"keywords":roles(conn,account_id)}

    @router.get("/api/sourcing")
    def index(req: Request):
        with db.session() as conn:
            viewer=getattr(req.state,'viewer_read_only',False)
            identity=principal(req)
            is_admin = identity['role'] == "admin"
            if viewer:conn.execute("PRAGMA query_only=ON")
            # Older bidders predate automatic workbook creation. Reconcile only
            # missing workbooks so the picker always represents active bidders.
            missing_books = not viewer and conn.execute(
                "SELECT 1 FROM bidders p WHERE p.removed_at IS NULL "
                "AND (? OR p.id=?) AND NOT EXISTS ("
                "SELECT 1 FROM native_books b WHERE b.bidder_id=p.id) LIMIT 1",
                (is_admin, identity["bidder_id"]),
            ).fetchone()
            if missing_books:
                conn.execute(
                    "INSERT OR IGNORE INTO native_books(bidder_id,title) "
                    "SELECT p.id,'Applications' FROM bidders p WHERE p.removed_at IS NULL "
                    "AND (? OR p.id=?) AND NOT EXISTS ("
                    "SELECT 1 FROM native_books b WHERE b.bidder_id=p.id)",
                    (is_admin, identity["bidder_id"]),
                )
            # Assigning an account is enough: its profile sheet appears on its own.
            sheet_day = payments.today().isoformat()
            scope = None if is_admin else identity["bidder_id"]
            if not viewer and sheets.missing_assigned_sheets(conn, sheet_day, scope):
                if conn.in_transaction:
                    conn.commit()
                with sheets.atomic(conn):
                    sheets.ensure_assigned_sheets(conn, sheet_day, scope)
            books = [
                dict(r)
                for r in conn.execute(
                    "SELECT b.*,p.name,p.removed_at FROM native_books b JOIN bidders p ON p.id=b.bidder_id "
                    "WHERE (? OR (p.removed_at IS NULL AND b.bidder_id=?)) "
                    "ORDER BY p.removed_at IS NOT NULL,p.name COLLATE NOCASE,b.id",
                    (is_admin, identity["bidder_id"]),
                )
            ]
            for book in books:
                book.pop("legacy_book_id", None)
                book["job_dates"] = [r["work_date"] for r in conn.execute(
                    "SELECT DISTINCT r.work_date FROM native_rows r "
                    "JOIN native_tabs t ON t.id=r.tab_id "
                    "JOIN native_columns col ON col.tab_id=t.id AND col.kind='link' "
                    "JOIN native_cells c ON c.row_id=r.id AND c.column_id=col.id "
                    "WHERE t.book_id=? AND (t.archived=0 OR ?) AND r.work_date IS NOT NULL "
                    "AND trim(c.value, char(9)||char(10)||char(13)||' ')!='' ORDER BY r.work_date",
                    (book["id"], bool(is_admin and book["removed_at"])),
                )]
                book["tabs"] = [
                    {**dict(r), "header_row": 1}
                    for r in conn.execute(
                        "SELECT t.id,t.account_id,t.account_label,COALESCE(a.label,t.title) AS title,t.updated_at AS refreshed_at,t.archived FROM native_tabs t LEFT JOIN accounts a ON a.id=t.account_id WHERE t.book_id=? AND (? OR t.archived=0) ORDER BY t.id",
                        (book["id"], is_admin),
                    )
                ]
            # One grouped query for every visible sheet: tab badges and the admin's
            # per-bidder workload come from the same lifecycle as the editor.
            queue = sheets.workload(conn, [tab["id"] for book in books for tab in book["tabs"]])
            for book in books:
                for tab in book["tabs"]:
                    tab["queue"] = queue.get(tab["id"])
                book["queue"] = {key: sum((tab["queue"] or {}).get(key, 0) for tab in book["tabs"] if not tab["archived"])
                                 for key in ("todo", "new_today", "carryover", "expiring")}
            result = {"books": books}
            if is_admin:
                result["bidders"] = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT id,name,login_enabled FROM bidders WHERE removed_at IS NULL ORDER BY name"
                    )
                ]
                result["accounts"] = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT id,email,label FROM accounts WHERE enabled=1"
                    )
                ]
                day = payments.today().isoformat()
                result["assignments"] = [
                    dict(r)
                    for r in conn.execute(
                        "SELECT bidder_id,account_id FROM bidder_assignments WHERE start_date<=? AND (end_date IS NULL OR end_date>=?)",
                        (day, day),
                    )
                ]
            return result

    @router.post("/api/sourcing/books")
    def create_book(body: Book, req: Request):
        admin(req)
        with db.session() as conn:
            try:
                return {"id": sheets.create_book(conn, body.bidder_id, body.title)}
            except ValueError as exc:
                raise HTTPException(400, str(exc))

    @router.post("/api/sourcing/books/{book_id}/tabs")
    def create_tab(book_id: int, body: Tab, req: Request):
        admin(req)
        with db.session() as conn:
            book = conn.execute(
                "SELECT * FROM native_books WHERE id=?", (book_id,)
            ).fetchone()
            if not book:
                raise HTTPException(404, "Workbook not found.")
            day = payments.today().isoformat()
            if not conn.execute(
                "SELECT 1 FROM bidder_assignments s JOIN accounts a ON a.id=s.account_id WHERE s.bidder_id=? AND s.account_id=? AND a.enabled=1 AND s.start_date<=? AND (s.end_date IS NULL OR s.end_date>=?)",
                (book["bidder_id"], body.account_id, day, day),
            ).fetchone():
                raise HTTPException(
                    400, "Assign this profile to the bidder on Bidder management first."
                )
            try:
                return {
                    "id": sheets.create_tab(conn, book_id, body.account_id, body.title)
                }
            except sqlite3.IntegrityError:
                raise HTTPException(
                    409, "This profile already has a sheet. Restore it if archived."
                )
            except ValueError as exc:
                raise HTTPException(400, str(exc))

    @router.post("/api/sourcing/tabs/{tab_id}/archive")
    def archive(tab_id: int, body: Archive, req: Request):
        admin(req)
        with db.session() as conn:
            owned(conn, tab_id, req)
            conn.execute(
                "UPDATE native_tabs SET archived=?,revision=revision+1 WHERE id=?",
                (body.archived, tab_id),
            )
        return {"ok": True}

    @router.post("/api/sourcing/tabs/{tab_id}/delete")
    def delete_tab(tab_id: int, body: DeleteTab, req: Request):
        admin(req)
        return mutation(tab_id, req, lambda conn, tab: sheets.delete_tab(conn, tab, body.revision))

    @router.get("/api/sourcing/tabs/{tab_id}/progress/{operation}")
    def operation_progress(tab_id: int, operation: uuid.UUID, req: Request):
        admin(req)
        with db.session() as conn:
            owned(conn, tab_id, req)
        return progress.get(tab_id, str(operation)) or {"stage":"preparing","processed":0,"total":None}

    @router.get("/api/sourcing/tabs/{tab_id}")
    def snapshot(tab_id: int, req: Request, compact: bool = False):
        with db.session() as conn:
            if getattr(req.state,'viewer_read_only',False):conn.execute("PRAGMA query_only=ON")
            try:
                with sheets.atomic(conn, deferred=True):
                    tab = owned(conn, tab_id, req)
                    data = sheets.snapshot(conn, tab, compact=compact)
                    # Only the tab's bidder records opens (see open_link); the bidder and the
                    # admin both read them. A tab whose account was deleted cannot track opens.
                    if tab["account_id"] is not None:
                        data["opened_row_ids"] = sheets.opened_rows(conn, tab)
            except sheets.SnapshotTooLarge as exc:
                raise HTTPException(413, str(exc))
        # The snapshot already contains JSON-compatible values.
        return JSONResponse(data)

    def operator(req):
        identity = principal(req)
        if identity["role"] == "bidder":
            return f"bidder:{identity['bidder_id']}"
        if gateway_managed:
            return req.headers.get("x-offerpath-auto-bid-operator")
        return "admin:standalone"

    @router.post("/api/sourcing/tabs/{tab_id}/opened")
    def open_link(tab_id: int, body: OpenedLink, req: Request):
        from .. import auto_bid_queue
        from .auto_bid_routes import queue_error

        try:
            with db.session() as conn, db.atomic_write(conn):
                tab = owned(conn, tab_id, req)
                who = principal(req)
                if who["role"] == "bidder":
                    try:
                        account_profiles.require_confirmed(conn, who["bidder_id"], tab["account_id"])
                    except FileExistsError as exc:
                        raise HTTPException(409, str(exc)) from None
                result = auto_bid_queue.manual_open(conn, tab, body.row_id, body.job_created_at,
                                                    str(body.operationId) if body.operationId else None, operator(req))
                if result is not None:
                    return result
                if principal(req)["role"] != "bidder":
                    raise HTTPException(403, "Bidder access required.")
                if not sheets.mark_link_opened(conn, tab, body.row_id, body.job_created_at):
                    raise HTTPException(404, "Job link not found.")
            return {"ok": True}
        except auto_bid_queue.QueueError as exc:
            return queue_error(exc)

    @router.post("/api/sourcing/tabs/{tab_id}/application-outcome")
    def resolve_manual(tab_id: int, body: ManualOutcome, req: Request):
        from .. import auto_bid_queue
        from .auto_bid_routes import queue_error

        try:
            with db.session() as conn:
                tab = owned(conn, tab_id, req)
                return auto_bid_queue.manual_outcome(conn, tab, body.row_id,
                    body.model_dump(mode="json", exclude_none=True, exclude={"row_id"}), operator(req))
        except auto_bid_queue.QueueError as exc:
            return queue_error(exc)

    @router.post("/api/sourcing/tabs/{tab_id}/save")
    def save(tab_id: int, body: Save, req: Request):
        return mutation(
            tab_id,
            req,
            lambda conn, tab: sheets.save(
                conn,
                tab,
                str(body.operation),
                [c.model_dump(exclude_none=True, mode="json") for c in body.changes],
                work_date=body.work_date,
                compact_rows=body.compact_rows,
                assign_date=body.assign_date,
                screenshot_reviewer=(req.headers.get("x-offerpath-auto-bid-operator")
                    if gateway_managed else "admin:standalone") if principal(req)["role"] == "admin" else None,
            ),
            operation=str(body.operation),
        )

    @router.post("/api/sourcing/tabs/{tab_id}/structure")
    def structure(tab_id: int, body: Structure, req: Request):
        return mutation(
            tab_id,
            req,
            lambda conn, tab: sheets.structure(
                conn,
                tab,
                str(body.operation),
                body.revision,
                body.model_dump(
                    exclude={"operation", "revision"}
                    | ({"work_date"} if body.work_date == "all" else set()),
                    exclude_none=True,
                ),
            ),
        )

    @router.post("/api/sourcing/tabs/{tab_id}/verify")
    def verify(tab_id: int, body: Versioned, req: Request):
        from .. import sourcing_verification
        return mutation(tab_id, req, lambda conn, tab: sourcing_verification.verify(
            conn, tab, str(body.operation), body.revision, body.work_date))

    @router.post("/api/sourcing/tabs/{tab_id}/append")
    def append(tab_id: int, body: Append, req: Request):
        return mutation(
            tab_id,
            req,
            lambda conn, tab: sheets.append(
                conn,
                tab,
                str(body.operation),
                body.revision,
                body.rows,
                work_date=body.work_date,
            ),
            operation=str(body.operation),
        )

    @router.post("/api/sourcing/tabs/{tab_id}/import")
    def import_csv(tab_id: int, body: Import, req: Request):
        return mutation(
            tab_id,
            req,
            lambda conn, tab: sourcing_csv.import_rows(
                conn,
                tab,
                str(body.operation),
                body.revision,
                text=body.text,
                mode=body.mode,
                has_header=body.has_header,
                work_date=body.work_date,
            ),
            operation=str(body.operation),
        )

    @router.get("/api/sourcing/tabs/{tab_id}/export")
    def export_csv(tab_id: int, req: Request, work_date: str = "all"):
        with db.session() as conn:
            tab = owned(conn, tab_id, req)
            try:
                content = sourcing_csv.export_rows(conn, tab, work_date=work_date)
            except sheets.SnapshotTooLarge as exc:
                raise HTTPException(413, str(exc))
            except ValueError as exc:
                raise HTTPException(400, str(exc))
            suffix = "" if work_date == "all" else "-" + work_date
            return Response(
                "\ufeff" + content,
                media_type="text/csv; charset=utf-8",
                headers={
                    "Content-Disposition": f'attachment; filename="jobs-{tab_id}{suffix}.csv"'
                },
            )

    @router.get("/api/sourcing/search")
    def search(req: Request, q: str = "", account: int | None = None):
        with db.session() as conn:
            if getattr(req.state,'viewer_read_only',False):conn.execute("PRAGMA query_only=ON")
            identity=principal(req)
            tabs = conn.execute(
                "SELECT t.*,b.bidder_id,p.name FROM native_tabs t JOIN native_books b ON b.id=t.book_id JOIN bidders p ON p.id=b.bidder_id "
                "WHERE (t.archived=0 OR (? AND p.removed_at IS NOT NULL)) "
                "AND (? OR (p.removed_at IS NULL AND b.bidder_id=?)) AND (? IS NULL OR t.account_id=?)",
                (identity["role"] == "admin", identity["role"] == "admin", identity["bidder_id"], account, account),
            ).fetchall()
            results = []
            words = q.casefold().split()
            if not words:
                return {"results": [], "cached": False, "incomplete": False}
            for tab in tabs:
                title = conn.execute(
                    "SELECT COALESCE(a.label,t.title) FROM native_tabs t "
                    "LEFT JOIN accounts a ON a.id=t.account_id WHERE t.id=?", (tab['id'],)
                ).fetchone()[0]
                context = ' '.join([tab['name'], title, tab['account_label']])
                try:
                    from ..auto_bid_queue import row_statuses
                    statuses = row_statuses(conn, tab['id'])
                    for match in sheets.search_rows(conn, dict(tab), words, context):
                        if len(results) < 500:
                            results.append({
                                **match, "tab_id": tab['id'], "bidder": tab['name'],
                                **({'auto_bid': statuses[match['row_id']]} if match['row_id'] in statuses else {}),
                                "profile": title, "account_id": tab['account_id'],
                                "refreshed_at": tab['updated_at'],
                            })
                except sheets.SnapshotTooLarge as exc:
                    raise HTTPException(413, str(exc))
            return {"results": results[:500], "cached": False, "incomplete": False}

    app.include_router(router)
