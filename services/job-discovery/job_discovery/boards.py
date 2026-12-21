"""Board identity: parse public job-board URLs into (provider, board id) and build provider API URLs.

Provider API URLs are built only from a validated board id on a fixed host. A URL a user supplies is
parsed for its board id and never fetched. Board ids keep their original case.
"""

from __future__ import annotations

import csv
import io
import re
from dataclasses import dataclass
from urllib.parse import parse_qs, quote, unquote, urlsplit

PROVIDERS = ("greenhouse", "ashby")
GREENHOUSE_HOSTS = {"boards.greenhouse.io", "job-boards.greenhouse.io"}
ASHBY_HOSTS = {"jobs.ashbyhq.com"}
_BOARD_ID = {
    "greenhouse": re.compile(r"[A-Za-z0-9][A-Za-z0-9_-]{0,99}"),
    "ashby": re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,99}"),
}
_GREENHOUSE_JOB = re.compile(r"[0-9]{1,20}")
_ASHBY_JOB = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_URL_IN_TEXT = re.compile(r"https?://[^\s<>\"',;]+", re.IGNORECASE)
_RESERVED_GREENHOUSE = {"embed", "v1", "api", "assets", "favicon.ico", "robots.txt"}
_RESERVED_ASHBY = {"api", "embed", "favicon.ico", "robots.txt"}


@dataclass(frozen=True)
class BoardRef:
    provider: str
    board_id: str
    job_id: str | None = None

    @property
    def key(self) -> tuple[str, str]:
        return (self.provider, self.board_id)


class UnsupportedUrl(ValueError):
    """A well-formed URL for a host this service does not track."""


def valid_board_id(provider: str, board_id: str) -> bool:
    pattern = _BOARD_ID.get(provider)
    return bool(pattern and isinstance(board_id, str) and pattern.fullmatch(board_id))


def validate_board(provider: str, board_id: str) -> BoardRef:
    provider = (provider or "").strip().lower()
    board_id = (board_id or "").strip()
    if provider not in PROVIDERS:
        raise ValueError("Choose Greenhouse or Ashby.")
    if not valid_board_id(provider, board_id) or board_id.lower() in (_RESERVED_GREENHOUSE if provider == "greenhouse" else _RESERVED_ASHBY):
        raise ValueError(f"'{board_id[:60]}' is not a valid {provider.title()} board id.")
    return BoardRef(provider, board_id)


def api_url(ref: BoardRef) -> str:
    validate_board(ref.provider, ref.board_id)
    board = quote(ref.board_id, safe="")
    if ref.provider == "greenhouse":
        return f"https://boards-api.greenhouse.io/v1/boards/{board}/jobs?content=true"
    return f"https://api.ashbyhq.com/posting-api/job-board/{board}?includeCompensation=true"


def parse_board_url(url: str) -> BoardRef:
    """Return the board (and job, when present) a public board URL points to.

    Raises UnsupportedUrl for other hosts and ValueError for malformed URLs.
    """
    text = (url or "").strip()
    if len(text) > 2000:
        raise ValueError("URL is too long.")
    if "://" not in text:
        text = "https://" + text
    try:
        parts = urlsplit(text)
        host = (parts.hostname or "").lower()
    except ValueError as exc:
        raise ValueError("Not a valid URL.") from exc
    if parts.scheme.lower() not in ("http", "https") or not host or "." not in host:
        raise ValueError("Not a valid URL.")
    if parts.username or parts.password or (parts.port not in (None, 80, 443)):
        raise ValueError("Not a valid URL.")
    segments = [unquote(segment) for segment in parts.path.split("/") if segment]
    if host in GREENHOUSE_HOSTS:
        return _parse_greenhouse(segments, parse_qs(parts.query))
    if host in ASHBY_HOSTS:
        return _parse_ashby(segments)
    raise UnsupportedUrl(host)


def _parse_greenhouse(segments: list[str], query: dict[str, list[str]]) -> BoardRef:
    if segments and segments[0] == "embed":
        board = (query.get("for") or [""])[0]
        job = (query.get("token") or [None])[0]
        ref = validate_board("greenhouse", board)
        return BoardRef(ref.provider, ref.board_id, job if job and _GREENHOUSE_JOB.fullmatch(job) else None)
    if not segments:
        raise ValueError("The Greenhouse URL has no board name.")
    ref = validate_board("greenhouse", segments[0])
    job = None
    if len(segments) >= 3 and segments[1] == "jobs" and _GREENHOUSE_JOB.fullmatch(segments[2]):
        job = segments[2]
    return BoardRef(ref.provider, ref.board_id, job)


def _parse_ashby(segments: list[str]) -> BoardRef:
    if not segments:
        raise ValueError("The Ashby URL has no board name.")
    ref = validate_board("ashby", segments[0])
    job = segments[1] if len(segments) >= 2 and _ASHBY_JOB.fullmatch(segments[1]) else None
    return BoardRef(ref.provider, ref.board_id, job.lower() if job else None)


def parse_board_line(line: str) -> BoardRef:
    """Accept a board URL, or 'greenhouse:token' / 'ashby:name' shorthand."""
    text = line.strip()
    match = re.fullmatch(r"(greenhouse|ashby)\s*[:/]\s*(\S+)", text, re.IGNORECASE)
    if match:
        return validate_board(match[1], match[2])
    return parse_board_url(text)


@dataclass
class ImportResult:
    boards: dict[tuple[str, str], BoardRef]
    applications: set[tuple[str, str, str]]
    seen: int = 0
    supported: int = 0
    unsupported: int = 0
    invalid: int = 0
    invalid_examples: list[str] | None = None
    unsupported_hosts: dict[str, int] | None = None


def extract_boards(text: str, *, fmt: str = "text") -> ImportResult:
    """Find board references in pasted text, a list of URLs, or CSV content."""
    candidates: list[str] = []
    if fmt == "csv":
        reader = csv.reader(io.StringIO(text))
        for row in reader:
            for cell in row:
                cell = cell.strip()
                if not cell:
                    continue
                found = _URL_IN_TEXT.findall(cell)
                if found:
                    candidates.extend(found)
                elif re.fullmatch(r"(greenhouse|ashby)\s*:\s*\S+", cell, re.IGNORECASE):
                    candidates.append(cell)
    else:
        for line in text.splitlines():
            line = line.strip()
            if not line:
                continue
            found = _URL_IN_TEXT.findall(line)
            if found:
                candidates.extend(found)
            else:
                candidates.extend(part for part in re.split(r"[\s,;]+", line) if part)
    return classify_urls(candidates)


def classify_urls(candidates: list[str]) -> ImportResult:
    result = ImportResult(boards={}, applications=set(), invalid_examples=[], unsupported_hosts={})
    for candidate in candidates:
        candidate = candidate.strip().rstrip(".)]")
        if not candidate:
            continue
        result.seen += 1
        try:
            ref = parse_board_line(candidate)
        except UnsupportedUrl as exc:
            result.unsupported += 1
            host = str(exc)
            result.unsupported_hosts[host] = result.unsupported_hosts.get(host, 0) + 1
            continue
        except ValueError:
            result.invalid += 1
            if len(result.invalid_examples) < 5:
                result.invalid_examples.append(candidate[:120])
            continue
        result.supported += 1
        result.boards.setdefault(ref.key, BoardRef(ref.provider, ref.board_id))
        if ref.job_id:
            result.applications.add((ref.provider, ref.board_id, ref.job_id))
    return result
