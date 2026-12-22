from datetime import date, datetime, timedelta, timezone

import pytest

from mailcheck.control_store import ControlStore
from mailcheck.web.auth import AuthStore
from mailcheck import teams as teams_data


@pytest.fixture
def store(tmp_path):
    auth = AuthStore(lambda: tmp_path/'original-auth.json')
    auth.change_password('admin', 'original-owner-pass')
    store = ControlStore(tmp_path/'control', auth, max_workspaces=10)
    store.owner_token = store.login('owner', 'original-owner-pass', 'fixture')
    return store


def _admin(store, username):
    wid = store.create_admin(store.owner_token, username, f'{username} workspace', 'temporary-pass-123')
    token = store.login(username, 'temporary-pass-123', 'local')
    identity = store.identity(token)
    return identity['user_id'], token


def test_owner_creates_team_and_manager_can_invite(store):
    manager_id, manager_token = _admin(store, 'manager1')
    member_id, member_token = _admin(store, 'member1')
    tid = store.create_team(store.owner_token, 'Growth team', manager_id)
    teams = store.list_teams(store.owner_token)['teams']
    assert len(teams) == 1 and teams[0]['manager']['user_id'] == manager_id

    store.invite_members(manager_token, tid, [member_id])
    pending = store.list_teams(member_token)['pending_invites']
    assert pending and pending[0]['team_id'] == tid and pending[0]['manager_name'] == 'manager1'

    store.respond_to_invite(member_token, tid, True)
    detail = store.team_detail(manager_token, tid)
    assert {m['user_id']: m['status'] for m in detail['members']} == {manager_id: 'active', member_id: 'active'}
    assert detail['my_role'] == 'manager'
    assert store.team_detail(member_token, tid)['my_role'] == 'member'


def test_member_cannot_belong_to_two_teams_and_duplicate_invite_is_rejected(store):
    manager_id, manager_token = _admin(store, 'mgr')
    manager2_id, manager2_token = _admin(store, 'mgr2')
    member_id, member_token = _admin(store, 'mem')
    t1 = store.create_team(store.owner_token, 'Team one', manager_id)
    t2 = store.create_team(store.owner_token, 'Team two', manager2_id)
    store.invite_members(manager_token, t1, [member_id])
    store.respond_to_invite(member_token, t1, True)
    # Already active elsewhere: a second team's invite silently skips them.
    assert store.invite_members(manager2_token, t2, [member_id]) == []
    # Re-inviting into the same team while already active is a no-op, not an error.
    assert store.invite_members(manager_token, t1, [member_id]) == []


def test_non_manager_cannot_invite_or_remove(store):
    manager_id, manager_token = _admin(store, 'boss')
    member_id, member_token = _admin(store, 'worker')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.respond_to_invite(member_token, tid, True)
    with pytest.raises(PermissionError):
        store.invite_members(member_token, tid, [member_id])
    with pytest.raises(PermissionError):
        store.remove_member(member_token, tid, manager_id)


def test_member_can_leave_but_manager_must_transfer_first(store):
    manager_id, manager_token = _admin(store, 'lead')
    member_id, member_token = _admin(store, 'teammate')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.respond_to_invite(member_token, tid, True)
    with pytest.raises(ValueError, match='Transfer'):
        store.leave_team(manager_token, tid)
    store.leave_team(member_token, tid)
    detail = store.team_detail(manager_token, tid)
    assert [m for m in detail['members'] if m['status'] == 'active'] == detail['members']  # only manager remains active
    assert len(detail['members']) == 1


def test_manager_can_self_transfer_to_an_active_member(store):
    manager_id, manager_token = _admin(store, 'old-lead')
    member_id, member_token = _admin(store, 'future-lead')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.respond_to_invite(member_token, tid, True)
    store.set_manager(manager_token, tid, member_id)
    detail = store.team_detail(manager_token, tid)
    roles = {m['user_id']: m['role'] for m in detail['members']}
    assert roles == {manager_id: 'member', member_id: 'manager'}
    # The old manager, now a member, cannot reassign the role themselves.
    with pytest.raises(PermissionError):
        store.set_manager(manager_token, tid, manager_id)


def test_owner_can_reassign_manager_to_any_eligible_admin(store):
    manager_id, manager_token = _admin(store, 'first')
    outsider_id, outsider_token = _admin(store, 'outsider')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.set_manager(store.owner_token, tid, outsider_id)
    # The outsider hasn't consented yet: they're invited as manager, and the
    # current manager stays in place until that invite is actually accepted.
    detail = store.team_detail(store.owner_token, tid)
    pending_row = next(m for m in detail['members'] if m['user_id'] == outsider_id)
    assert pending_row['role'] == 'manager' and pending_row['status'] == 'invited'
    old = next(m for m in detail['members'] if m['user_id'] == manager_id)
    assert old['role'] == 'manager' and old['status'] == 'active'

    store.respond_to_invite(outsider_token, tid, True)
    detail = store.team_detail(store.owner_token, tid)
    manager_row = next(m for m in detail['members'] if m['role'] == 'manager')
    assert manager_row['user_id'] == outsider_id and manager_row['status'] == 'active'
    old = next(m for m in detail['members'] if m['user_id'] == manager_id)
    assert old['role'] == 'member' and old['status'] == 'active'


def test_reassigning_manager_to_the_current_manager_is_a_no_op(store):
    manager_id, manager_token = _admin(store, 'steady-lead')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.set_manager(store.owner_token, tid, manager_id)
    detail = store.team_detail(store.owner_token, tid)
    assert [m['role'] for m in detail['members']] == ['manager']
    assert detail['members'][0]['status'] == 'active'


def test_reassigning_manager_to_an_already_invited_member_keeps_single_pending_row(store):
    manager_id, manager_token = _admin(store, 'lead2')
    member_id, member_token = _admin(store, 'invitee')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.set_manager(store.owner_token, tid, member_id)
    detail = store.team_detail(store.owner_token, tid)
    assert len(detail['members']) == 2
    invited_row = next(m for m in detail['members'] if m['user_id'] == member_id)
    assert invited_row['role'] == 'manager' and invited_row['status'] == 'invited'

    store.respond_to_invite(member_token, tid, True)
    detail = store.team_detail(store.owner_token, tid)
    assert {m['user_id']: (m['role'], m['status']) for m in detail['members']} == {
        manager_id: ('member', 'active'), member_id: ('manager', 'active'),
    }


def test_removed_admin_drops_out_of_their_team(store):
    manager_id, manager_token = _admin(store, 'owner-lead')
    member_id, member_token = _admin(store, 'departing')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.respond_to_invite(member_token, tid, True)
    store.remove_admin(store.owner_token, member_id, 'departing')
    detail = store.team_detail(manager_token, tid)
    assert member_id not in [m['user_id'] for m in detail['members']]

    # Their old username is free to form a new, unrelated team membership.
    new_member_id, new_member_token = _admin(store, 'departing')
    store.invite_members(manager_token, tid, [new_member_id])
    assert store.list_teams(new_member_token)['pending_invites'][0]['team_id'] == tid


def test_removed_admin_who_was_manager_drops_the_team_without_a_dangling_manager(store):
    manager_id, manager_token = _admin(store, 'solo-lead')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.remove_admin(store.owner_token, manager_id, 'solo-lead')
    detail = store.team_detail(store.owner_token, tid)
    assert detail['members'] == []


def test_eligible_teammates_excludes_current_team_members_but_includes_the_owner(store):
    manager_id, _ = _admin(store, 'included-mgr')
    member_id, _ = _admin(store, 'included-member')
    store.create_team(store.owner_token, 'Team', manager_id)
    names = {a['username'] for a in store.eligible_teammates(store.owner_token)}
    assert 'included-mgr' not in names
    assert 'included-member' in names
    # The owner isn't a team member anywhere yet, so they're an eligible pick
    # too: opting in to being a tracked teammate is available to them as well.
    assert 'owner' in names


def test_owner_can_join_an_existing_team_as_a_tracked_member(store):
    manager_id, manager_token = _admin(store, 'team-lead')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    owner_id = store.identity(store.owner_token)['user_id']
    assert owner_id in [a['id'] for a in store.eligible_teammates(manager_token)]

    invited = store.invite_members(manager_token, tid, [owner_id])
    assert invited == [owner_id]
    pending = store.list_teams(store.owner_token)['pending_invites']
    assert pending and pending[0]['team_id'] == tid

    store.respond_to_invite(store.owner_token, tid, True)
    detail = store.team_detail(manager_token, tid)
    owner_row = next(m for m in detail['members'] if m['user_id'] == owner_id)
    assert owner_row['role'] == 'member' and owner_row['status'] == 'active' and owner_row['user_owner']
    # The owner's blanket authority is untouched: they still manage every team
    # regardless of also being a tracked member of this one.
    assert store.team_detail(store.owner_token, tid)['my_role'] == 'owner'
    store.invite_members(store.owner_token, tid, [])  # still permitted as owner

    # And they can leave like any other member.
    store.leave_team(store.owner_token, tid)
    detail = store.team_detail(manager_token, tid)
    assert owner_id not in [m['user_id'] for m in detail['members']]


def test_owner_can_self_invite_into_a_team_they_manage_by_authority(store):
    manager_id, manager_token = _admin(store, 'other-lead')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    owner_id = store.identity(store.owner_token)['user_id']
    invited = store.invite_members(store.owner_token, tid, [owner_id])
    assert invited == [owner_id]
    store.respond_to_invite(store.owner_token, tid, True)
    detail = store.team_detail(manager_token, tid)
    assert {m['user_id']: m['role'] for m in detail['members']} == {manager_id: 'manager', owner_id: 'member'}


def test_owner_can_be_picked_as_manager_of_a_new_team(store):
    owner_id = store.identity(store.owner_token)['user_id']
    tid = store.create_team(store.owner_token, 'Owner-led team', owner_id)
    detail = store.team_detail(store.owner_token, tid)
    assert len(detail['members']) == 1
    row = detail['members'][0]
    assert row['user_id'] == owner_id and row['role'] == 'manager' and row['status'] == 'active' and row['user_owner']


def test_declined_invite_can_be_re_sent(store):
    manager_id, manager_token = _admin(store, 'again-mgr')
    member_id, member_token = _admin(store, 'again-member')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.respond_to_invite(member_token, tid, False)
    assert store.list_teams(member_token)['pending_invites'] == []
    invited = store.invite_members(manager_token, tid, [member_id])
    assert invited == [member_id]
    assert store.list_teams(member_token)['pending_invites'][0]['team_id'] == tid


def test_removed_member_is_not_counted_active_elsewhere(store):
    manager_id, manager_token = _admin(store, 'r-mgr')
    member_id, member_token = _admin(store, 'r-member')
    tid = store.create_team(store.owner_token, 'Team', manager_id)
    store.invite_members(manager_token, tid, [member_id])
    store.respond_to_invite(member_token, tid, True)
    store.remove_member(manager_token, tid, member_id)
    manager2_id, manager2_token = _admin(store, 'r-mgr2')
    tid2 = store.create_team(store.owner_token, 'Team 2', manager2_id)
    assert store.invite_members(manager2_token, tid2, [member_id]) == [member_id]


# ---------------------------------------------------------------- aggregation

def add_email_checked_rows(conn, account, applications):
    from mailcheck import native_sourcing as sheets, payments, sourcing_activity
    bidder = conn.execute("INSERT INTO bidders(name,created_at) VALUES('Bidder','2026-01-01')").lastrowid
    payments.assign(conn, bidder, payments.AssignmentBody(account_id=account, start_date=date(2026, 1, 1)))
    conn.commit()
    tab_id = sheets.create_tab(conn, sheets.create_book(conn, bidder), account, 'Applications')
    tab = sheets.owned(conn, tab_id, {'role': 'admin'})
    base = sheets.snapshot(conn, tab)
    sheets.append(conn, tab, 'team-check-fixture', base['revision'],
                  [[company, 'Engineer', f'https://jobs.test/{message_id}'] for company, message_id, _ in applications],
                  work_date='2026-01-02')
    for company, message_id, stamp in applications:
        row_id, = conn.execute("SELECT row_id FROM native_cells WHERE value=?", (f'https://jobs.test/{message_id}',)).fetchone()
        conn.execute("""INSERT INTO native_cells(row_id,column_id,value)
            SELECT ?,id,'true' FROM native_columns WHERE tab_id=? AND kind='check'
            ON CONFLICT(row_id,column_id) DO UPDATE SET value='true'""", (row_id, tab_id))
        sourcing_activity.confirm(conn, row_id, datetime.fromisoformat(stamp), message_id)


def test_member_week_activity_reads_another_workspaces_database_read_only(tmp_path):
    from mailcheck import db
    path = tmp_path/'teammate.db'
    db.connect(path).close()
    week_start = teams_data._week_bounds(date(2026, 1, 5))[0]
    # No applications recorded yet: a clean, readable workspace reports zero, not an error.
    result = teams_data.member_week_activity(path, date(2026, 1, 5))
    assert result is not None
    assert result['applications_total'] == 0
    assert sum(result['daily'].values()) == 0


def test_member_week_activity_returns_none_for_missing_database(tmp_path):
    assert teams_data.member_week_activity(tmp_path/'missing.db', date(2026, 1, 5)) is None


def test_member_week_activity_counts_everything_booked_in_the_selected_week(tmp_path):
    """A manager picks the week; everything booked in it counts, regardless of
    when the teammate joined the team (there is no membership-window floor)."""
    from mailcheck import db
    path = tmp_path/'teammate.db'
    conn = db.connect(path)
    aid = db.add_account(conn, label='Profile', email='profile@example.test')
    conn.execute("INSERT INTO application_receipts(account_id,message_id,received_at,category,company,role,job_refs) VALUES(?,?,?,?,?,?,?)",
                 (aid, 'm1', datetime(2026, 1, 6, 16, tzinfo=timezone.utc).isoformat(), 'application_ack', 'Acme', 'Engineer', '[]'))
    event_id = conn.execute("INSERT INTO interview_events(company,status,start_at,end_at,needs_review,created_at,updated_at) "
                            "VALUES('Acme','Scheduled',?,?,0,'2026-01-01','2026-01-01')",
                            (datetime(2026, 1, 6, 18, tzinfo=timezone.utc).isoformat(), datetime(2026, 1, 6, 19, tzinfo=timezone.utc).isoformat())).lastrowid
    conn.execute("INSERT INTO interview_sources(event_id,account_id,external_message_id) VALUES(?,?,?)", (event_id, aid, 'msg-1'))
    conn.commit()

    week_start = date(2026, 1, 5)  # Monday; the booked day (Jan 6) falls inside it
    result = teams_data.member_week_activity(path, week_start)
    assert result['applications_total'] == 1
    assert result['applications'] == [{'date': '2026-01-06', 'status': 'applied'}]
    assert result['interviews_total'] == 1
    assert result['interviews'][0]['date'] == '2026-01-06'
    following = teams_data.member_week_activity(path, date(2026, 1, 12), history_weeks=4)
    assert following['applications_total'] == following['interviews_total'] == 0
    assert following['history'][0] == {
        'week_start': '2026-01-05', 'daily': [0, 1, 0, 0, 0, 0, 0], 'interviews_total': 1,
    }
    assert len(following['history']) == 4


def test_member_week_activity_reports_each_applications_status(tmp_path):
    """Applied, interview, or rejected — the status alone, never the company,
    role or recruiter behind it — so a manager can see outcome shape without
    reading mail content."""
    from mailcheck import db
    path = tmp_path/'teammate.db'
    conn = db.connect(path)
    aid = db.add_account(conn, label='Profile', email='profile@example.test')
    unassigned = db.add_account(conn, label='Unassigned', email='unassigned@example.test')

    def ack(message_id, day, company, account=aid):
        conn.execute("INSERT INTO application_receipts(account_id,message_id,received_at,category,company,role,job_refs) VALUES(?,?,?,?,?,?,?)",
                     (account, message_id, datetime(2026, 1, day, 10, tzinfo=timezone.utc).isoformat(), 'application_ack', company, 'Engineer', '[]'))
    ack('m1', 5, 'Acme')
    ack('m2', 6, 'Globex')
    ack('m3', 7, 'Initech')
    ack('duplicate', 6, 'Globex')
    ack('unmatched', 8, 'Unrelated')
    ack('unassigned', 9, 'Unrelated', unassigned)
    ack('unassigned-copy', 9, 'Unrelated', unassigned)
    add_email_checked_rows(conn, aid, [
        ('Acme', 'm1', '2026-01-05T10:00:00+00:00'),
        ('Globex', 'm2', '2026-01-06T10:00:00+00:00'),
        ('Initech', 'm3', '2026-01-07T10:00:00+00:00'),
    ])
    # Globex interviews back and Initech rejects; Acme hears nothing yet this week.
    conn.execute("INSERT INTO application_receipts(account_id,message_id,received_at,category,company,role,job_refs) VALUES(?,?,?,?,?,?,?)",
                 (aid, 'm4', datetime(2026, 1, 8, 9, tzinfo=timezone.utc).isoformat(), 'interview_invite', 'Globex', 'Engineer', '[]'))
    conn.execute("INSERT INTO application_receipts(account_id,message_id,received_at,category,company,role,job_refs) VALUES(?,?,?,?,?,?,?)",
                 (aid, 'm5', datetime(2026, 1, 9, 9, tzinfo=timezone.utc).isoformat(), 'rejection', 'Initech', 'Engineer', '[]'))
    conn.commit()

    result = teams_data.member_week_activity(path, date(2026, 1, 5))
    statuses = {a['date']: a['status'] for a in result['applications']}
    assert statuses == {'2026-01-05': 'applied', '2026-01-06': 'interview', '2026-01-07': 'rejected',
                        '2026-01-08': 'applied', '2026-01-09': 'applied'}
    assert result['applications_total'] == len(result['applications']) == 5
