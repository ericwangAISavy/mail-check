import time
from pathlib import Path

import pytest

from job_discovery.config import Settings
from job_discovery.db import open_database
from job_discovery.identity import Identity, sign

SECRET = "test-secret"


@pytest.fixture
def settings(tmp_path: Path) -> Settings:
    return Settings(database_path=tmp_path / "discovery.db", gateway_secret=SECRET, jitter=0.0)


@pytest.fixture
def conn(settings):
    connection = open_database(settings.database_path)
    yield connection
    connection.close()


# Job Discovery is owner-only; separate user keys still prove per-user isolation.
ADMIN = Identity("ws1", "admin:1", "owner")
OTHER_ADMIN = Identity("ws1", "admin:2", "owner")
OTHER_WORKSPACE = Identity("ws2", "admin:9", "owner")


def signed_headers(method: str, path: str, identity: Identity = ADMIN, *, secret: str = SECRET, ts: float | None = None) -> dict:
    stamp = str(int(ts if ts is not None else time.time()))
    return {
        "X-Discovery-Workspace": identity.workspace_id, "X-Discovery-User": identity.user_key,
        "X-Discovery-Role": identity.role, "X-Discovery-Timestamp": stamp,
        "X-Discovery-Signature": sign(secret, stamp, method, path, identity.workspace_id, identity.user_key, identity.role),
    }
