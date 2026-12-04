"""Interview Pipeline API: the evidence engine's board and the admin decisions it honours."""
from __future__ import annotations

import base64
import json
import sqlite3
import zlib
from contextlib import closing
from pathlib import Path
from typing import Literal

from fastapi import HTTPException, Query, Request
from pydantic import BaseModel, ConfigDict, Field

from .. import config, db, pipeline_engine as engine

#: Set by the gateway only (it builds worker headers itself, so a browser cannot supply it).
FEEDBACK_HEADER = "x-offerpath-excluded-companies"


def encode_keys(keys) -> str:
    return base64.urlsafe_b64encode(zlib.compress(json.dumps(sorted(keys)).encode())).decode()


def decode_keys(value: str) -> set[str]:
    data = json.loads(zlib.decompress(base64.urlsafe_b64decode(value.encode()), bufsize=1 << 16))
    if not isinstance(data, list) or any(not isinstance(k, str) for k in data):
        raise ValueError("Invalid company feedback.")
    return set(data)


class ActionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    opportunity_id: str = Field(min_length=4, max_length=40)
    state: Literal["open", "done", "dismissed", "snoozed"]
    until: str | None = Field(default=None, max_length=40)


class CorrectionBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    field: Literal["stage", "outcome", "company", "merged_into"]
    value: str = Field(max_length=120)
    expected: str | None = Field(default=None, max_length=120)


class LinkBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    decision: Literal["link", "dismiss"]
    opportunity_id: str | None = Field(default=None, max_length=40)


class NoteBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=4000)


def install(app, *, gateway_managed: bool = False):
    def admin(request: Request):
        if getattr(request.state, "role", None) != "admin":
            raise HTTPException(403, "Admin access required.")

    def excluded(request: Request) -> set[str]:
        """Companies with negative admin feedback (any badge but "normal"), from the
        authoritative feedback store: the gateway's, or this installation's own file."""
        if gateway_managed:
            value = request.headers.get(FEEDBACK_HEADER)
            if value is None:
                raise HTTPException(503, "Company feedback is unavailable. Reload in a moment.")
            try:
                return decode_keys(value)
            except (ValueError, zlib.error, TypeError) as exc:
                raise HTTPException(503, "Company feedback is unavailable. Reload in a moment.") from exc
        from .. import interview_feedback
        path = Path(config.db_path()).with_name("interview-feedback.db")
        if not path.is_file():
            return set()
        try:
            with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True, timeout=.5)) as conn:
                return interview_feedback.negative_keys(conn)
        except sqlite3.Error as exc:
            raise HTTPException(503, "Company feedback is unavailable. Reload in a moment.") from exc

    def guarded(function):
        try:
            return function()
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except FileExistsError as exc:
            raise HTTPException(409, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(400, str(exc)) from exc

    @app.get("/api/pipeline-board")
    def board(request: Request, companies: Literal["tracked", "excluded", "all"] = "tracked",
              account_id: int | None = Query(default=None, ge=1), q: str = Query(default="", max_length=200)):
        admin(request)
        keys = excluded(request)
        with db.session() as conn:
            result = guarded(lambda: engine.board(conn, excluded=keys, company_mode=companies, account_id=account_id, q=q))
            result["system"] = system_state(conn)
            return result

    @app.get("/api/pipeline-board/{opportunity_id}/extras")
    def extras(opportunity_id: str, request: Request):
        admin(request)
        with db.session() as conn:
            return engine.extras(conn, opportunity_id)

    @app.post("/api/pipeline-board/actions/{action_id}")
    def action(action_id: str, body: ActionBody, request: Request):
        admin(request)
        with db.session() as conn:
            guarded(lambda: engine.set_action(conn, body.opportunity_id, action_id, body.state, body.until))
        return {"ok": True}

    @app.post("/api/pipeline-board/{opportunity_id}/correction")
    def correction(opportunity_id: str, body: CorrectionBody, request: Request):
        admin(request)
        with db.session() as conn:
            guarded(lambda: engine.correct(conn, opportunity_id, body.field, body.value, body.expected))
        return {"ok": True}

    @app.post("/api/pipeline-board/evidence/{evidence_key}")
    def evidence(evidence_key: str, body: LinkBody, request: Request):
        admin(request)
        with db.session() as conn:
            guarded(lambda: engine.link_evidence(conn, evidence_key, body.decision, body.opportunity_id))
        return {"ok": True}

    @app.post("/api/pipeline-board/{opportunity_id}/notes")
    def note(opportunity_id: str, body: NoteBody, request: Request):
        admin(request)
        with db.session() as conn:
            guarded(lambda: engine.add_note(conn, opportunity_id, body.text))
        return {"ok": True}


def system_state(conn) -> list[dict]:
    """Conditions that make the board incomplete, so an empty view is never mistaken for 'nothing'."""
    notes = []
    try:
        from ..realtime.sync_status import failure_reason
        failing = [r["label"] for r in conn.execute("""SELECT a.label,r.last_error FROM accounts a JOIN realtime_accounts r ON r.account_id=a.id
            WHERE a.enabled=1""") if failure_reason(r["last_error"])]
        if failing:
            notes.append({"kind": "sync_failure", "text": f"Mail sync is failing for {', '.join(failing)}; recent evidence may be missing."})
    except sqlite3.Error:
        pass
    try:
        pending = conn.execute("SELECT COUNT(*) FROM calendar_analysis_tasks WHERE state='pending'").fetchone()[0]
        if pending:
            notes.append({"kind": "analysis", "text": f"{pending} calendar events are still being analyzed."})
    except sqlite3.Error:
        pass
    try:
        waiting = conn.execute("""SELECT COUNT(*) FROM messages m JOIN classifications c ON c.id=(SELECT id FROM classifications
            WHERE message_pk=m.id ORDER BY created_at DESC,id DESC LIMIT 1) WHERE c.category='unclassified'""").fetchone()[0]
        if waiting:
            notes.append({"kind": "classification", "text": f"{waiting} emails are waiting for classification."})
    except sqlite3.Error:
        pass
    return notes
