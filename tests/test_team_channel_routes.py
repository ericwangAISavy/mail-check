"""End-to-end coverage for the Team Channel HTTP routes, through the real gateway
app rather than ControlStore directly: login, cookies, authorization, and the
cross-workspace activity aggregation route."""
import base64

import pytest
from fastapi.testclient import TestClient

from mailcheck.avatars import PIXEL_BYTES
from tests.test_workspace_gateway import Pool, login, system  # noqa: F401


def admin_user_id(store, username):
    return next(a['id'] for a in store.list_admins() if a['username'] == username)


def test_full_team_lifecycle_through_the_gateway(system):
    app, store, _ = system
    with TestClient(app) as client:
        login(client)
        for username in ('manager1', 'member1'):
            response = client.post('/api/admin/users', json={'username': username, 'workspace_name': f'{username} workspace', 'password': 'temporary-pass-123'})
            assert response.status_code == 200, response.text
        manager_id = admin_user_id(store, 'manager1')
        member_id = admin_user_id(store, 'member1')

        created = client.post('/api/teams', json={'name': 'Growth team', 'manager_user_id': manager_id, 'invite_user_ids': []})
        assert created.status_code == 200, created.text
        team_id = created.json()['id']

        eligible = client.get('/api/teams/eligible-admins')
        assert member_id in [a['id'] for a in eligible.json()]

        invited = client.post(f'/api/teams/{team_id}/invite', json={'user_ids': [member_id]})
        assert invited.status_code == 200 and invited.json()['invited'] == [member_id]

    with TestClient(app) as member_client:
        login(member_client, 'member1', 'temporary-pass-123')
        changed = member_client.post('/api/auth/password', json={'role': 'admin', 'password': 'member-final-pass-123'})
        assert changed.status_code == 200, changed.text
        pending = member_client.get('/api/teams').json()['pending_invites']
        assert pending and pending[0]['team_id'] == team_id and pending[0]['manager_name'] == 'manager1'
        accepted = member_client.post(f'/api/teams/{team_id}/respond', json={'accept': True})
        assert accepted.status_code == 200 and accepted.json()['accepted'] is True

        activity = member_client.get(f'/api/teams/{team_id}/activity')
        assert activity.status_code == 200
        body = activity.json()
        usernames = {m['username']: m for m in body['members']}
        assert set(usernames) == {'manager1', 'member1'}
        assert all(m['available'] for m in usernames.values())
        assert all(m['applications_total'] == 0 for m in usernames.values())
        assert all(len(m['history']) == 4 for m in usernames.values())
        assert all(set(week) == {'week_start', 'daily', 'interviews_total'}
                   for member in usernames.values() for week in member['history'])

        own_detail = member_client.get(f'/api/teams/{team_id}/members/{member_id}/interviews')
        assert own_detail.status_code == 200

        other_detail = member_client.get(f'/api/teams/{team_id}/members/{manager_id}/interviews')
        assert other_detail.status_code == 403

        own_applications = member_client.get(f'/api/teams/{team_id}/members/{member_id}/applications')
        assert own_applications.status_code == 200 and own_applications.json()['applications'] == []

        other_applications = member_client.get(f'/api/teams/{team_id}/members/{manager_id}/applications')
        assert other_applications.status_code == 403

        leave = member_client.post(f'/api/teams/{team_id}/leave')
        assert leave.status_code == 200

    with TestClient(app) as manager_client:
        login(manager_client, 'manager1', 'temporary-pass-123')
        changed = manager_client.post('/api/auth/password', json={'role': 'admin', 'password': 'manager-final-pass-123'})
        assert changed.status_code == 200, changed.text
        detail = manager_client.get(f'/api/teams/{team_id}').json()
        # team_detail only lists active/invited members; a departed member is simply absent.
        assert member_id not in [m['user_id'] for m in detail['members']]
        manager_detail = manager_client.get(f'/api/teams/{team_id}/members/{member_id}/interviews')
        assert manager_detail.status_code == 404
        manager_applications = manager_client.get(f'/api/teams/{team_id}/members/{member_id}/applications')
        assert manager_applications.status_code == 404


def test_team_avatar_upload_and_serving(system):
    """Only the manager (or the owner) may change a team's photo; any member, and
    the owner, may view it; an admin outside the team may do neither. Each client
    below is opened and closed in its own block — never concurrently with another —
    since the gateway's lifespan takes an exclusive lock on the data directory."""
    app, store, _ = system
    pixels = base64.b64encode(bytes(PIXEL_BYTES)).decode()

    with TestClient(app) as client:
        login(client)
        for username in ('manager1', 'member1', 'outsider'):
            response = client.post('/api/admin/users', json={'username': username, 'workspace_name': f'{username} workspace', 'password': 'temporary-pass-123'})
            assert response.status_code == 200, response.text
        manager_id = admin_user_id(store, 'manager1')
        member_id = admin_user_id(store, 'member1')
        team_id = client.post('/api/teams', json={'name': 'Growth team', 'manager_user_id': manager_id, 'invite_user_ids': [member_id]}).json()['id']

    image = f'/api/teams/{team_id}/avatar'

    with TestClient(app) as outsider:
        login(outsider, 'outsider', 'temporary-pass-123')
        outsider.post('/api/auth/password', json={'role': 'admin', 'password': 'outsider-final-pass-123'})
        # A GET to this path always reads its workspace from the query string, the
        # same as personal avatars (plain <img> requests send no custom header).
        workspace = outsider.headers['x-offerpath-workspace']
        assert outsider.get(f'{image}?workspace={workspace}').status_code == 403

    with TestClient(app) as member:
        login(member, 'member1', 'temporary-pass-123')
        member.post('/api/auth/password', json={'role': 'admin', 'password': 'member-final-pass-123'})
        workspace = member.headers['x-offerpath-workspace']
        accepted = member.post(f'/api/teams/{team_id}/respond', json={'accept': True})
        assert accepted.status_code == 200
        assert member.post(image, json={'pixels': pixels}).status_code == 403
        assert member.get(f'{image}?workspace={workspace}').status_code == 404  # no photo yet

    revision = None
    with TestClient(app) as manager:
        login(manager, 'manager1', 'temporary-pass-123')
        manager.post('/api/auth/password', json={'role': 'admin', 'password': 'manager-final-pass-123'})
        workspace = manager.headers['x-offerpath-workspace']
        uploaded = manager.post(image, json={'pixels': pixels})
        assert uploaded.status_code == 200, uploaded.text
        revision = uploaded.json()['revision']
        assert revision

        seen = manager.get(f'{image}?workspace={workspace}')
        assert seen.status_code == 200
        assert seen.content.startswith(b'\x89PNG\r\n\x1a\n')
        assert seen.headers['content-type'] == 'image/png'
        assert 'no-store' in seen.headers['cache-control']
        assert manager.get(f'{image}?workspace=other-workspace').status_code == 409

        teams = manager.get('/api/teams').json()['teams']
        assert next(t for t in teams if t['id'] == team_id)['avatar_revision'] == revision

        removed = manager.post(image, json={'pixels': None})
        assert removed.status_code == 200 and removed.json()['revision'] is None
        assert manager.get(f'{image}?workspace={workspace}').status_code == 404

    with TestClient(app) as member:
        login(member, 'member1', 'member-final-pass-123')
        workspace = member.headers['x-offerpath-workspace']
        assert member.get(f'{image}?workspace={workspace}').status_code == 404
        assert next(t for t in member.get('/api/teams').json()['teams'] if t['id'] == team_id)['avatar_revision'] is None
