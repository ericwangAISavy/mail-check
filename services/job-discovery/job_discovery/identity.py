"""Trusted identity from the OfferPath gateway.

The gateway authenticates the browser session and forwards the request with a workspace, a user key,
and a role, signed with a shared secret (HMAC-SHA256) over the method, path, and a timestamp. The
service never accepts a user or workspace id from the request body or query string.
"""

from __future__ import annotations

import hashlib
import hmac
import re
import time
from dataclasses import dataclass

HEADER_WORKSPACE = "x-discovery-workspace"
HEADER_USER = "x-discovery-user"
HEADER_ROLE = "x-discovery-role"
HEADER_TIMESTAMP = "x-discovery-timestamp"
HEADER_SIGNATURE = "x-discovery-signature"
_VALUE = re.compile(r"[A-Za-z0-9:_.\-]{1,128}")
ROLES = ("admin", "owner", "bidder")


@dataclass(frozen=True)
class Identity:
    workspace_id: str
    user_key: str
    role: str

    @property
    def can_manage_sources(self) -> bool:
        return self.role == "owner"

    @property
    def is_owner(self) -> bool:
        return self.role == "owner"


def signing_payload(timestamp: str, method: str, path: str, workspace: str, user: str, role: str) -> bytes:
    return "\n".join(("v1", timestamp, method.upper(), path, workspace, user, role)).encode()


def sign(secret: str, timestamp: str, method: str, path: str, workspace: str, user: str, role: str) -> str:
    return hmac.new(secret.encode(), signing_payload(timestamp, method, path, workspace, user, role), hashlib.sha256).hexdigest()


class IdentityError(Exception):
    pass


def verify(headers, method: str, path: str, secret: str, *, max_age: float = 60.0, now: float | None = None,
           dev_identity: str = "") -> Identity:
    if dev_identity and not headers.get(HEADER_SIGNATURE):
        workspace, _, rest = dev_identity.partition(":")
        user, _, role = rest.rpartition(":")
        return Identity(workspace, user, role or "owner")
    if not secret:
        raise IdentityError("The service has no gateway secret configured.")
    workspace = headers.get(HEADER_WORKSPACE, "")
    user = headers.get(HEADER_USER, "")
    role = headers.get(HEADER_ROLE, "")
    timestamp = headers.get(HEADER_TIMESTAMP, "")
    signature = headers.get(HEADER_SIGNATURE, "")
    if not all(_VALUE.fullmatch(v) for v in (workspace, user, timestamp)) or role not in ROLES:
        raise IdentityError("Missing or malformed identity.")
    try:
        age = abs((now or time.time()) - float(timestamp))
    except ValueError as exc:
        raise IdentityError("Malformed timestamp.") from exc
    if age > max_age:
        raise IdentityError("The request signature has expired.")
    expected = sign(secret, timestamp, method, path, workspace, user, role)
    if not hmac.compare_digest(expected, signature):
        raise IdentityError("Invalid request signature.")
    return Identity(workspace, user, role)
