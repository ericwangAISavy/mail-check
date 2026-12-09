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
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
from pathlib import Path

from . import dashboard_metrics
from .payments import ZONE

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


def member_week_activity(path, week_start: date):
    """A teammate's own daily application counts (Mon..Sun), each application's
    status (applied, interview or rejected — never company, role, recruiter,
    links or mail content), and this week's interview events — date, time and
    duration only — for the given calendar week, regardless of when they
    joined the team: a manager picks the week, and sees everything booked in
    it. Returns None, rather than raising, when the database cannot be read
    (a suspended or not-yet-provisioned workspace)."""
    if not path.is_file():
        return None
    week_end = week_start+timedelta(days=6)
    try:
        # outcome_data scans the full applications/interviews history, so this
        # needs more headroom than _read_only's health-check-sized default.
        with closing(_read_only(path, deadline_seconds=2.0)) as conn:
            conn.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()
            now = datetime.now(timezone.utc)
            data = dashboard_metrics.outcome_data(conn, now)
            ids = sorted({event_id for _, _, event_id in data['interviews']})
            ends = {}
            if ids:
                placeholders = ','.join('?'*len(ids))
                ends = {r['id']: r['end_at'] for r in conn.execute(
                    f'SELECT id,end_at FROM interview_events WHERE id IN ({placeholders})', ids)}
    except (sqlite3.Error, OSError, ValueError):
        return None

    daily = {week_start+timedelta(days=i): 0 for i in range(7)}
    applications = []
    for _, _, day, group in data['applications']:
        if not (week_start <= day <= week_end):
            continue
        daily[day] += 1
        outcomes = group['outcomes']
        if outcomes.get('rejection'):
            status = 'rejected'
        elif outcomes.get('interview'):
            status = 'interview'
        else:
            status = 'applied'
        applications.append({'date': day.isoformat(), 'status': status})
    applications.sort(key=lambda a: a['date'])

    interviews, seen = [], set()
    for _, stamp, event_id in data['interviews']:
        day = dashboard_metrics.local_day(stamp)
        if event_id in seen or not (week_start <= day <= week_end):
            continue
        seen.add(event_id)
        end_stamp = dashboard_metrics._parse(ends.get(event_id))
        interviews.append({
            'date': day.isoformat(),
            'time': stamp.astimezone(ZONE).strftime('%H:%M'),
            'duration_minutes': round((end_stamp-stamp).total_seconds()/60) if end_stamp else None,
        })
    interviews.sort(key=lambda event: (event['date'], event['time']))
    return {
        'daily': {day.isoformat(): count for day, count in sorted(daily.items())},
        'applications_total': sum(daily.values()),
        'applications': applications,
        'interviews': interviews,
        'interviews_total': len(interviews),
    }
