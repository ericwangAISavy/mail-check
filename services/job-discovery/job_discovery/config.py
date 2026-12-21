"""Settings read from the environment (see .env.example). Nothing here touches OfferPath's configuration."""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path


def _load_env_file(path: Path) -> None:
    """Read KEY=VALUE lines into os.environ without overriding values already set."""
    if not path.is_file():
        return
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, _, value = line.partition("=")
        os.environ.setdefault(key.strip(), value.strip().strip('"').strip("'"))


def _float(name: str, default: float) -> float:
    try:
        return float(os.environ.get(name, default))
    except ValueError:
        return default


def _int(name: str, default: int) -> int:
    try:
        return int(os.environ.get(name, default))
    except ValueError:
        return default


SERVICE_ROOT = Path(__file__).resolve().parent.parent


@dataclass(frozen=True)
class Settings:
    database_path: Path
    gateway_secret: str
    host: str = "127.0.0.1"
    port: int = 52480
    # Worker behaviour
    max_concurrency: int = 4
    provider_min_interval: float = 1.0
    request_timeout: float = 20.0
    max_response_bytes: int = 25_000_000
    lease_seconds: float = 300.0
    tick_seconds: float = 5.0
    close_after_misses: int = 2
    min_interval: float = 15 * 60
    max_interval: float = 12 * 3600
    max_backoff: float = 24 * 3600
    jitter: float = 0.1
    user_agent: str = "OfferPath-JobDiscovery/1.0 (+public job board sync)"
    signature_max_age: float = 60.0
    dev_identity: str = ""
    extra: dict = field(default_factory=dict)


def load_settings(env_file: Path | None = None) -> Settings:
    _load_env_file(env_file or SERVICE_ROOT / ".env")
    db = os.environ.get("DISCOVERY_DATABASE_PATH") or str(SERVICE_ROOT / "data" / "job-discovery.db")
    secret = os.environ.get("DISCOVERY_GATEWAY_SECRET", "")
    secret_file = os.environ.get("DISCOVERY_GATEWAY_SECRET_FILE", "")
    if not secret and secret_file and Path(secret_file).is_file():
        secret = Path(secret_file).read_text(encoding="utf-8").strip()
    host = os.environ.get("DISCOVERY_HOST", "127.0.0.1")
    dev_identity = os.environ.get("DISCOVERY_INSECURE_DEV_IDENTITY", "")
    if dev_identity and host not in ("127.0.0.1", "localhost", "::1"):
        raise RuntimeError("DISCOVERY_INSECURE_DEV_IDENTITY is only allowed when DISCOVERY_HOST is a loopback address.")
    return Settings(
        database_path=Path(db),
        gateway_secret=secret,
        host=host,
        port=_int("DISCOVERY_PORT", 52480),
        max_concurrency=max(1, _int("DISCOVERY_MAX_CONCURRENCY", 4)),
        provider_min_interval=max(0.0, _float("DISCOVERY_PROVIDER_MIN_INTERVAL", 1.0)),
        request_timeout=_float("DISCOVERY_REQUEST_TIMEOUT", 20.0),
        lease_seconds=_float("DISCOVERY_LEASE_SECONDS", 300.0),
        tick_seconds=_float("DISCOVERY_TICK_SECONDS", 5.0),
        close_after_misses=max(1, _int("DISCOVERY_CLOSE_AFTER_MISSES", 2)),
        dev_identity=dev_identity,
    )
