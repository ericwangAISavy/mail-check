"""Evidence-driven Interview Pipeline engine.

The pipeline is a deterministic projection of evidence that OfferPath already keeps:
the Interview calendar (``interviews.list_events``, the calendar's own event list) and
the latest Triage classification of each message. No model is called here and no source
record is modified. Only authorized human decisions are stored (``pipeline_engine_*``
tables): action states, field-level corrections, evidence links and notes.

Equivalent evidence always yields an equivalent pipeline, whatever order it arrived in,
because the whole projection is recomputed from the stored facts. Policies are documented
in docs/PIPELINE.md.
"""
from __future__ import annotations

import hashlib
import json
import re
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from .sourcing_verification import company_key as _company_key, role_key as _role_key

SCHEMA = '''
CREATE TABLE IF NOT EXISTS pipeline_engine_actions (action_id TEXT PRIMARY KEY, opportunity_id TEXT NOT NULL, state TEXT NOT NULL, until TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pipeline_engine_corrections (opportunity_id TEXT NOT NULL, field TEXT NOT NULL, value TEXT NOT NULL, at TEXT NOT NULL, PRIMARY KEY(opportunity_id, field));
CREATE TABLE IF NOT EXISTS pipeline_engine_links (evidence_key TEXT PRIMARY KEY, decision TEXT NOT NULL, opportunity_id TEXT, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pipeline_engine_notes (id INTEGER PRIMARY KEY, opportunity_id TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS pipeline_engine_history (id INTEGER PRIMARY KEY, opportunity_id TEXT, at TEXT NOT NULL, kind TEXT NOT NULL, data TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS idx_pipeline_engine_notes ON pipeline_engine_notes(opportunity_id, id);
CREATE INDEX IF NOT EXISTS idx_pipeline_engine_history ON pipeline_engine_history(opportunity_id, id);
'''

# ------------------------------------------------------------------ policy constants
#: Message categories the engine reads. They only ever attach to a hiring process.
#: Cold recruiter outreach is about a new job, never an interview already under way, so it is not read.
CATEGORIES = ("interview_invite", "assessment", "offer", "rejection", "info_request")
#: Application-portal mail (security codes, identity checks, account sign-up, unfinished applications) belongs to an
#: application, not to an interview process: it never joins a track, creates an action or restarts a wait.
PORTAL_MAIL = re.compile(
    r"\b(?:security|verification|one[- ]time|access|login|sign[- ]in|confirmation)\s+(?:code|passcode|password)\b|\bpass ?code\b|\botp\b|"
    r"\b(?:verify|confirm) (?:your )?(?:candidate )?(?:email|e-mail|account|identity)\b|\breset (?:your )?password\b|\bset(?:ting)? up (?:your|an) (?:\w+ )?account\b|"
    r"\b(?:create|activate|sign in to|log in to|complete|update)\s+(?:an?\s+|your\s+)?(?:candidate\s+)?(?:account|profile|job preferences)\b|"
    r"\bresubmi(?:t|ssion)\b|\b(?:complete|finish|submit) (?:your|the) (?:unfinished |ongoing )?(?:\w+ ){0,4}application\b|"
    r"\b(?:unfinished|incomplete) (?:job )?application\b|\bapplication is incomplete\b|"
    r"\beeo\b|\bequal employment\b|\bself[- ]identification\b|\bconsent\b|\backnowledge\b[^.]*\bpolicy\b", re.I)
#: Calendar notifications, confirmations and reminders of an interview that is already booked.
BOOKED_NOTICE = re.compile(
    r"^\s*(?:re:\s*|fw:\s*|fwd:\s*)?(?:invitation|updated invitation|new event|reminder|confirmed|confirmation|accepted|declined|"
    r"canceled event|cancelled event|event canceled|event cancelled)\b", re.I)
BOOKED_SUMMARY = re.compile(
    r"^\s*(?:a |an )?(?:confirmation|reminder|calendar invitation|notification|updated (?:calendar )?invitation)\b|"
    r"\b(?:confirm(?:s|ed|ation)?|reminder)\b[^.]*\b(?:scheduled|upcoming|booked)\b|\bmeeting link for a scheduled\b", re.I)
#: Every hiring process starts with a calendar interview. Email alone never opens one.
ACTIVATING = {"event"}
#: Evidence of continued engagement (used to detect a rejection that was followed by more activity).
ENGAGING = {"event", "interview_invite", "assessment", "offer"}
#: Email that can change the outcome or obligations; when it is ambiguous it is reviewed, not guessed.
DECISIVE = {"interview_invite", "assessment", "offer", "rejection"}
#: An interview this long after a rejection starts a new hiring process.
NEW_PROCESS_GAP = timedelta(days=21)
#: Email received this long before a process's first interview still belongs to it (the invitation, an assessment).
PRE_WINDOW = timedelta(days=45)
#: Silence after the last interview ends the track: no reply in two weeks means it did not
#: move forward; after a final round, employers often take a month to decide.
SILENCE_AFTER = timedelta(days=14)
SILENCE_AFTER_FINAL = timedelta(days=30)
#: No evidence for this long, and nothing scheduled: the opportunity is inactive (never rejected).
DORMANT_AFTER = timedelta(days=30)
#: Obligations without an employer deadline stop being surfaced after this long.
STALE_OBLIGATION = timedelta(days=14)
DUE_SOON = timedelta(hours=48)
JOIN_WINDOW = timedelta(hours=24)
UNKNOWN_COMPANIES = {"", "unknown", "unknown company", "not provided", "other", "n a", "na", "none", "interview", "meeting", "confidential"}
#: A "company" containing one of these words is a meeting title ("Interview: Danny Vo", "Evan quick call").
MEETING_TITLE_WORDS = {"interview", "interviews", "call", "meeting", "chat", "sync", "screen", "screening"}
#: A "role" mentioning a meeting is a stage name ("Recruiter Screen", "R1 interview"), not a job.
MEETING_ROLE = re.compile(r"\b(?:interview\w*|screen\w*|call|calls|round|rounds|meeting|chat|sync|intro|introduction|debrief|"
                          r"onsite|on site|phone|conversation|discussion|r\d+|touch ?base|check ?in)\b")
ROLE_STOP = {"of", "and", "the", "for", "to", "in", "a", "an"}
ROLE_STEMS = {"engineering": "engineer", "architecture": "architect", "development": "developer", "developers": "developer",
              "engineers": "engineer", "scientists": "scientist", "analytics": "analyst", "management": "manager"}
ROLE_NOISE = {"remote", "hybrid", "onsite", "contract", "contractor", "fulltime", "full", "time", "w2", "c2c", "us", "usa"}
CHICAGO = "America/Chicago"

STAGE_OF_EVENT = {
    "Recruiter Screen": "screening", "Phone Screen": "screening",
    "Technical Interview": "technical", "Coding Interview": "technical", "System Design": "technical",
    "Hiring Manager": "hiring_manager", "Behavioral Interview": "technical",
    "Onsite": "final", "Final Round": "final", "Other": "interview",
}
STAGE_LABELS = {"engaged": "Engaged", "screening": "Screening", "assessment": "Assessment", "technical": "Technical",
                "hiring_manager": "Hiring manager", "interview": "Interview", "final": "Final round", "offer": "Offer"}
OUTCOMES = {"rejected": "Rejected", "no_response": "No response", "withdrawn": "Withdrawn", "accepted": "Offer accepted", "hired": "Hired", "closed": "Closed"}
TERMINAL = set(OUTCOMES)
ACTION_TITLES = {"schedule": "Schedule interview", "assessment": "Complete assessment", "reply": "Reply to recruiter",
                 "join": "Join interview", "review_offer": "Review offer", "follow_up": "Follow up", "reschedule": "Reschedule interview"}
VIEWS = ("needs_action", "upcoming", "in_progress", "offers", "closed", "all")
MERGE_HOPS = 3


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(value: datetime | None) -> str | None:
    return value.astimezone(timezone.utc).isoformat() if value else None


def _parse(value) -> datetime | None:
    if not value or not isinstance(value, str):
        return None
    try:
        stamp = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        try:
            stamp = datetime.combine(date.fromisoformat(value[:10]), datetime.min.time())
        except ValueError:
            return None
    return (stamp if stamp.tzinfo else stamp.replace(tzinfo=timezone.utc)).astimezone(timezone.utc)


def _deadline(value) -> datetime | None:
    """An employer deadline: a date means the end of that day (Chicago)."""
    if not value or not isinstance(value, str):
        return None
    if re.fullmatch(r"\d{4}-\d{2}-\d{2}", value.strip()):
        try:
            day = date.fromisoformat(value.strip())
        except ValueError:
            return None
        return datetime.combine(day, datetime.max.time().replace(microsecond=0), ZoneInfo(CHICAGO)).astimezone(timezone.utc)
    return _parse(value)


#: Mail and scheduling services many employers share: their addresses say nothing about which employer.
SHARED_MAIL_HOSTS = ("gmail.com", "googlemail.com", "google.com", "outlook.com", "hotmail.com", "live.com", "msn.com", "yahoo.com",
                     "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com", "microsoft.com", "office365.com", "zoom.us",
                     "calendly.com", "myworkday.com", "workday.com", "lever.co", "greenhouse.io", "ashbyhq.com", "smartrecruiters.com",
                     "icims.com", "workablemail.com", "workable.com", "phenomscheduling.com", "phenompeople.com", "goodtime.io", "gem.com",
                     "linkedin.com", "indeed.com", "jobvite.com", "successfactors.com", "taleo.net", "bamboohr.com", "rippling.com",
                     "paradox.ai", "modernhire.com", "hirevue.com", "sendgrid.net", "mailgun.org", "amazonses.com")


def email_address(value) -> str:
    """``"Name <Someone@Host.com>"`` -> ``someone@host.com``."""
    text = str(value or "").strip()
    if "<" in text and ">" in text:
        text = text[text.index("<") + 1:text.index(">", text.index("<"))]
    text = text.strip().strip('"').lower()
    return text if "@" in text and " " not in text else ""


def _employer_host(address: str) -> str:
    host = address.rsplit("@", 1)[-1]
    return "" if any(host == h or host.endswith("." + h) for h in SHARED_MAIL_HOSTS) else host


def is_portal_mail(subject, summary) -> bool:
    return bool(PORTAL_MAIL.search(f"{subject or ''} | {summary or ''}"))


def is_booked_notice(e) -> bool:
    """An invitation email that only notifies, confirms or reminds about an interview already booked."""
    return e.kind == "interview_invite" and bool(BOOKED_NOTICE.search(e.title or "") or BOOKED_SUMMARY.search(e.summary or ""))


def company_key(name) -> str:
    key = _company_key(name or "")
    if key in UNKNOWN_COMPANIES or set(key.split()) & MEETING_TITLE_WORDS:
        return ""
    return key


def role_clean(value) -> str:
    """The job a role names, without stage names, requisition numbers, or work-arrangement noise.
    ``"AI Innovation Engineer - 80107"`` and ``"AI Innovation Engineer (Remote)"`` are one role;
    ``"Recruiter Screen"`` is no role at all."""
    text = re.sub(r"\([^)]*\)|\[[^\]]*\]", " ", (value or "").casefold())
    if MEETING_ROLE.search(text):
        return ""
    words = [ROLE_STEMS.get(w, w) for w in _role_key(text).split()
             if not any(ch.isdigit() for ch in w) and w not in ROLE_NOISE and w not in ROLE_STOP]
    return " ".join(words)


def _expand_initials(words: list[str], other: list[str]) -> list[str]:
    """``mts`` in one role and ``member technical staff`` in the other are the same words."""
    out = []
    for word in words:
        run = next((other[i:i + len(word)] for i in range(len(other) - len(word) + 1)
                    if len(word) >= 3 and "".join(w[0] for w in other[i:i + len(word)]) == word), None)
        out += run or [word]
    return out


def roles_related(a: str, b: str) -> bool:
    """Same role, or one role's words all inside the other's (at least two words): "Software
    Engineer" and "Senior Software Engineer". A single word ("Engineer") never joins roles."""
    if not a or not b:
        return False
    if a == b:
        return True
    wa, wb = a.split(), b.split()
    wa, wb = _expand_initials(wa, wb), _expand_initials(wb, wa)
    if wa == wb:
        return True
    small, large = sorted((set(wa), set(wb)), key=len)
    return len(small) >= 2 and small <= large


def _compact(key: str) -> str:
    return "".join(key.split())


def _prefixed(short: str, long: str) -> bool:
    """``short`` names ``long`` by its leading words ("plaud" / "plaud ai"; "stanford" / "stanford blood center")."""
    a, b = short.split(), long.split()
    return len(a) < len(b) and b[:len(a)] == a and len(_compact(short)) >= 3


def companies_related(a: str, b: str) -> bool:
    return bool(a and b) and (a == b or _compact(a) == _compact(b) or _prefixed(a, b) or _prefixed(b, a))


def feedback_matches(keys, excluded: set[str]) -> bool:
    """Negative feedback for "Toyota" covers "Toyota Financial Services"; feedback is keyed by the
    compact company name, so every leading-word prefix of each name is checked."""
    for key in keys:
        words = key.split()
        for i in range(1, len(words) + 1):
            compact = "".join(words[:i])
            if compact in excluded and (len(compact) >= 3 or i == len(words)):
                return True
    return False


def safe_url(value) -> str | None:
    try:
        parts = urlsplit(str(value or "").strip())
    except ValueError:
        return None
    return parts.geturl() if parts.scheme in ("https", "http") and parts.netloc and not parts.username else None


def _hash(*parts) -> str:
    return hashlib.sha1("|".join(str(p) for p in parts).encode()).hexdigest()[:16]


# ------------------------------------------------------------------ evidence
@dataclass
class Evidence:
    key: str
    kind: str                # event | interview_invite | assessment | offer | rejection | info_request
    account_id: int
    company: str
    company_key: str
    role: str
    role_key: str            # role_clean(role)
    at: datetime             # when the recruitment fact happened
    discovered: datetime     # when OfferPath stored it
    source_id: int
    title: str = ""
    summary: str = ""
    deadline: datetime | None = None
    thread: str = ""         # the mailbox conversation id (email only)
    senders: tuple = ()      # who sent it: the email's sender, or the senders of the emails a calendar entry came from
    # events only
    stage: str = ""
    status: str = ""
    start: datetime | None = None
    end: datetime | None = None
    meeting_url: str | None = None
    location: str = ""
    event_created: datetime | None = None

    @property
    def activating(self) -> bool:
        return self.kind in ACTIVATING

    @property
    def engaging(self) -> bool:
        return self.kind in ENGAGING

    @property
    def cancelled(self) -> bool:
        return self.kind == "event" and self.status in ("Cancelled", "Canceled")

    @property
    def when(self) -> datetime:
        return self.start if self.kind == "event" and self.start else self.at


def collect(conn) -> tuple[list[Evidence], dict[int, dict]]:
    """Every piece of evidence the engine reads, per candidate profile (enabled accounts)."""
    from . import interviews
    accounts = {r["id"]: dict(r) for r in conn.execute("SELECT id,label,email FROM accounts WHERE enabled=1")}
    items: list[Evidence] = []
    sources: dict[tuple[int, int], set[str]] = defaultdict(set)
    try:
        for r in conn.execute("SELECT event_id,account_id,source_sender FROM interview_sources WHERE source_sender IS NOT NULL AND source_sender!=''"):
            if (address := email_address(r["source_sender"])):
                sources[r["account_id"], r["event_id"]].add(address)
    except Exception:   # older schemas without sender provenance
        pass
    for aid, account in accounts.items():
        # The calendar's own list: removed, hidden and duplicate copies are already excluded.
        for event in interviews.list_events(conn, account=account["label"]):
            start = _parse(event.get("start_at"))
            if start is None:
                continue
            created = _parse(event.get("created_at")) or start
            items.append(Evidence(
                key=f"event:{aid}:{event['id']}", kind="event", account_id=aid,
                company=(event.get("company") or "").strip(), company_key=company_key(event.get("company")),
                role=(event.get("role") or "").strip(), role_key=role_clean(event.get("role")),
                at=min(created, start), discovered=created, source_id=event["id"],
                title=(event.get("company") or "Interview"), stage=event.get("stage") or "Other", status=event.get("status") or "",
                start=start, end=_parse(event.get("end_at")), meeting_url=safe_url(event.get("meeting_url")),
                location=event.get("location") or "", event_created=created,
                senders=tuple(sorted(sources.get((aid, event["id"]), ())))))
    marks = ",".join("?" for _ in CATEGORIES)
    for row in conn.execute(f"""SELECT m.id,m.account_id,m.subject,COALESCE(m.date_utc,m.fetched_at) AS received,m.fetched_at,
            c.category,c.company,c.role,c.deadline,c.summary,m.thread_id,m.from_addr
        FROM messages m JOIN accounts a ON a.id=m.account_id AND a.enabled=1
        JOIN classifications c ON c.id=(SELECT id FROM classifications WHERE message_pk=m.id ORDER BY created_at DESC,id DESC LIMIT 1)
        WHERE c.category IN ({marks})""", CATEGORIES):
        at = _parse(row["received"])
        # Portal mail is dropped, but an outcome (rejection, offer) is never filtered by wording.
        if at is None or (row["category"] not in ("rejection", "offer") and is_portal_mail(row["subject"], row["summary"])):
            continue
        items.append(Evidence(
            key=f"message:{row['account_id']}:{row['id']}", kind=row["category"], account_id=row["account_id"],
            company=(row["company"] or "").strip(), company_key=company_key(row["company"]),
            role=(row["role"] or "").strip(), role_key=role_clean(row["role"]),
            at=at, discovered=_parse(row["fetched_at"]) or at, source_id=row["id"],
            title=row["subject"] or "(No subject)", summary=row["summary"] or "", deadline=_deadline(row["deadline"]),
            thread=f"{row['account_id']}:{row['thread_id']}" if row["thread_id"] else "",
            senders=tuple(a for a in [email_address(row["from_addr"])] if a)))
    # Stable order: equivalent evidence sets always cluster identically.
    items.sort(key=lambda e: (e.at, e.key))
    return items, accounts


# ------------------------------------------------------------------ identity resolution
def event_alias(account_id: int, evidence_key: str) -> str:
    return "op_" + _hash(account_id, evidence_key)


@dataclass
class Process:
    account_id: int
    company_key: str
    items: list[Evidence] = field(default_factory=list)
    terminal_at: datetime | None = None
    merged_from: list[dict] = field(default_factory=list)
    absorbed: list[str] = field(default_factory=list)   # aliases of processes merged into this one
    frozen: tuple | None = None                          # (id, aliases) fixed once resolution is complete
    anchor: Evidence | None = None                       # the interview that opened this process

    @property
    def events(self) -> list[Evidence]:
        return [e for e in self.items if e.kind == "event"]

    @property
    def id(self) -> str:
        """Named after the interview that opened it, so the id survives new evidence, links and
        reprocessing. (If an even earlier interview is synced later, the old id stays an alias.)"""
        if self.frozen:
            return self.frozen[0]
        anchor = self.anchor or min(self.events, key=lambda e: (e.at, e.key))
        return event_alias(self.account_id, anchor.key)

    @property
    def aliases(self) -> list[str]:
        """Every id this process could have had: one per interview it contains. Decisions saved
        under any of them stay attached when interviews join or the anchor changes."""
        if self.frozen:
            return list(self.frozen[1])
        return sorted({event_alias(self.account_id, e.key) for e in self.events})

    @property
    def first_at(self) -> datetime:
        return min(e.at for e in self.events)


@dataclass
class Exception_:
    key: str
    evidence: Evidence
    reason: str
    candidates: list[str] | None = None
    scope: tuple | None = None     # (account_id, cluster keys) when candidates are filled in later


def company_clusters(keys) -> dict[str, str]:
    """Calendar company names of one candidate that name the same employer, mapped to one key.
    "Plaud" and "Plaud AI" join; "United" does not join "United Airlines" and "United Health"."""
    keys = sorted(set(keys), key=lambda k: (len(k.split()), k))
    parent = {k: k for k in keys}

    def find(k):
        while parent[k] != k:
            parent[k] = parent[parent[k]]
            k = parent[k]
        return k

    def union(a, b):
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[max(ra, rb, key=lambda k: (len(k.split()), k))] = min(ra, rb, key=lambda k: (len(k.split()), k))

    for a in keys:
        for b in keys:
            if a < b and _compact(a) == _compact(b):
                union(a, b)
        longer = sorted((b for b in keys if _prefixed(a, b)), key=lambda k: (len(k.split()), k))
        # Only when the longer names are themselves one name growing ("x", "x y", "x y z").
        if longer and all(_prefixed(x, y) or x == y for x, y in zip(longer, longer[1:])):
            for b in longer:
                union(a, b)
    return {k: find(k) for k in keys}


def _cluster_of(key: str, clusters: dict[str, str]):
    if key in clusters:
        return clusters[key]
    found = {root for k, root in clusters.items() if companies_related(k, key)}
    return next(iter(found)) if len(found) == 1 else ("*ambiguous*" if found else None)


def role_groups(roles) -> dict[str, int]:
    roles = sorted(set(r for r in roles if r))
    parent = list(range(len(roles)))

    def find(i):
        while parent[i] != i:
            i = parent[i]
        return i
    for i, a in enumerate(roles):
        for j in range(i + 1, len(roles)):
            if roles_related(a, roles[j]):
                parent[find(j)] = find(i)
    roots = sorted({find(i) for i in range(len(roles))})
    return {r: roots.index(find(i)) for i, r in enumerate(roles)}


def _walk(aid: int, ckey: str, items: list[Evidence]) -> list[Process]:
    """One role's evidence in time order. Each process starts at an interview; email before the
    first interview joins it when recent (a rejection never does), and an interview well after
    a rejection starts a new process."""
    out: list[Process] = []
    current: Process | None = None
    waiting: list[Evidence] = []
    for item in sorted(items, key=lambda e: (e.at, e.key)):
        if item.kind == "event":
            if current is None or (current.terminal_at and item.when - current.terminal_at > NEW_PROCESS_GAP):
                current = Process(aid, ckey, anchor=item)
                out.append(current)
                current.items += [w for w in waiting if w.kind != "rejection" and item.at - w.at <= PRE_WINDOW]
                waiting = []
            current.items.append(item)
        elif current is None or (current.terminal_at and item.at - current.terminal_at > NEW_PROCESS_GAP):
            waiting.append(item)
        else:
            current.items.append(item)
            if item.kind == "rejection":
                current.terminal_at = item.at
    return out


def _open_at(processes: list[Process], when: datetime, *, lead=timedelta(days=1)) -> list[Process]:
    return [p for p in processes if p.first_at - lead <= when and (not p.terminal_at or p.terminal_at >= when)]


def _company_processes(aid: int, ckey: str, events: list[Evidence], mails: list[Evidence], exceptions: list[Exception_]) -> list[Process]:
    groups = role_groups(e.role_key for e in events)
    count = len(set(groups.values()))
    tracks: dict[int, list[Evidence]] = defaultdict(list)
    loose_events, loose_mails, unmatched = [], [], []
    for e in events:
        if e.role_key:
            tracks[groups[e.role_key]].append(e)
        elif count <= 1:
            tracks[0].append(e)
        else:
            loose_events.append(e)
    for m in mails:
        matched = {g for r, g in groups.items() if roles_related(r, m.role_key)}
        exact = {groups[m.role_key]} if m.role_key in groups else set()
        if count == 0 or (count == 1 and (not m.role_key or matched)):
            tracks[0].append(m)
        elif len(exact or matched) == 1:
            tracks[next(iter(exact or matched))].append(m)
        elif not m.role_key or matched or m.kind == "offer":
            loose_mails.append(m)
        else:
            unmatched.append(m)   # names a role the calendar does not: decided below, never guessed
    processes = [p for g in sorted(tracks) for p in _walk(aid, ckey, tracks[g])]
    for e in sorted(loose_events, key=lambda e: (e.when, e.key)):
        # An interview without a role at a company with several roles: the one process open
        # then; none open means a new process; several means a human decides.
        open_then = _open_at(processes, e.when)
        if len(open_then) == 1:
            open_then[0].items.append(e)
        elif not open_then:
            processes += _walk(aid, ckey, [e])
        else:
            exceptions.append(Exception_(e.key, e, "Several open roles at this company; which one is it?", sorted(p.id for p in open_then)))
    for m in loose_mails:
        open_then = _open_at(processes, m.at, lead=PRE_WINDOW if m.kind != "rejection" else timedelta(days=1))
        if len(open_then) == 1:
            open_then[0].items.append(m)
            if m.kind == "rejection" and not open_then[0].terminal_at:
                open_then[0].terminal_at = m.at
        elif len(open_then) > 1 and m.kind in DECISIVE:
            exceptions.append(Exception_(m.key, m, "Several open roles at this company; which one is it?", sorted(p.id for p in open_then)))
    for m in sorted(unmatched, key=lambda e: (e.at, e.key)):
        target = _by_thread(processes, m) or _by_role_alias(processes, m) or (_only_active(processes, m.at) if m.kind not in DECISIVE - {"interview_invite", "assessment"} else None)
        if target is None:
            continue   # a role this candidate never interviewed for: a separate application
        target.items.append(m)
        if m.kind == "rejection" and (not target.terminal_at or m.at > target.terminal_at):
            target.terminal_at = m.at
    return processes


def _by_thread(processes: list[Process], m: Evidence) -> Process | None:
    """A reply in an email conversation that is already part of exactly one track belongs to it,
    whatever role it names (Halvik: "Re: Interview Rescheduling Request" carried the rejection)."""
    if not m.thread:
        return None
    found = [p for p in processes if any(x.thread == m.thread for x in p.items)]
    return found[0] if len(found) == 1 else None


def _by_sender(processes: list[Process], e: Evidence) -> Process | None:
    """The single track of this candidate that the calendar entry's sender already wrote to: the
    same address first, then the same employer mail domain (shared mail services never count)."""
    if not e.senders:
        return None
    mine = [p for p in processes if p.account_id == e.account_id and p.first_at - PRE_WINDOW <= e.when]
    for same in (lambda a, b: a == b, lambda a, b: bool(_employer_host(a)) and _employer_host(a) == _employer_host(b)):
        found = [p for p in mine if any(same(s, x) for s in e.senders for item in p.items for x in item.senders)]
        if found:
            return found[0] if len(found) == 1 else None
    return None


def _track_roles(p: Process) -> set[str]:
    """The roles a track is known by: its calendar roles plus those its interview emails name."""
    return {e.role_key for e in p.items if e.role_key and e.kind in ("event", "interview_invite", "assessment")}


def _by_role_alias(processes: list[Process], m: Evidence) -> Process | None:
    found = [p for p in processes if any(roles_related(r, m.role_key) for r in _track_roles(p))]
    return found[0] if len(found) == 1 else None


def _only_active(processes: list[Process], at: datetime) -> Process | None:
    """Invitations, assessments and requests during the only active track at this company belong to it."""
    active = [p for p in processes if p.first_at - PRE_WINDOW <= at <= max((e.end or e.start) for e in p.events) + NEW_PROCESS_GAP
              and not (p.terminal_at and p.terminal_at < at)]
    return active[0] if len(active) == 1 else None


def resolve(items: list[Evidence], links: dict[str, dict]) -> tuple[list[Process], list[Exception_]]:
    """Group evidence into hiring processes. A process always starts with a calendar interview;
    email only attaches to one. Candidates (profiles) are never merged; one employer with several
    roles stays several processes; ambiguous evidence is kept aside for a human."""
    exceptions: list[Exception_] = []
    linked: list[tuple[Evidence, str]] = []
    events: dict[int, list[Evidence]] = defaultdict(list)
    mails: dict[int, list[Evidence]] = defaultdict(list)
    for item in items:
        decision = links.get(item.key)
        if decision and decision["decision"] == "dismiss":
            continue
        if decision and decision["decision"] == "link" and decision["opportunity_id"]:
            linked.append((item, decision["opportunity_id"]))
            continue
        (events if item.kind == "event" else mails)[item.account_id].append(item)

    processes: list[Process] = []
    unnamed: list[Evidence] = []
    for aid in sorted(set(events) | set(mails)):
        clusters = company_clusters(e.company_key for e in events[aid] if e.company_key)
        by_cluster: dict[str, tuple[list, list]] = defaultdict(lambda: ([], []))
        for e in events[aid]:
            if e.company_key:
                by_cluster[clusters[e.company_key]][0].append(e)
            else:
                unnamed.append(e)
        for m in mails[aid]:
            target = _cluster_of(m.company_key, clusters) if m.company_key else None
            if target == "*ambiguous*":
                if m.kind in DECISIVE:
                    keys = tuple(k for k in clusters if companies_related(k, m.company_key))
                    exceptions.append(Exception_(m.key, m, "Matches several companies you interviewed with", None, (aid, keys)))
            elif target is not None:
                by_cluster[target][1].append(m)
            # No interview at this company: not a hiring process (yet).
        for ckey in sorted(by_cluster):
            evs, ms = by_cluster[ckey]
            processes += _company_processes(aid, ckey, evs, ms, exceptions)

    for e in sorted(unnamed, key=lambda e: (e.when, e.key)):
        # A calendar entry without a usable company (a meeting title such as "2nd Interview: Danny
        # Vo") joins the one track whose emails came from the same person or employer domain.
        target = _by_sender(processes, e)
        if target is not None:
            target.items.append(e)
        else:
            exceptions.append(Exception_(e.key, e, "Company not identified", None, (e.account_id, None)))
    by_alias = {alias: p for p in processes for alias in p.aliases}
    for item, target in linked:
        process = by_alias.get(target)
        if process is not None and process.account_id == item.account_id:
            process.items.append(item)
        else:
            exceptions.append(Exception_(item.key, item, "The linked opportunity no longer exists", None, (item.account_id, None)))
    for x in exceptions:
        if x.candidates is None:
            aid, keys = x.scope
            pool = [p for p in processes if p.account_id == aid and (keys is None or any(companies_related(p.company_key, k) for k in keys))]
            pool.sort(key=lambda p: max(e.at for e in p.items), reverse=True)
            x.candidates = [p.id for p in pool[:25]]
    for process in processes:
        process.items.sort(key=lambda e: (e.at, e.key))
        process.frozen = (process.id, tuple(process.aliases))
    return processes, exceptions


def apply_merges(processes: list[Process], corrections: dict[str, dict]) -> list[Process]:
    """Fold processes an admin merged into another of the same candidate (followed up to
    MERGE_HOPS; cycles are ignored)."""
    by_alias = {alias: p for p in processes for alias in p.aliases}
    direct: dict[int, Process] = {}
    for p in processes:
        fix = _latest(corrections, p.aliases, "merged_into")
        target = by_alias.get(fix["value"]) if fix else None
        if target is not None and target is not p and target.account_id == p.account_id:
            direct[id(p)] = target
    final: dict[int, Process] = {}
    for p in processes:
        node, hops = p, 0
        while id(node) in direct and hops < MERGE_HOPS:
            node, hops = direct[id(node)], hops + 1
            if node is p:
                break
        if node is not p and id(node) not in direct:
            final[id(p)] = node
    kept = []
    for p in sorted(processes, key=lambda p: p.id):
        target = final.get(id(p))
        if target is None:
            kept.append(p)
            continue
        target.items += p.items
        target.merged_from.append({"id": p.id, "company": _display_company(p), "role": _display_role(p.items)})
        target.absorbed += p.aliases
        if p.terminal_at and (not target.terminal_at or p.terminal_at > target.terminal_at):
            target.terminal_at = p.terminal_at
    for p in kept:
        p.items.sort(key=lambda e: (e.at, e.key))
    return kept


def _latest(corrections: dict[str, dict], aliases, field_name: str) -> dict | None:
    rows = [corrections[a][field_name] for a in aliases if field_name in corrections.get(a, {})]
    return max(rows, key=lambda r: r["at"]) if rows else None


def _display_company(p: Process) -> str:
    events = p.events
    return next((e.company for e in reversed(events) if e.company_key), "") or next((e.company for e in p.items if e.company), "") or "Unknown company"


def _display_role(items: list[Evidence]) -> str:
    return (next((e.role for e in reversed(items) if e.kind == "event" and e.role_key), "")
            or next((e.role for e in reversed(items) if e.role_key and e.kind in DECISIVE), "")
            or next((e.role for e in reversed(items) if e.role_key), ""))


# ------------------------------------------------------------------ lifecycle and actions
def round_stages(events: list[Evidence]) -> dict[str, str]:
    """The stage of each interview. A specific stated type wins (screen, technical, hiring manager,
    final); every other interview after the first round is technical (copies of one meeting at the
    same time are one round)."""
    stages, rounds, last = {}, 0, None
    for e in sorted((e for e in events if e.start and not e.cancelled), key=lambda e: (e.start, e.key)):
        if last is None or e.start - last > timedelta(minutes=10):
            rounds += 1
            last = e.start
        stated = STAGE_OF_EVENT.get(e.stage) if e.stage not in ("", "Other") else None
        # After the first round, a general or behavioural interview is part of the technical loop.
        # The first round is the screen; after it every round is technical (coding, system design,
        # behavioural) unless the calendar says hiring manager or final.
        stages[e.key] = stated if stated not in (None, "interview") else ("technical" if rounds > 1 else "screening")
    return stages


def _event_view(e: Evidence, now: datetime, stages: dict[str, str] | None = None) -> dict:
    end = e.end or (e.start + timedelta(minutes=30) if e.start else None)
    temporal = "cancelled" if e.cancelled else "upcoming" if e.start and e.start > now else "in_progress" if end and end >= now else "elapsed"
    stated = STAGE_OF_EVENT.get(e.stage)
    stage = (stages or {}).get(e.key) or (stated if stated not in (None, "interview") else "screening")
    return {"id": e.source_id, "company": e.company, "role": e.role, "stage": STAGE_LABELS.get(stage, "Interview"),
            "stage_known": e.stage not in ("", "Other") or stage == "technical", "stage_inferred": e.stage in ("", "Other") and stage == "technical", "start_at": _iso(e.start), "end_at": _iso(e.end), "state": temporal,
            "meeting_url": e.meeting_url, "location": e.location}


def build(conn, *, excluded: set[str], now: datetime | None = None) -> dict:
    now = now or _now()
    items, accounts = collect(conn)
    links = {r["evidence_key"]: dict(r) for r in conn.execute("SELECT * FROM pipeline_engine_links")}
    processes, exceptions = resolve(items, links)
    states = {r["action_id"]: dict(r) for r in conn.execute("SELECT * FROM pipeline_engine_actions")}
    corrections: dict[str, dict] = defaultdict(dict)
    for r in conn.execute("SELECT * FROM pipeline_engine_corrections"):
        corrections[r["opportunity_id"]][r["field"]] = dict(r)
    everything = processes
    processes = apply_merges(processes, corrections)
    kept = {id(p) for p in processes}
    from .followups import _threshold
    thresholds = {aid: _threshold(conn, aid) for aid in accounts}
    opportunities = []
    for p in processes:
        fixes = {f: row for f in ("stage", "outcome", "company") if (row := _latest(corrections, p.aliases, f))}
        opportunities.append(_opportunity(p, accounts[p.account_id], excluded, states, fixes, thresholds.get(p.account_id, 3), now))
    opportunities.sort(key=_priority)
    # Every id a decision may name, mapped to the canonical id it is stored under.
    ids = {}
    for p in everything:
        for alias in p.aliases:
            ids.setdefault(alias, p.id)
    actions = {a["id"]: o["id"] for o in opportunities for a in o["all_actions"]}
    index = {"ids": ids, "live": {o["id"] for o in opportunities}, "merged": {p.id for p in everything if id(p) not in kept},
             "accounts": {p.id: p.account_id for p in everything}, "actions": actions, "evidence": {e.key for e in items},
             "aliases": {p.id: sorted(set(p.aliases) | set(p.absorbed)) for p in everything}}
    return {"opportunities": opportunities, "exceptions": [_exception_view(x, accounts) for x in exceptions],
            "accounts": list(accounts.values()), "index": index}


def _business_days_after(start: datetime, days: int) -> datetime:
    """Business days on the Chicago calendar (an interview at 7 PM Friday Chicago is a Friday)."""
    value = start.astimezone(ZoneInfo(CHICAGO))
    while days > 0:
        value += timedelta(days=1)
        if value.weekday() < 5:
            days -= 1
    return value.astimezone(timezone.utc)


def _opportunity(p: Process, account: dict, excluded: set[str], states: dict, fixes: dict, follow_days: int, now: datetime) -> dict:
    items = p.items
    events = [e for e in items if e.kind == "event"]
    live_events = [e for e in events if not e.cancelled]
    upcoming = sorted([e for e in live_events if e.start and (e.start > now or (e.end or e.start) >= now)], key=lambda e: e.start)
    rejections = [e for e in items if e.kind == "rejection"]
    rejection = rejections[-1] if rejections else None
    # A rejection followed by new engagement in the same process is contradictory: do not guess.
    conflict = bool(rejection and any(e.engaging and e.when > rejection.at for e in items))
    if conflict:
        rejection = None
    offers = [e for e in items if e.kind == "offer"]
    last_at = max(e.at for e in items)

    # Stage: the latest dated stage fact (not the "highest" stage); an offer is the offer stage.
    stages = round_stages(live_events)
    facts = [(e.start, stages.get(e.key, "screening"), e.key) for e in live_events if e.start] + \
            [(e.at, "assessment", e.key) for e in items if e.kind == "assessment"] + \
            [(e.at, "screening", e.key) for e in items if e.kind == "interview_invite" and not live_events]
    stage = "offer" if offers else (max(facts)[1] if facts else "screening")
    stage_source = "evidence"
    fix = fixes.get("stage")
    if fix and fix["value"] in STAGE_LABELS:
        fixed_at = _parse(fix["at"])
        newer = [f for f in facts if fixed_at and f[0] and f[0] > fixed_at]
        if not newer and not (offers and fixed_at and max(o.at for o in offers) > fixed_at):
            stage, stage_source = fix["value"], "manual"

    outcome, outcome_source = ("rejected", "evidence") if rejection else (None, None)
    # No reply after the last interview: the track ended without an email (14 days; 30 after a final round).
    silence = None if offers else _silence(items, live_events, upcoming)   # an offer is decided by the candidate
    silence_ends = silence[0] if silence else None
    if outcome is None and silence_ends and now >= silence_ends:
        outcome, outcome_source = "no_response", "evidence"
    fix = fixes.get("outcome")
    reopened = False
    if fix:
        fixed_at = _parse(fix["at"])
        if fix["value"] == "open":
            if outcome in ("rejected", "no_response") and fixed_at and (rejection.at if rejection else silence_ends) <= fixed_at:
                outcome, outcome_source = None, "manual"
        elif fix["value"] in TERMINAL:
            # Genuinely new engagement after a manual close reopens the process.
            reopened = any(e.engaging and fixed_at and e.at > fixed_at for e in items)
            if not reopened:
                outcome, outcome_source = fix["value"], "manual"

    renamed = (fixes.get("company") or {}).get("value", "").strip()
    company = renamed or _display_company(p)
    keys = {e.company_key for e in items if e.company_key} | {p.company_key} | ({company_key(renamed)} - {""} if renamed else set())
    tracked = not feedback_matches(keys, excluded)
    closed = outcome in TERMINAL
    dormant = not closed and not upcoming and now - last_at > DORMANT_AFTER and not (silence_ends and silence_ends > now)
    condition = "closed" if closed else "inactive" if dormant else "active"

    actions = [] if closed else _actions(p, items, live_events, upcoming, offers, follow_days, now)
    for action in actions:
        state = states.get(action["id"])
        action["state"] = "open"
        if state:
            if state["state"] in ("done", "dismissed"):
                action["state"] = state["state"]
            elif state["state"] == "snoozed" and (_parse(state["until"]) or now) > now:
                action["state"], action["snoozed_until"] = "snoozed", state["until"]
    open_actions = [a for a in actions if a["state"] == "open"]
    visible_actions = open_actions if tracked and not dormant else []

    timeline = [_timeline_entry(e, now) for e in reversed(items)]
    return {
        "id": p.id, "account_id": p.account_id, "candidate": account["label"], "candidate_email": account["email"],
        "company": company, "company_source": "manual" if renamed else "evidence", "company_key": p.company_key,
        "role": _display_role(items),
        "stage": stage, "stage_label": STAGE_LABELS[stage], "stage_source": stage_source,
        "outcome": outcome, "outcome_label": OUTCOMES.get(outcome), "outcome_source": outcome_source, "reopened": reopened,
        "condition": condition, "tracked": tracked,
        "started_at": _iso(items[0].at), "last_activity_at": _iso(last_at),
        "next_interview": _event_view(upcoming[0], now, stages) if upcoming else None,
        "interviews": [_event_view(e, now, stages) for e in sorted(events, key=lambda e: e.start or e.at, reverse=True)],
        "actions": visible_actions, "all_actions": actions,
        "suppressed_actions": len(open_actions) - len(visible_actions),
        "next_action": visible_actions[0] if visible_actions else None,
        "timeline": timeline, "evidence_count": len(items), "merged_from": p.merged_from,
        # While waiting for a reply: when silence will end the track, and why that long.
        "awaiting_reply_until": _iso(silence_ends) if silence_ends and outcome is None and not closed else None,
        "awaiting_after_final": bool(silence and silence[1]),
        "conflict": "A rejection was followed by new activity; confirm the outcome." if conflict else None,
        "views": _views(condition, stage, outcome, visible_actions, upcoming),
    }


def _silence(items, live_events, upcoming) -> tuple[datetime, bool] | None:
    """When silence ends this track: the last interview's end plus 14 days (30 after a final
    round), counted from the latest later evidence (a recruiter's reply restarts the wait)."""
    if upcoming:
        return None
    elapsed = [e for e in live_events if e.start]
    if not elapsed:
        return None
    last = max(elapsed, key=lambda e: e.end or e.start)
    ended = last.end or last.start
    final = STAGE_OF_EVENT.get(last.stage) == "final"
    later = [x.at for x in items if x.at > ended and x.kind != "event"]
    since = max([ended, *later])
    return since + (SILENCE_AFTER_FINAL if final else SILENCE_AFTER), final


def _actions(p, items, live_events, upcoming, offers, follow_days, now) -> list[dict]:
    """Outstanding obligations, each with its trigger, deadline and resolution rule."""
    out = []
    later = lambda e, kinds: any(x.at > e.at and x.kind in kinds for x in items)

    def add(kind, trigger: Evidence, *, due=None, owner="admin", suggested=False, reason=""):
        out.append({"id": "ac_" + _hash(p.account_id, kind, trigger.key), "type": kind, "title": ACTION_TITLES[kind],
                    "owner": owner, "suggested": suggested, "reason": reason, "trigger": trigger.key,
                    "trigger_source_id": trigger.source_id, "trigger_kind": trigger.kind,
                    "due_at": _iso(due), "due_basis": "employer" if due and not suggested else "suggested" if due else None,
                    # Only an employer deadline can be missed; a suggested date is never "overdue".
                    "timing": None if not due or suggested else "overdue" if due < now else "due_soon" if due - now < DUE_SOON else "later"})

    def fresh(e: Evidence) -> bool:
        return (e.deadline is not None and now - e.deadline < timedelta(days=7)) or (e.deadline is None and now - e.at < STALE_OBLIGATION)

    # Only a request to pick a time asks for scheduling; confirmations and reminders mean it is booked.
    invites = [e for e in items if e.kind == "interview_invite" and not is_booked_notice(e)]
    if invites:
        invite = invites[-1]
        scheduled = any((e.event_created and e.event_created >= invite.at - timedelta(hours=1)) or (e.start and e.start >= invite.at) for e in live_events)
        if not scheduled and not later(invite, {"offer", "rejection"}) and fresh(invite):
            add("schedule", invite, due=invite.deadline, reason=invite.summary or "Interview invitation without a scheduled time")
    assessments = [e for e in items if e.kind == "assessment"]
    if assessments:
        task = assessments[-1]
        if not later(task, {"event", "offer", "rejection"}) and fresh(task):
            add("assessment", task, due=task.deadline, reason=task.summary or "Assessment invitation")
    requests = [e for e in items if e.kind == "info_request"]
    if requests:
        ask = requests[-1]
        if not later(ask, {"event", "interview_invite", "assessment", "offer", "rejection"}) and fresh(ask):
            add("reply", ask, due=ask.deadline, reason=ask.summary or "Recruiter asked for information")
    if offers and not any(e.kind == "rejection" and e.at > offers[-1].at for e in items):
        add("review_offer", offers[-1], due=offers[-1].deadline, reason=offers[-1].summary or "Offer received")
    if upcoming and upcoming[0].meeting_url and upcoming[0].start - now <= JOIN_WINDOW:
        add("join", upcoming[0], due=upcoming[0].start, reason="Interview starts soon")
    cancelled = [e for e in items if e.cancelled]
    if cancelled and not upcoming:
        last = cancelled[-1]
        replaced = any(e.at > last.at for e in live_events) or later(last, {"rejection", "offer"})
        if not replaced and now - last.at < STALE_OBLIGATION:
            add("reschedule", last, reason="The interview was cancelled and no new time is booked")
    elapsed = [e for e in live_events if (e.end or e.start) and (e.end or e.start) < now]
    if elapsed and not upcoming:
        last = max(elapsed, key=lambda e: e.end or e.start)
        ended = last.end or last.start
        quiet = not any(x.at > ended for x in items)
        due = _business_days_after(ended, follow_days)
        if quiet and now >= due and now - ended < STALE_OBLIGATION:
            add("follow_up", last, due=due, suggested=True, reason=f"No reply {follow_days} business days after the interview")
    return sorted(out, key=lambda a: (_timing_rank(a), a["due_at"] or "9999", a["id"]))


def _timing_rank(action) -> int:
    return {"overdue": 0, "due_soon": 1}.get(action["timing"], 3 if action["type"] == "follow_up" else 2)


def _priority(o) -> tuple:
    """Missed deadlines, then near deadlines, then other actions; then the nearest interview;
    then the most recent activity. The id breaks remaining ties."""
    action = o["next_action"]
    nxt = o["next_interview"]
    recent = _parse(o["last_activity_at"])
    return (_timing_rank(action) if action else 9, (action or {}).get("due_at") or "9999",
            nxt["start_at"] if nxt else "9999", -(recent.timestamp() if recent else 0), o["id"])


def _views(condition, stage, outcome, actions, upcoming) -> list[str]:
    views = ["all"]
    if actions and condition != "closed":
        views.append("needs_action")
    if upcoming:
        views.append("upcoming")
    if condition == "active" and stage in {"technical", "final"}:
        views.append("in_progress")
    if stage == "offer" and outcome not in ("rejected", "no_response", "withdrawn", "closed"):
        views.append("offers")
    if condition == "closed":
        views.append("closed")
    return views


def _timeline_entry(e: Evidence, now) -> dict:
    labels = {"event": "Interview scheduled", "interview_invite": "Interview invitation", "assessment": "Assessment request",
              "offer": "Offer", "rejection": "Rejection", "info_request": "Recruiter request", "recruiter_outreach": "Recruiter message"}
    label = labels[e.kind]
    if e.kind == "event":
        label = "Interview cancelled" if e.cancelled else "Interview" if e.start and e.start < now else "Interview scheduled"
    return {"key": e.key, "kind": e.kind, "label": label, "at": _iso(e.start if e.kind == "event" else e.at),
            "discovered_at": _iso(e.discovered), "title": e.title, "summary": e.summary, "source_id": e.source_id,
            "source": "calendar" if e.kind == "event" else "email"}


def _exception_view(x: Exception_, accounts) -> dict:
    e = x.evidence
    return {"key": x.key, "reason": x.reason, "candidates": x.candidates, "kind": e.kind, "source_id": e.source_id,
            "candidate": accounts[e.account_id]["label"], "company": e.company or "Unknown company", "role": e.role,
            "title": e.title, "at": _iso(e.at)}


# ------------------------------------------------------------------ board (filters, views, counts)
def board(conn, *, excluded: set[str], company_mode: str = "tracked", account_id: int | None = None, q: str = "", now: datetime | None = None) -> dict:
    if company_mode not in ("tracked", "excluded", "all"):
        raise ValueError("Choose tracked, excluded or all companies.")
    result = build(conn, excluded=excluded, now=now)
    needle = q.strip().casefold()
    def matches(o) -> bool:
        return (account_id is None or o["account_id"] == account_id) and (
            not needle or needle in " ".join((o["company"], o["role"], o["candidate"], o["candidate_email"])).casefold())
    scoped = [o for o in result["opportunities"] if matches(o)]
    modes = {"tracked": [o for o in scoped if o["tracked"]], "excluded": [o for o in scoped if not o["tracked"]], "all": scoped}
    chosen = modes[company_mode]
    counts = {view: sum(1 for o in chosen if view in o["views"]) for view in VIEWS}
    return {"as_of": _iso(now or _now()), "company_mode": company_mode,
            "opportunities": chosen, "counts": counts,
            "company_counts": {mode: len(values) for mode, values in modes.items()},
            "interview_count": sum(1 for o in chosen if o["next_interview"]),
            "exceptions": [x for x in result["exceptions"] if account_id is None or accounts_match(x, result, account_id)],
            "accounts": result["accounts"], "excluded_companies": len(excluded)}


def accounts_match(exception, result, account_id) -> bool:
    label = next((a["label"] for a in result["accounts"] if a["id"] == account_id), None)
    return exception["candidate"] == label


# ------------------------------------------------------------------ authorized decisions
def _index(conn) -> dict:
    return build(conn, excluded=set())["index"]


def _canonical(index: dict, opportunity_id: str, *, merged_ok: bool = False) -> str:
    """Decisions are only stored for opportunities that exist (under their canonical id)."""
    canonical = index["ids"].get(opportunity_id or "")
    if canonical is None or not (canonical in index["live"] or (merged_ok and canonical in index["merged"])):
        raise LookupError("This opportunity no longer exists. Reload the pipeline.")
    return canonical


def _record(conn, opportunity_id, kind, data):
    conn.execute("INSERT INTO pipeline_engine_history(opportunity_id,at,kind,data) VALUES(?,?,?,?)",
                 (opportunity_id, _iso(_now()), kind, json.dumps(data)))


def set_action(conn, opportunity_id: str, action_id: str, state: str, until: str | None = None):
    """Done, dismissed or snoozed are admin decisions; opening a link never completes an action."""
    if state not in ("open", "done", "dismissed", "snoozed"):
        raise ValueError("Choose open, done, dismissed or snoozed.")
    if state == "snoozed" and not _parse(until):
        raise ValueError("Choose when to bring the action back.")
    index = _index(conn)
    canonical = _canonical(index, opportunity_id)
    if index["actions"].get(action_id) != canonical:
        raise LookupError("This action no longer applies. Reload the pipeline.")
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        if state == "open":
            conn.execute("DELETE FROM pipeline_engine_actions WHERE action_id=?", (action_id,))
        else:
            conn.execute("""INSERT INTO pipeline_engine_actions VALUES(?,?,?,?,?) ON CONFLICT(action_id)
                DO UPDATE SET state=excluded.state,until=excluded.until,at=excluded.at""",
                         (action_id, canonical, state, until if state == "snoozed" else None, _iso(_now())))
        _record(conn, canonical, "action", {"action_id": action_id, "state": state, "until": until})


def correct(conn, opportunity_id: str, field_name: str, value: str, expected: str | None):
    """Field-level correction with optimistic concurrency: ``expected`` is the value the admin saw.
    ``company`` renames (blank restores the calendar's name); ``merged_into`` folds this
    opportunity into another of the same candidate (blank undoes the merge)."""
    value = (value or "").strip()
    allowed = {"stage": set(STAGE_LABELS) | {""}, "outcome": TERMINAL | {"open", ""}}
    index = _index(conn)
    canonical = _canonical(index, opportunity_id, merged_ok=field_name == "merged_into")
    if field_name == "company":
        if len(value) > 120:
            raise ValueError("Use a company name of up to 120 characters.")
    elif field_name == "merged_into":
        if value:
            target = index["ids"].get(value)
            if target is None or target not in index["live"] or target == canonical or index["accounts"][target] != index["accounts"][canonical]:
                raise ValueError("Merge only into another opportunity of the same candidate.")
            value = target
    elif field_name not in allowed or value not in allowed[field_name]:
        raise ValueError("Unsupported correction.")
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        aliases = index["aliases"].get(canonical, [canonical])
        marks = ",".join("?" for _ in aliases)
        row = conn.execute(f"SELECT value FROM pipeline_engine_corrections WHERE field=? AND opportunity_id IN ({marks}) ORDER BY at DESC LIMIT 1",
                           (field_name, *aliases)).fetchone()
        current = row[0] if row else ""
        if expected is not None and expected != current:
            raise FileExistsError("Someone changed this opportunity. Reload before correcting it.")
        conn.execute(f"DELETE FROM pipeline_engine_corrections WHERE field=? AND opportunity_id IN ({marks})", (field_name, *aliases))
        if value:
            conn.execute("INSERT INTO pipeline_engine_corrections VALUES(?,?,?,?)", (canonical, field_name, value, _iso(_now())))
        _record(conn, canonical, "correction", {"field": field_name, "value": value, "previous": current})
        if field_name == "merged_into" and value:
            _record(conn, value, "merge", {"from": canonical})


def link_evidence(conn, evidence_key: str, decision: str, opportunity_id: str | None):
    if decision not in ("link", "dismiss"):
        raise ValueError("Choose link or dismiss.")
    if decision == "link" and not opportunity_id:
        raise ValueError("Choose the opportunity to link to.")
    index = _index(conn)
    if evidence_key not in index["evidence"]:
        raise LookupError("This evidence no longer exists. Reload the pipeline.")
    target = _canonical(index, opportunity_id) if decision == "link" else None
    if target is not None and index["accounts"][target] != int(evidence_key.split(":")[1]):
        raise ValueError("Link evidence only to the same candidate's opportunity.")
    with conn:
        conn.execute("BEGIN IMMEDIATE")
        conn.execute("""INSERT INTO pipeline_engine_links VALUES(?,?,?,?) ON CONFLICT(evidence_key)
            DO UPDATE SET decision=excluded.decision,opportunity_id=excluded.opportunity_id,at=excluded.at""",
                     (evidence_key, decision, target, _iso(_now())))
        _record(conn, target, "evidence", {"evidence_key": evidence_key, "decision": decision})


def add_note(conn, opportunity_id: str, text: str):
    text = (text or "").strip()
    if not text or len(text) > 4000:
        raise ValueError("Write a note of 1–4,000 characters.")
    canonical = _canonical(_index(conn), opportunity_id)
    with conn:
        conn.execute("INSERT INTO pipeline_engine_notes(opportunity_id,text,at) VALUES(?,?,?)", (canonical, text, _iso(_now())))


def extras(conn, opportunity_id: str) -> dict:
    """Notes and decision history saved under any id this opportunity has had (merged-in ones too)."""
    index = _index(conn)
    canonical = index["ids"].get(opportunity_id, opportunity_id)
    aliases = index["aliases"].get(canonical, [canonical])
    marks = ",".join("?" for _ in aliases)
    notes = [dict(r) for r in conn.execute(f"SELECT id,text,at FROM pipeline_engine_notes WHERE opportunity_id IN ({marks}) ORDER BY id DESC", aliases)]
    history = [{**dict(r), "data": json.loads(r["data"])} for r in conn.execute(
        f"SELECT at,kind,data FROM pipeline_engine_history WHERE opportunity_id IN ({marks}) ORDER BY id DESC LIMIT 50", aliases)]
    return {"notes": notes, "history": history}
