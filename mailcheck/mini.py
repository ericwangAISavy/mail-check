"""Compact, read-only status for the OfferPath Mini desktop companion.

Every number here comes from the function the full application already uses for
it, so Mini and the main window cannot disagree: today's applications from
``payments`` (the Chicago-day count behind Weekly Work Progress), the queue from
``db.triage_counts`` (the Triage count), interviews from ``interviews.list_events``
(the Interviews calendar). Nothing here marks mail read, completed or seen.
"""
from __future__ import annotations
from datetime import datetime, timedelta, timezone
from . import db, interviews, payments
from .taxonomy import CATEGORIES, is_queue_category, label_of, tier_of

QUEUE_CATEGORIES = [c.name for c in CATEGORIES if is_queue_category(c.name)]
#: Categories that are time-sensitive by nature, not merely "needs a reply".
URGENT_CATEGORIES = frozenset(("interview_invite", "offer", "assessment"))
QUEUE_DAYS = 30
RECENT_HOURS = 24
PRIORITY_ITEMS = 6
INTERVIEW_ITEMS = 5
INTERVIEW_DAYS = 7
DEFAULT_LENGTH = timedelta(hours=1)


def _utc(value) -> datetime | None:
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def applications(conn) -> dict:
    """Today's checked applications in total and per bidder, Chicago day."""
    import inspect
    from .sourcing_verification import completed_account_counts
    day = payments.today().isoformat()
    # Ask for exactly what payments.checked_today asks for, so the totals always agree, whichever
    # version of the aggregation this build has.
    options = {"dated_manual_checks": True} if "dated_manual_checks" in inspect.signature(completed_account_counts).parameters else {}
    by_bidder: dict[int | None, int] = {}
    for (who, _account, _day), count in completed_account_counts(conn, day, day, **options).items():
        by_bidder[who] = by_bidder.get(who, 0) + count
    # Same roster and order as the activity chart (removed bidders left out, sorted by name),
    # so a person keeps the colour they have in Bidder management and the team chart.
    roster = conn.execute("SELECT id,name,disabled_at FROM bidders WHERE removed_at IS NULL ORDER BY name").fetchall()
    people = []
    for index, row in enumerate(roster):
        count = by_bidder.get(row["id"], 0)
        if row["disabled_at"] and not count:
            continue
        people.append({"id": row["id"], "name": row["name"], "count": count, "color": index % 7})
    return {"today": sum(by_bidder.values()), "unassigned": by_bidder.get(None, 0),
            "day": day, "timezone": payments.ZONE.key, "bidders": people}


def priority(conn, *, now: datetime, subjects: bool) -> dict:
    """The Triage queue, the way Triage counts it, plus what is new and urgent."""
    since = (now - timedelta(days=QUEUE_DAYS)).isoformat()
    counts, summary = db.triage_counts(conn, since_iso=since, handled=False)
    waiting = counts.get("unclassified", 0)
    rows = db.query_triaged(conn, categories=QUEUE_CATEGORIES, since_iso=since, handled=False, limit=500)
    recent_from = now - timedelta(hours=RECENT_HOURS)
    items, recent, urgent = [], 0, 0
    for row in rows:
        received = _utc(row["date_utc"] or row["fetched_at"])
        fresh = bool(received and received >= recent_from)
        recent += fresh
        urgent += fresh and row["category"] in URGENT_CATEGORIES
        if len(items) < PRIORITY_ITEMS:
            item = {"pk": row["pk"], "category": row["category"], "label": label_of(row["category"]),
                    "tier": tier_of(row["category"]), "account": row["account_label"],
                    "received": received.isoformat() if received else None, "fresh": fresh}
            if subjects:
                item.update(subject=row["subject"] or "(no subject)", sender=row["from_name"] or row["from_addr"] or "")
            items.append(item)
    return {"total": max(0, summary["actionable"] - waiting), "recent": recent, "urgent": urgent,
            "waiting": waiting, "items": items}


def upcoming_interviews(conn, *, now: datetime, details: bool) -> list[dict]:
    """Interviews that are under way or still to come, soonest first."""
    horizon = now + timedelta(days=INTERVIEW_DAYS)
    found = []
    for event in interviews.list_events(conn, now=now):
        if event["extraction_rank"] < 2 or not event["start_at"] or event["status"] in ("Cancelled", "Completed"):
            continue
        start = _utc(event["start_at"])
        if start is None:
            continue
        end = _utc(event["end_at"]) if event.get("end_at") else None
        end = end if end and end > start else start + DEFAULT_LENGTH
        if end <= now or start > horizon:
            continue
        item = {"id": event["id"], "start": start.isoformat(), "end": end.isoformat(), "status": event["status"],
                "stage": event.get("stage") or "", "platform": event.get("meeting_platform") or "",
                "can_join": bool(event.get("meeting_url")), "needs_review": bool(event["needs_review"])}
        if details:
            item.update(company=event.get("company") or "", role=event.get("role") or "")
        found.append((start, item))
    found.sort(key=lambda pair: pair[0])
    return [item for _start, item in found[:INTERVIEW_ITEMS]]


def meeting_url(conn, event_id: int) -> str | None:
    """The https meeting address of one upcoming interview, already vetted by ``interviews.safe_url``."""
    row = conn.execute("SELECT meeting_url FROM interview_events WHERE id=?", (event_id,)).fetchone()
    return interviews.safe_url(row["meeting_url"]) if row else None


def summary(conn, *, now: datetime | None = None, details: bool = False, subjects: bool = False) -> dict:
    """``details`` adds company and role to interviews; ``subjects`` adds message subjects and senders."""
    now = now or datetime.now(timezone.utc)
    return {"generated_at": now.isoformat(), "applications": applications(conn),
            "priority": priority(conn, now=now, subjects=subjects),
            "interviews": upcoming_interviews(conn, now=now, details=details)}
