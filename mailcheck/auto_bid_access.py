"""Companion credentials scoped to one OfferPath workspace and applicant."""

import hashlib
import re
import secrets
import time
import uuid


SCHEMA = """
CREATE TABLE IF NOT EXISTS auto_bid_devices (
    id TEXT PRIMARY KEY,
    workspace_id TEXT NOT NULL REFERENCES workspaces(id),
    account_id INTEGER NOT NULL,
    account_generation TEXT NOT NULL,
    bidder_id INTEGER NOT NULL,
    label TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    expires_at REAL NOT NULL,
    revoked_at REAL
);
"""
LIFETIME = 30 * 24 * 60 * 60


def credential_path(path, method):
    match = re.fullmatch(
        r"/api/v1/applicants/([1-9][0-9]{0,17})/job-queue/"
        r"(changes|ingest|ingest-complex|outcomes|items/[A-Za-z0-9_-]{1,128}/claim)", path,
    )
    if match and method == ("GET" if match[2] == "changes" else "POST"):
        return int(match[1])
    return None


def _digest(secret):
    return hashlib.sha256(secret.encode("ascii")).hexdigest()


def _public(row):
    return {
        "deviceId": row["id"],
        "workspaceId": row["workspace_id"],
        "accountId": row["account_id"],
        "accountGeneration": row["account_generation"],
        "bidderId": row["bidder_id"],
        "label": row["label"],
        "expiresAt": row["expires_at"],
        "revoked": row["revoked_at"] is not None,
    }


class AutoBidAccess:
    def __init__(self, store):
        self.store = store
        with store.connect() as conn:
            conn.execute(SCHEMA)

    def provision(self, workspace, account, generation, bidder, label, *, actor):
        device = uuid.uuid4().hex
        secret = secrets.token_urlsafe(32)
        with self.store.connect() as conn:
            conn.execute(
                """INSERT INTO auto_bid_devices
                   (id,workspace_id,account_id,account_generation,bidder_id,label,token_hash,expires_at)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (device, workspace, account, generation, bidder, label, _digest(secret), time.time() + LIFETIME),
            )
            row = self._device(conn, workspace, device)
            self.store.audit(conn, actor, "auto_bid_device_provision", device)
        return {**_public(row), "secret": secret}

    @staticmethod
    def _device(conn, workspace, device):
        return conn.execute(
            "SELECT * FROM auto_bid_devices WHERE workspace_id=? AND id=?", (workspace, device)
        ).fetchone()

    def list_devices(self, workspace):
        with self.store.connect() as conn:
            return [
                _public(row)
                for row in conn.execute(
                    "SELECT * FROM auto_bid_devices WHERE workspace_id=? ORDER BY label,id", (workspace,)
                )
            ]

    def rotate(self, workspace, device, *, actor):
        secret = secrets.token_urlsafe(32)
        with self.store.connect() as conn:
            result = conn.execute(
                """UPDATE auto_bid_devices SET token_hash=?,expires_at=?
                   WHERE workspace_id=? AND id=? AND revoked_at IS NULL""",
                (_digest(secret), time.time() + LIFETIME, workspace, device),
            )
            if result.rowcount != 1:
                raise LookupError("Companion device not found.")
            row = self._device(conn, workspace, device)
            self.store.audit(conn, actor, "auto_bid_device_rotate", device)
        return {**_public(row), "secret": secret}

    def revoke(self, workspace, device, *, actor):
        with self.store.connect() as conn:
            result = conn.execute(
                """UPDATE auto_bid_devices SET revoked_at=?
                   WHERE workspace_id=? AND id=? AND revoked_at IS NULL""",
                (time.time(), workspace, device),
            )
            if result.rowcount != 1:
                raise LookupError("Companion device not found.")
            self.store.audit(conn, actor, "auto_bid_device_revoke", device)

    def authenticate(self, secret, workspace, account):
        if not secret or not isinstance(secret, str) or not secret.isascii() or len(secret) != 43:
            return None
        with self.store.connect() as conn:
            row = conn.execute(
                """SELECT d.* FROM auto_bid_devices d JOIN workspaces w ON w.id=d.workspace_id
                   WHERE w.enabled=1 AND d.token_hash=? AND d.workspace_id=? AND d.account_id=?
                   AND d.expires_at>? AND d.revoked_at IS NULL""",
                (_digest(secret), workspace, account, time.time()),
            ).fetchone()
        return _public(row) if row else None
