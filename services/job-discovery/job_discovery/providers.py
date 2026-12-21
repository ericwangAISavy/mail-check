"""Greenhouse and Ashby: fetch a board's public postings and normalise them.

A snapshot is "complete" only when the response is a well-formed, full list of the board's postings.
Only complete snapshots may count toward closing jobs that are missing from them.
"""

from __future__ import annotations

import hashlib
import html
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import nh3

from .boards import BoardRef, api_url

ALLOWED_TAGS = {
    "a", "b", "blockquote", "br", "code", "div", "em", "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i",
    "li", "ol", "p", "pre", "span", "strong", "sub", "sup", "table", "tbody", "td", "th", "thead", "tr", "u", "ul",
}
ALLOWED_ATTRIBUTES = {"a": {"href", "title"}, "td": {"colspan", "rowspan"}, "th": {"colspan", "rowspan"}}
MAX_DESCRIPTION = 200_000


def sanitize_html(value: str) -> str:
    if not value:
        return ""
    cleaned = nh3.clean(
        value[:MAX_DESCRIPTION * 2],
        tags=ALLOWED_TAGS,
        attributes=ALLOWED_ATTRIBUTES,
        url_schemes={"http", "https", "mailto"},
        link_rel="noopener noreferrer nofollow",
        strip_comments=True,
    )
    return cleaned[:MAX_DESCRIPTION]


def parse_time(value) -> float | None:
    if not value or not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=timezone.utc)
    return parsed.timestamp()


def retry_after_seconds(value: str | None, now: float) -> float | None:
    if not value:
        return None
    value = value.strip()
    if value.isdigit():
        return float(value)
    try:
        when = parsedate_to_datetime(value)
    except (TypeError, ValueError):
        return None
    if when.tzinfo is None:
        when = when.replace(tzinfo=timezone.utc)
    return max(0.0, when.timestamp() - now)


@dataclass
class Posting:
    external_id: str
    title: str
    company: str
    location: str = ""
    workplace: str = "unknown"
    employment_type: str = "unknown"
    department: str = ""
    job_url: str = ""
    apply_url: str = ""
    description_html: str = ""
    compensation: str = ""
    published_at: float | None = None
    source_updated_at: float | None = None

    def content_hash(self) -> str:
        fields = [self.title, self.company, self.location, self.workplace, self.employment_type, self.department,
                  self.job_url, self.apply_url, self.description_html, self.compensation,
                  self.published_at, self.source_updated_at]
        return hashlib.sha256(json.dumps(fields, separators=(",", ":"), default=str).encode()).hexdigest()


@dataclass
class Snapshot:
    postings: list[Posting]
    complete: bool
    reason: str = ""
    company_name: str = ""
    skipped: int = 0
    warnings: list[str] = field(default_factory=list)


class ProviderError(Exception):
    def __init__(self, message: str, *, status: int | None = None, retry_after: float | None = None, not_found: bool = False):
        super().__init__(message)
        self.status = status
        self.retry_after = retry_after
        self.not_found = not_found


_SAFE_URL = re.compile(r"https://[^\s\"'<>]+")


def _safe_url(value) -> str:
    return value if isinstance(value, str) and _SAFE_URL.fullmatch(value) and len(value) <= 2000 else ""


def infer_workplace(*texts: str) -> str:
    joined = " ".join(t for t in texts if t).casefold()
    if not joined.strip():
        return "unknown"
    if "hybrid" in joined:
        return "hybrid"
    if re.search(r"\bremote\b", joined):
        return "remote"
    return "onsite"


EMPLOYMENT_TYPES = ("full_time", "part_time", "contract", "internship", "temporary", "unknown")


def normalize_employment(value: str | None, title: str = "") -> str:
    text = (value or "").casefold().replace("-", "").replace("_", "").replace(" ", "")
    mapping = {"fulltime": "full_time", "parttime": "part_time", "contract": "contract", "contractor": "contract",
               "intern": "internship", "internship": "internship", "temporary": "temporary", "temp": "temporary"}
    if text in mapping:
        return mapping[text]
    from .matching import title_matches
    if title_matches(title, ["intern", "internship", "co-op"], []):
        return "internship"
    if title_matches(title, ["contract", "contractor"], []):
        return "contract"
    return "unknown"


def parse_greenhouse(ref: BoardRef, payload) -> Snapshot:
    if not isinstance(payload, dict) or not isinstance(payload.get("jobs"), list):
        return Snapshot([], False, "The Greenhouse response did not contain a job list.")
    postings: list[Posting] = []
    skipped = 0
    company = ""
    for item in payload["jobs"]:
        if not isinstance(item, dict) or item.get("id") is None or not isinstance(item.get("title"), str):
            skipped += 1
            continue
        company = company or (item.get("company_name") or "")
        location = (item.get("location") or {}).get("name", "") if isinstance(item.get("location"), dict) else ""
        offices = [o.get("name", "") for o in item.get("offices") or [] if isinstance(o, dict)]
        departments = [d.get("name", "") for d in item.get("departments") or [] if isinstance(d, dict)]
        employment = None
        for meta in item.get("metadata") or []:
            if isinstance(meta, dict) and str(meta.get("name", "")).casefold() in ("employment type", "employment_type", "job type"):
                employment = meta.get("value") if isinstance(meta.get("value"), str) else None
        url = _safe_url(item.get("absolute_url"))
        postings.append(Posting(
            external_id=str(item["id"]),
            title=item["title"].strip()[:300],
            company=(item.get("company_name") or ref.board_id)[:200],
            location=location[:300],
            workplace=infer_workplace(location, *offices),
            employment_type=normalize_employment(employment, item["title"]),
            department=", ".join(d for d in departments if d)[:300],
            job_url=url,
            apply_url=url,
            # Greenhouse returns the description HTML entity-escaped.
            description_html=sanitize_html(html.unescape(item.get("content") or "")),
            # first_published is the publication date when present. updated_at is NOT a publication date.
            published_at=parse_time(item.get("first_published")),
            source_updated_at=parse_time(item.get("updated_at")),
        ))
    total = (payload.get("meta") or {}).get("total") if isinstance(payload.get("meta"), dict) else None
    complete, reason = True, ""
    if isinstance(total, int) and total != len(payload["jobs"]):
        complete, reason = False, f"Greenhouse reported {total} jobs but returned {len(payload['jobs'])}."
    if skipped:
        complete, reason = False, f"{skipped} postings were malformed."
    return Snapshot(postings, complete, reason, company_name=company, skipped=skipped)


def display_name(board_id: str) -> str:
    """Ashby's posting API has no company name: "acme-labs" -> "Acme Labs"; mixed-case ids are kept as typed."""
    if board_id.islower():
        return " ".join(part.capitalize() for part in re.split(r"[-_.]+", board_id) if part) or board_id
    return board_id


def _ashby_compensation(item: dict) -> str:
    comp = item.get("compensation")
    if isinstance(comp, dict):
        for key in ("scrapeableCompensationSalarySummary", "compensationTierSummary"):
            if isinstance(comp.get(key), str) and comp[key].strip():
                return comp[key].strip()[:300]
    return ""


def parse_ashby(ref: BoardRef, payload) -> Snapshot:
    if not isinstance(payload, dict) or not isinstance(payload.get("jobs"), list):
        return Snapshot([], False, "The Ashby response did not contain a job list.")
    postings: list[Posting] = []
    skipped = unlisted = 0
    for item in payload["jobs"]:
        if not isinstance(item, dict) or not item.get("id") or not isinstance(item.get("title"), str):
            skipped += 1
            continue
        if item.get("isListed") is False:
            unlisted += 1  # unlisted postings are never shown
            continue
        locations = [item.get("location") or ""]
        for secondary in item.get("secondaryLocations") or []:
            if isinstance(secondary, dict) and secondary.get("location"):
                locations.append(secondary["location"])
        location = "; ".join(dict.fromkeys(l for l in locations if isinstance(l, str) and l))
        workplace_type = str(item.get("workplaceType") or "").casefold()
        workplace = {"remote": "remote", "hybrid": "hybrid", "onsite": "onsite", "on-site": "onsite"}.get(workplace_type)
        if not workplace:
            workplace = "remote" if item.get("isRemote") else infer_workplace(location)
        job_url = _safe_url(item.get("jobUrl"))
        postings.append(Posting(
            external_id=str(item["id"]).lower(),
            title=item["title"].strip()[:300],
            company=display_name(ref.board_id)[:200],
            location=location[:300],
            workplace=workplace,
            employment_type=normalize_employment(item.get("employmentType"), item["title"]),
            department=" · ".join(x for x in (item.get("department"), item.get("team")) if isinstance(x, str) and x)[:300],
            job_url=job_url,
            apply_url=_safe_url(item.get("applyUrl")) or job_url,
            description_html=sanitize_html(item.get("descriptionHtml") or ""),
            compensation=_ashby_compensation(item),
            published_at=parse_time(item.get("publishedAt")),
            source_updated_at=parse_time(item.get("updatedAt")),
        ))
    snapshot = Snapshot(postings, skipped == 0, f"{skipped} postings were malformed." if skipped else "", skipped=skipped,
                        company_name=display_name(ref.board_id))
    if unlisted:
        snapshot.warnings.append(f"{unlisted} unlisted postings excluded.")
    return snapshot


PARSERS = {"greenhouse": parse_greenhouse, "ashby": parse_ashby}


async def fetch_snapshot(client, ref: BoardRef, *, max_bytes: int, now: float) -> tuple[Snapshot, int]:
    """Fetch one board. Redirects are not followed; the body is size-capped."""
    url = api_url(ref)
    async with client.stream("GET", url, headers={"Accept": "application/json"}) as response:
        status = response.status_code
        if status == 404:
            raise ProviderError("The board was not found.", status=status, not_found=True)
        if status == 429 or status >= 500:
            raise ProviderError(f"The provider returned HTTP {status}.", status=status,
                                retry_after=retry_after_seconds(response.headers.get("retry-after"), now))
        if status != 200:
            raise ProviderError(f"The provider returned HTTP {status}.", status=status,
                                retry_after=retry_after_seconds(response.headers.get("retry-after"), now))
        chunks: list[bytes] = []
        size = 0
        async for chunk in response.aiter_bytes():
            size += len(chunk)
            if size > max_bytes:
                raise ProviderError("The board response is too large.", status=status)
            chunks.append(chunk)
    try:
        payload = json.loads(b"".join(chunks))
    except ValueError as exc:
        raise ProviderError("The provider returned malformed JSON.", status=status) from exc
    return PARSERS[ref.provider](ref, payload), status
