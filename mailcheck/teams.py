"""Team Channel: schema for control-plane team membership, plus cross-workspace,
read-only activity aggregation for team managers.

Each admin is the sole user of a fully isolated workspace (see docs/MULTI_ADMIN.md);
there is no shared database to attribute activity within. A "team" therefore groups
existing admin users (``users.id`` in control_store.py) across workspaces, and a
teammate's daily/weekly activity is read directly from their own workspace database
through a short-lived, read-only connection — mirroring mailcheck/web/system_monitoring.py's
``database_snapshot`` so a manager's view can never write to, or depend on the
availability of, another admin's workspace.
"""
from __future__ import annotations

import sqlite3
import time
from collections import defaultdict
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from . import application_confirmation, confirmation_counts, dashboard_metrics, profile_outcomes
from .payments import ZONE
from .sourcing_postings import specification
from .sourcing_verification import company_key

SCHEMA = '''
CREATE TABLE IF NOT EXISTS teams(
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_by INTEGER NOT NULL REFERENCES users(id),
  created_at REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS team_memberships(
  id INTEGER PRIMARY KEY,
  team_id TEXT NOT NULL REFERENCES teams(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'member',
  status TEXT NOT NULL,
  invited_by INTEGER NOT NULL REFERENCES users(id),
  invited_at REAL NOT NULL,
  responded_at REAL,
  active_since REAL,
  removed_at REAL,
  UNIQUE(team_id,user_id),
  CHECK(role IN ('manager','member')),
  CHECK(status IN ('invited','active','declined','removed','cancelled'))
);
CREATE INDEX IF NOT EXISTS team_memberships_user ON team_memberships(user_id,status);
CREATE INDEX IF NOT EXISTS team_memberships_team ON team_memberships(team_id,status);
CREATE TABLE IF NOT EXISTS team_avatars(
  team_id TEXT PRIMARY KEY REFERENCES teams(id),
  revision TEXT NOT NULL,
  png BLOB NOT NULL
);
'''


# ---------------------------------------------------------------- aggregation

def workspace_db_path(store, pool, original_db, wid):
    """The same path resolution system_monitoring.py uses: a workspace's own
    ``data/mailcheck.db``, or the legacy single-workspace database for the
    original owner whose ``workspaces.root`` column is NULL."""
    workspace = store.workspace(wid)
    if workspace.get('root'):
        return Path(workspace['root'])/'data'/'mailcheck.db'
    paths = getattr(pool, 'legacy_paths', None)
    return Path(paths[1]) if paths else original_db


def _read_only(path, deadline_seconds=0.2):
    conn = sqlite3.connect(path.resolve().as_uri()+'?mode=ro', uri=True, timeout=0.1)
    conn.row_factory = sqlite3.Row
    deadline = time.monotonic()+deadline_seconds
    conn.set_progress_handler(lambda: int(time.monotonic()>deadline), 1000)
    return conn


def _week_bounds(week_start: date):
    return week_start, week_start+timedelta(days=6)


def member_week_activity(path, week_start: date, *, history_weeks: int = 0, include_applications=True, as_of=None):
    """A teammate's daily application counts across all accounts, each application's
    status (applied, interview or rejected — never company, role, recruiter,
    links or mail content), and this week's interview events — date, time and
    duration only — for the given calendar week, regardless of when they
    joined the team: a manager picks the week, and sees everything booked in
    it. Returns None, rather than raising, when the database cannot be read
    (a suspended or not-yet-provisioned workspace)."""
    if not path.is_file():
        return None
    week_end = week_start+timedelta(days=6)
    range_start = week_start-timedelta(weeks=history_weeks)
    as_of = as_of or datetime.now(timezone.utc)
    checked_through = min(week_end, as_of.astimezone(ZONE).date())
    daily = {range_start+timedelta(days=i): 0 for i in range((history_weeks+1)*7)}
    applications = []
    try:
        with closing(_read_only(path, deadline_seconds=2.0)) as conn:
            conn.execute('BEGIN')
            labels = {row['id']: row['label'] for row in conn.execute('SELECT id,label FROM accounts')}
            for _, stamp, status in account_application_events(conn, labels, range_start, checked_through, include_applications, through=as_of):
                day = stamp.astimezone(ZONE).date()
                daily[day] += 1
                if include_applications and day >= week_start:
                    applications.append({'date': day.isoformat(), 'status': status})
            bookings = dashboard_metrics.calendar_interviews(conn, labels, labels, lambda _account, _day: True)
            ids = sorted({event_id for _, stamp, event_id in bookings
                          if week_start <= dashboard_metrics.local_day(stamp) <= week_end})
            ends = {}
            if ids:
                placeholders = ','.join('?'*len(ids))
                ends = {r['id']: r['end_at'] for r in conn.execute(
                    f'SELECT id,end_at FROM interview_events WHERE id IN ({placeholders})', ids)}
    except (sqlite3.Error, OSError, ValueError):
        return None

    interviews, seen, earlier_interviews = [], set(), {}
    for _, stamp, event_id in bookings:
        day = dashboard_metrics.local_day(stamp)
        if event_id in seen or day not in daily:
            continue
        seen.add(event_id)
        if day < week_start:
            monday = dashboard_metrics.monday(day)
            earlier_interviews[monday] = earlier_interviews.get(monday, 0) + 1
            continue
        end_stamp = dashboard_metrics._parse(ends.get(event_id))
        interviews.append({
            'date': day.isoformat(),
            'time': stamp.astimezone(ZONE).strftime('%H:%M'),
            'duration_minutes': round((end_stamp-stamp).total_seconds()/60) if end_stamp else None,
        })
    interviews.sort(key=lambda event: (event['date'], event['time']))
    current = {day.isoformat(): count for day, count in daily.items() if day >= week_start}
    result = {
        'daily': current,
        'applications_total': sum(current.values()),
        'applications': applications,
        'interviews': interviews,
        'interviews_total': len(interviews),
    }
    if history_weeks:
        result['history'] = [{
            'week_start': start.isoformat(),
            'daily': [daily[start+timedelta(days=i)] for i in range(7)],
            'interviews_total': earlier_interviews.get(start, 0),
        } for start in (week_start-timedelta(weeks=i) for i in range(1, history_weeks+1))]
    return result


def account_application_events(conn, accounts, start, end, include_status=False, *, through=None):
    if start > end:
        return []

    through = through or datetime.now(timezone.utc)
    # Resolve proof across all observed dates before selecting a reporting window.
    screens, linked, by_reference = {}, defaultdict(set), defaultdict(set)
    assignments = defaultdict(list)
    for assignment in conn.execute('SELECT account_id,start_date,end_date FROM bidder_assignments'):
        assignments[assignment['account_id']].append((assignment['start_date'], assignment['end_date']))
    for row in application_confirmation.approved_checked_applications(conn):
        app_id, account = row['id'], row['account_id']
        stamp = datetime.fromtimestamp(row['decided_at'], timezone.utc)
        day = stamp.astimezone(ZONE).date()
        if account not in accounts or stamp > through:
            continue
        if not any(first <= day.isoformat() <= (last or '9999-12-31') for first, last in assignments[account]):
            continue
        screens.setdefault(app_id, (account, stamp))
        if row['message_id']:
            key = (account, row['message_id'])
            linked[key].add(app_id)
        spec = specification(row['original_url']) if row['original_url'] else None
        reference = row['posting_reference'] or (spec[2].casefold() if spec else None)
        company = company_key(row['company'])
        if reference and company:
            by_reference[account, company, reference].add(app_id)

    statuses = {}
    if include_status:
        groups = profile_outcomes.match(conn, as_of=through, include_message_ids=True, across_days=True)['groups']
        for group in groups:
            outcomes = group['outcomes']
            rank = 2 if outcomes['rejection'] else 1 if outcomes['interview'] else 0
            for message_id in group['message_ids']:
                statuses[group['account_id'], message_id] = rank
    else:
        rows = conn.execute("""SELECT account_id,message_id,received_at,company,role,job_refs FROM application_receipts
            WHERE category='application_ack' AND julianday(received_at)<=julianday(?)
            ORDER BY julianday(received_at),account_id,message_id""", (through.isoformat(),))
        groups = confirmation_counts.applications((row for row in rows if row['account_id'] in accounts), ZONE,
                                                 include_message_ids=bool(screens), across_days=True)

    # Record the earliest known proof even when the second channel arrives in another week.
    screen_status = defaultdict(int)
    if screens:
        for row in conn.execute("""SELECT b.application_id,b.account_id,b.message_id
            FROM browser_application_receipts b JOIN accounts a ON a.id=b.account_id AND a.created_at=b.generation"""):
            app_id = row['application_id']
            if app_id in screens:
                key = (row['account_id'], row['message_id'])
                linked[key].add(app_id)

    entries = []
    for group in groups:
        account = group['account_id']
        if account not in accounts:
            continue
        day = date.fromisoformat(group['day'])
        messages = [(account, message_id) for message_id in group.get('message_ids', ())]
        rank = max((statuses.get(key, 0) for key in messages), default=0)
        matches = set().union(*(linked.get(key, ()) for key in messages))
        if not matches and len(group['refs']) == 1:
            ref, = group['refs']
            candidates = by_reference.get((account, group['company'], ref), ())
            if len(candidates) == 1:
                matches = candidates
        if len(matches) == 1:
            app_id, = matches
            screens[app_id] = (account, min(screens[app_id][1], group['stamp']))
            screen_status[app_id] = max(screen_status[app_id], rank)
        elif start <= day <= end:
            entries.append((account, group['stamp'], rank))

    entries.extend((account, stamp, screen_status[app_id]) for app_id, (account, stamp) in screens.items()
                   if start <= stamp.astimezone(ZONE).date() <= end)
    labels = ('applied', 'interview', 'rejected')
    return [(account, stamp, labels[rank]) for account, stamp, rank in sorted(entries, key=lambda item: item[1])]
