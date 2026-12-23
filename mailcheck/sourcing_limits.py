"""When one profile already has enough going on with a company, stop new links for it.

Two rules, per email account and across all of its bidders:
- Interviewing: from the moment an interview is on the calendar until 30 days after the
  latest one. The outcome does not matter; a cancelled or removed interview never counts.
- Completed: more than two completed links, counted over the last 30 days or, when an admin
  chooses "permanent", over everything this profile ever completed there.

Only new links are refused. Nothing already on a sheet is touched.
"""
from datetime import datetime, timedelta, timezone
from zoneinfo import ZoneInfo

from .native_sourcing import LINK_RETENTION_SECONDS, QUEUE_ZONE
from .pipeline_engine import _compact, _parse, _prefixed, company_key, event_alias

#: Links are kept for this long, so completed links can be counted for exactly as long.
WINDOW = timedelta(seconds=LINK_RETENTION_SECONDS)
MAX_COMPLETED = 2
#: How long completed links count: "30_days" or "permanent".
COMPLETED_PERIODS = ("30_days", "permanent")


def completed_period(conn):
    row = conn.execute("SELECT value FROM sourcing_settings WHERE key='completed_period'").fetchone()
    return row[0] if row and row[0] in COMPLETED_PERIODS else COMPLETED_PERIODS[0]


def set_completed_period(conn, period):
    if period not in COMPLETED_PERIODS:
        raise ValueError("Choose 30 days or permanent.")
    conn.execute("INSERT INTO sourcing_settings VALUES('completed_period',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                 (period,))


class Companies:
    """Values by company, found under any name the pipeline treats as the same employer:
    "Plaud" is "Plaud AI", but "United" is neither "United Airlines" nor "United Health"
    once both are known."""

    def __init__(self):
        self._values, self._compact, self._first = {}, {}, {}

    def add(self, key, value):
        if key not in self._values:
            self._values[key] = []
            self._compact.setdefault(_compact(key), set()).add(key)
            self._first.setdefault(key.split()[0], set()).add(key)
        self._values[key].append(value)

    def _joins(self, short, extra):
        """The longer names of ``short`` must be one name growing, or it is ambiguous."""
        longer = sorted({k for k in (*self._first.get(short.split()[0], ()), extra) if _prefixed(short, k)},
                        key=lambda k: (len(k.split()), k))
        return all(_prefixed(a, b) for a, b in zip(longer, longer[1:]))

    def find(self, key):
        if not key:
            return []
        names = set(self._compact.get(_compact(key), ()))
        for other in self._first.get(key.split()[0], ()):
            if _prefixed(other, key) and self._joins(other, key) or _prefixed(key, other) and self._joins(key, other):
                names.add(other)
        return [value for name in names for value in self._values[name]]


def interviews(conn, account_id, now):
    """Latest interview start per company, from the same list the Interviews page shows."""
    from .interviews import list_events
    found = Companies()
    account = conn.execute("SELECT label FROM accounts WHERE id=?", (account_id,)).fetchone()
    if not account:
        return found
    fixes = {row[0]: row[1] for row in conn.execute(
        "SELECT opportunity_id,value FROM pipeline_engine_corrections WHERE field='company'")}
    events, renamed = [], {}
    for event in list_events(conn, account=account["label"]):
        start = _parse(event["start_at"])
        if event["extraction_rank"] < 2 or start is None or event["status"] in ("Cancelled", "Canceled"):
            continue
        key = company_key(event["company"])
        events.append((key, start))
        # A company corrected on the pipeline is saved under one of its interviews.
        fixed = fixes.get(event_alias(account_id, f"event:{account_id}:{event['id']}"))
        if fixed and company_key(fixed):
            if key:
                renamed[key] = company_key(fixed)
            else:
                events[-1] = (company_key(fixed), start)
    for key, start in events:
        if start + WINDOW > now:
            for name in {key, renamed.get(key, key)} - {""}:
                found.add(name, start)
    return found


class Limits:
    def __init__(self, conn, account_id, now):
        self._conn, self._account, self._now = conn, account_id, now
        self._interviews = None
        self._completed = Companies()
        self._permanent = completed_period(conn) == "permanent"
        if self._permanent:
            self._load_older()

    def _load_older(self):
        """Completed links from before the window: still waiting for cleanup, or already cleaned up."""
        cutoff = (self._now - WINDOW).timestamp()
        for company, count in self._conn.execute("""SELECT company,COUNT(*) FROM (
                SELECT company FROM sourcing_retained_companies WHERE account_id=:account
                UNION ALL
                SELECT v.value FROM native_rows r JOIN native_tabs t ON t.id=r.tab_id
                JOIN native_columns c ON c.tab_id=t.id AND c.kind='company' JOIN native_cells v ON v.row_id=r.id AND v.column_id=c.id
                JOIN native_columns k ON k.tab_id=t.id AND k.kind='check' JOIN native_cells done ON done.row_id=r.id AND done.column_id=k.id
                JOIN native_columns l ON l.tab_id=t.id AND l.kind='link' JOIN native_cells link ON link.row_id=r.id AND link.column_id=l.id
                WHERE t.account_id=:account AND done.value='true' AND trim(link.value)!=''
                  AND COALESCE(r.link_updated_at,r.created_at)<:cutoff
            ) GROUP BY company""", {"account": self._account, "cutoff": cutoff}):
            for _ in range(count):
                self.completed(company, 0)

    def completed(self, company, added):
        key = company_key(company)
        if key:
            self._completed.add(key, added)

    def check(self, company):
        """Why a new link for this company is refused, or None."""
        key = company_key(company)
        if not key:
            return None
        if self._interviews is None:
            self._interviews = interviews(self._conn, self._account, self._now)
        starts = self._interviews.find(key)
        if starts:
            return {"reason": "interviewing", "until": _day(max(starts) + WINDOW)}
        added = sorted(self._completed.find(key), reverse=True)
        if len(added) > MAX_COMPLETED:
            if self._permanent:
                return {"reason": "completed", "completed": len(added), "until": None}
            # The limit lifts when the third newest completed link ages out.
            until = datetime.fromtimestamp(added[MAX_COMPLETED], timezone.utc) + WINDOW
            return {"reason": "completed", "completed": len(added), "until": _day(until)}
        return None


def _day(moment):
    return moment.astimezone(ZoneInfo(QUEUE_ZONE)).date().isoformat()
