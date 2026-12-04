"""Authenticated avatar endpoints for the managed workspace gateway."""
from hashlib import sha256
from typing import Literal

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel, Field

from ..avatars import ENCODED_SIZE, encode_avatar
from ..control_store import RevokedSession


class AvatarChange(BaseModel):
    pixels: str | None = Field(max_length=ENCODED_SIZE)


def avatar_routes(store, bidders, cookie_name):
    router = APIRouter(prefix="/api/auth/avatars")

    def account_id(conn, identity, role, public_id):
        if role == "admin":
            if identity["role"] != "admin" or not (identity["is_owner"] or identity["user_id"] == public_id):
                return None
            row = conn.execute("SELECT id FROM users WHERE id=? AND removed_at IS NULL", (public_id,)).fetchone()
        else:
            if identity["role"] == "bidder" and identity["bidder_id"] != public_id:
                return None
            row = conn.execute(
                "SELECT id FROM bidder_logins WHERE workspace_id=? AND bidder_id=? AND enabled=1",
                (identity["workspace_id"], public_id),
            ).fetchone()
        return row["id"] if row else None

    @router.get("")
    def index(request: Request):
        identity = request.state.identity
        with store.connect() as conn:
            admin = {}
            if identity["role"] == "admin":
                admin = dict(conn.execute(
                    """SELECT a.account_id,a.revision FROM account_avatars a JOIN users u ON u.id=a.account_id
                    WHERE a.role='admin' AND u.removed_at IS NULL AND (? OR u.id=?)""",
                    (identity["is_owner"], identity["user_id"]),
                ).fetchall())
            bidder = dict(conn.execute(
                """SELECT b.bidder_id,a.revision FROM account_avatars a JOIN bidder_logins b ON b.id=a.account_id
                WHERE a.role='bidder' AND b.workspace_id=? AND b.enabled=1 AND (? OR b.bidder_id=?)""",
                (identity["workspace_id"], identity["role"] == "admin", identity.get("bidder_id")),
            ).fetchall())
        return {"admin": admin, "bidder": bidder}

    @router.post("")
    def update(body: AvatarChange, request: Request):
        original = request.state.identity
        workspace = original["workspace_id"]
        token = request.cookies.get(cookie_name)
        try:
            png = encode_avatar(body.pixels) if body.pixels is not None else None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc
        with store.connect() as conn:
            conn.execute("BEGIN IMMEDIATE")
            role = original["role"]
            if role == "admin":
                identity = store.require_session(conn, token, workspace=workspace)
                public_id = identity["user_id"]
            else:
                identity = bidders.identity(token, connection=conn)
                if not identity or identity["workspace_id"] != workspace:
                    raise RevokedSession("Your bidder session changed. Sign in again.")
                public_id = identity["bidder_id"]
            target = account_id(conn, identity, role, public_id)
            if target is None:
                raise RevokedSession("Sign in to continue.")
            if png is None:
                conn.execute("DELETE FROM account_avatars WHERE role=? AND account_id=?", (role, target))
                revision = None
            else:
                revision = sha256(png).hexdigest()[:24]
                conn.execute(
                    """INSERT INTO account_avatars(role,account_id,revision,png) VALUES(?,?,?,?)
                    ON CONFLICT(role,account_id) DO UPDATE SET revision=excluded.revision,png=excluded.png""",
                    (role, target, revision, png),
                )
        return {"revision": revision}

    @router.get("/{role}/{public_id}")
    def image(role: Literal["admin", "bidder"], public_id: int, request: Request):
        with store.connect() as conn:
            target = account_id(conn, request.state.identity, role, public_id)
            row = conn.execute("SELECT png FROM account_avatars WHERE role=? AND account_id=?", (role, target)).fetchone()
        if not row:
            raise HTTPException(404, "Avatar not found.")
        return Response(row["png"], media_type="image/png", headers={"Cache-Control": "private, no-store"})

    return router
