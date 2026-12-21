"""Where admins download the OfferPath desktop app.

The desktop app updates itself from the same feed (desktop/package.json -> build.publish), so the
web page offers exactly the installer that installed apps are told about: the newest published
``desktop-v*`` release. The feed is read on the server, validated, and cached briefly; the browser
only ever receives a GitHub download address built from checked values.
"""

from __future__ import annotations

import re
import threading
import time
import urllib.request
from typing import Callable

REPO = "ericwangAISavy/mail-check"
FEED_URL = f"https://github.com/{REPO}/releases/latest/download/latest.yml"
RELEASES_URL = f"https://github.com/{REPO}/releases"
CACHE_SECONDS = 600
TIMEOUT_SECONDS = 8
MAX_FEED_BYTES = 16 * 1024

_VERSION = re.compile(r"^\d{1,4}\.\d{1,4}\.\d{1,4}$")
_FILE = re.compile(r"^OfferPath-Setup-\d{1,4}\.\d{1,4}\.\d{1,4}\.exe$")
_SHA512 = re.compile(r"^[A-Za-z0-9+/]{86}==$")


class FeedError(RuntimeError):
    """The update feed could not be read or did not look like an OfferPath release."""


def _field(text: str, name: str) -> str:
    match = re.search(rf"^{name}:\s*'?([^'\r\n]*)'?\s*$", text, re.MULTILINE)
    return match.group(1).strip() if match else ""


def parse_feed(text: str) -> dict:
    """Read electron-builder's latest.yml (top-level keys only) into checked values."""
    version, path = _field(text, "version"), _field(text, "path")
    if not _VERSION.match(version):
        raise FeedError("The update feed has no valid version.")
    if not _FILE.match(path) or version not in path:
        raise FeedError("The update feed does not name an OfferPath installer.")
    size_match = re.search(rf"^\s*-?\s*url:\s*{re.escape(path)}\s*$[\s\S]*?^\s*size:\s*(\d+)\s*$", text, re.MULTILINE)
    size = int(size_match.group(1)) if size_match else None
    sha512 = _field(text, "sha512")
    released = _field(text, "releaseDate")
    return {
        "version": version,
        "file": path,
        "size": size,
        "sha512": sha512 if _SHA512.match(sha512) else None,
        "released": released if re.match(r"^\d{4}-\d{2}-\d{2}T[\d:.]+Z$", released) else None,
        "url": f"https://github.com/{REPO}/releases/download/desktop-v{version}/{path}",
        "release_page": f"{RELEASES_URL}/tag/desktop-v{version}",
        "platform": "Windows 10 and 11 (64-bit)",
    }


def _fetch() -> str:
    request = urllib.request.Request(FEED_URL, headers={"User-Agent": "OfferPath", "Accept": "text/yaml, text/plain"})
    with urllib.request.urlopen(request, timeout=TIMEOUT_SECONDS) as response:  # noqa: S310 - fixed https address
        if response.status != 200:
            raise FeedError(f"The update feed answered {response.status}.")
        return response.read(MAX_FEED_BYTES).decode("utf-8", "replace")


_lock = threading.Lock()
_cache: dict = {"at": 0.0, "value": None}


def latest(fetch: Callable[[], str] | None = None, now: Callable[[], float] | None = None) -> dict:
    """The newest published desktop installer. A recent good answer is reused; a failed refresh keeps it."""
    fetch, now = fetch or _fetch, now or time.monotonic
    with _lock:
        cached = _cache["value"]
        if cached and now() - _cache["at"] < CACHE_SECONDS:
            return cached
    try:
        value = parse_feed(fetch())
    except FeedError:
        if cached:
            return cached
        raise
    except Exception as exc:  # network trouble: keep serving the last good answer if there is one
        if cached:
            return cached
        raise FeedError("Could not reach the release server.") from exc
    with _lock:
        _cache.update(at=now(), value=value)
    return value


def clear_cache() -> None:
    with _lock:
        _cache.update(at=0.0, value=None)
