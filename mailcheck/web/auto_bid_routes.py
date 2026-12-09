"""Private workspace worker routes for the OfferPath Bid companion."""

from typing import Annotated, Any, Literal
from uuid import UUID

from fastapi import APIRouter, HTTPException, Query, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict, Field

from .. import auto_bid_queue as queue
from .. import db, native_sourcing


class Payload(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Ingest(Payload):
    batchId: UUID
    source: Literal["jobright", "manual"]
    jobs: list[Any] = Field(min_length=1, max_length=100)


class Claim(Payload):
    operationId: UUID
    action: Literal["claim", "renew", "expose", "begin", "release"]
    attemptId: str | None = Field(default=None, max_length=128)
    mode: Literal["single", "auto"] | None = None


class Outcome(Payload):
    eventId: UUID
    outcome: Literal["submitted", "needs_verification", "not_submitted"]
    queueItemId: str | None = Field(default=None, max_length=128)
    attemptId: str | None = Field(default=None, max_length=128)
    evidence: Literal["browser_confirmation", "ambiguous_dispatch", "no_click_tab_closed", "before_exposure"] | None = None
    action: Literal["legacy_reconciliation"] | None = None
    applyUrl: str | None = Field(default=None, max_length=4096)


class Scope(Payload):
    accountId: int = Field(gt=0)
    bidderId: int = Field(gt=0)
    label: str = Field(min_length=1, max_length=100)


class Mode(Payload):
    mode: Literal["disabled", "pilot", "draining"]
    historyReconciled: bool = False


class Resolution(Payload):
    operationId: UUID
    attemptId: str = Field(min_length=1, max_length=128)
    outcome: Literal["submitted", "needs_verification", "not_submitted"]
    evidence: Literal["operator_reconciliation", "ambiguous_dispatch", "no_click_tab_closed"] | None = None


def queue_error(error):
    return JSONResponse({"code": error.code, "error": str(error).replace("_", " ").capitalize()},
                        status_code=error.status_code)


def companion_scope(request, account_id):
    device = request.headers.get("x-offerpath-auto-bid-device")
    generation = request.headers.get("x-offerpath-auto-bid-generation")
    bidder = request.headers.get("x-offerpath-auto-bid-bidder", "")
    if (not device or not generation or not bidder.isascii() or not bidder.isdecimal()
            or request.headers.get("x-offerpath-auto-bid-account") != str(account_id)):
        raise HTTPException(401, "A companion credential is required.")
    return {"device_id": device, "account_generation": generation, "bidder_id": int(bidder)}


def owner_scope(request):
    if request.headers.get("x-offerpath-auto-bid-admin") != "owner":
        raise HTTPException(404, "Not found.")


def install(app):
    router = APIRouter()
    base = "/api/v1/applicants/{account_id}/job-queue"
    admin = "/api/v1/auto-bid/admin"

    def run(operation, *args, **kwargs):
        try:
            with db.session() as conn:
                return operation(conn, *args, **kwargs)
        except queue.QueueError as exc:
            return queue_error(exc)

    @router.post(base + "/ingest")
    def ingest(account_id: int, body: Ingest, request: Request):
        return run(queue.ingest, account_id, body.model_dump(mode="json"), **companion_scope(request, account_id))

    @router.post(base + "/ingest-complex")
    def ingest_complex(account_id: int, body: Ingest, request: Request):
        return run(queue.ingest_complex, account_id, body.model_dump(mode="json"), **companion_scope(request, account_id))

    @router.get(base + "/changes")
    def changes(account_id: int, request: Request, after: Annotated[str, Query(max_length=128)] = "",
                limit: Annotated[int, Query(ge=1, le=100)] = 100):
        return run(queue.changes, account_id, after, limit, **companion_scope(request, account_id))

    @router.post(base + "/items/{item_id}/claim")
    def claim(account_id: int, item_id: str, body: Claim, request: Request):
        return run(queue.claim, account_id, item_id, body.model_dump(mode="json", exclude_none=True),
                   **companion_scope(request, account_id))

    @router.post(base + "/outcomes")
    def outcomes(account_id: int, body: Outcome, request: Request):
        return run(queue.outcome, account_id, body.model_dump(mode="json", exclude_none=True),
                   **companion_scope(request, account_id))

    @router.get(admin + "/scopes")
    def scopes(request: Request):
        owner_scope(request)
        with db.session() as conn:
            today = native_sourcing._chicago_today()
            rows = conn.execute(
                """SELECT DISTINCT a.id AS accountId,a.label AS accountLabel,b.id AS bidderId,b.name AS bidderName
                   FROM bidder_assignments ba JOIN accounts a ON a.id=ba.account_id
                   JOIN bidders b ON b.id=ba.bidder_id WHERE a.enabled=1 AND b.removed_at IS NULL
                   AND ba.start_date<=? AND (ba.end_date IS NULL OR ba.end_date>=?)
                   ORDER BY a.label,b.name""", (today, today),
            ).fetchall()
            records = []
            for row in rows:
                try:
                    queue.credential_scope(conn, row["accountId"], row["bidderId"])
                except queue.QueueError:
                    continue
                records.append({**dict(row), "mode": queue.get_mode(conn, row["accountId"])})
            return {"scopes": records}

    @router.post(admin + "/scope")
    def scope(body: Scope, request: Request):
        owner_scope(request)
        def get_scope(conn):
            return {"accountGeneration": queue.credential_scope(conn, body.accountId, body.bidderId)}
        return run(get_scope)

    @router.post(admin + "/accounts/{account_id}/mode")
    def mode(account_id: int, body: Mode, request: Request):
        owner_scope(request)
        def set_mode(conn):
            if body.mode == "pilot" and queue.get_mode(conn, account_id) == "disabled" and not body.historyReconciled:
                raise queue.QueueError("legacy_history_confirmation_required")
            return {"mode": queue.set_mode(conn, account_id, body.mode)}
        return run(set_mode)

    @router.post(admin + "/accounts/{account_id}/items/{item_id}/outcome")
    def reconcile(account_id: int, item_id: str, body: Resolution, request: Request):
        owner_scope(request)
        operator = request.headers.get("x-offerpath-auto-bid-operator")
        return run(queue.reconcile, account_id, item_id, body.model_dump(mode="json", exclude_none=True), operator)

    app.include_router(router)
