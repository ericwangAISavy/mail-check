"""Team Channel: a manager's view of their teammates' application and interview
activity. Control-plane only (team membership lives in control_store.py); activity
itself is read live, read-only, from each teammate's own workspace database — see
mailcheck/teams.py for why, and mailcheck/web/system_monitoring.py for the pattern
this mirrors. No route here ever opens another admin's mailbox content."""
from __future__ import annotations

from datetime import date, timedelta

from fastapi import HTTPException, Request
from fastapi.responses import Response
from pydantic import BaseModel

from .. import dashboard_metrics, teams as teams_data
from ..payments import today as chicago_today
from .avatar_routes import AvatarChange


def _week_start(value: str | None) -> date:
    if not value:
        return dashboard_metrics.monday(chicago_today())
    try:
        day = date.fromisoformat(value)
    except ValueError:
        raise HTTPException(422, 'Week must be an ISO date.') from None
    return dashboard_metrics.monday(day)


class CreateTeam(BaseModel):
    name: str
    manager_user_id: int
    invite_user_ids: list[int] = []


class InviteBody(BaseModel):
    user_ids: list[int]


class MemberBody(BaseModel):
    user_id: int


class RespondBody(BaseModel):
    accept: bool


def install(app, store, pool, original_db, cookie):
    def token_of(request: Request) -> str | None:
        return request.cookies.get(cookie)

    def admin(request: Request):
        identity = request.state.identity
        if not identity or identity['role'] != 'admin':
            raise HTTPException(403, 'Admin access required.')
        return identity

    def workspace_of(request: Request):
        return request.headers.get('x-offerpath-workspace')

    def guarded(fn, *args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except PermissionError as exc:
            raise HTTPException(403, str(exc)) from None
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from None

    @app.get('/api/teams')
    def teams_list(request: Request):
        admin(request)
        return guarded(store.list_teams, token_of(request), expected_workspace=workspace_of(request))

    @app.get('/api/teams/eligible-admins')
    def eligible(request: Request):
        admin(request)
        return guarded(store.eligible_teammates, token_of(request), expected_workspace=workspace_of(request))

    @app.post('/api/teams')
    def create_team(request: Request, body: CreateTeam):
        admin(request)
        tid = guarded(store.create_team, token_of(request), body.name, body.manager_user_id,
                      body.invite_user_ids, expected_workspace=workspace_of(request))
        return {'id': tid}

    @app.get('/api/teams/{team_id}')
    def team_detail(request: Request, team_id: str):
        admin(request)
        return guarded(store.team_detail, token_of(request), team_id, expected_workspace=workspace_of(request))

    @app.post('/api/teams/{team_id}/invite')
    def invite(request: Request, team_id: str, body: InviteBody):
        admin(request)
        invited = guarded(store.invite_members, token_of(request), team_id, body.user_ids, expected_workspace=workspace_of(request))
        return {'invited': invited}

    @app.post('/api/teams/{team_id}/respond')
    def respond(request: Request, team_id: str, body: RespondBody):
        admin(request)
        accepted = guarded(store.respond_to_invite, token_of(request), team_id, body.accept, expected_workspace=workspace_of(request))
        return {'accepted': accepted}

    @app.post('/api/teams/{team_id}/cancel-invite')
    def cancel_invite(request: Request, team_id: str, body: MemberBody):
        admin(request)
        guarded(store.cancel_invite, token_of(request), team_id, body.user_id, expected_workspace=workspace_of(request))
        return {'ok': True}

    @app.post('/api/teams/{team_id}/remove')
    def remove(request: Request, team_id: str, body: MemberBody):
        admin(request)
        guarded(store.remove_member, token_of(request), team_id, body.user_id, expected_workspace=workspace_of(request))
        return {'ok': True}

    @app.post('/api/teams/{team_id}/leave')
    def leave(request: Request, team_id: str):
        admin(request)
        guarded(store.leave_team, token_of(request), team_id, expected_workspace=workspace_of(request))
        return {'ok': True}

    @app.post('/api/teams/{team_id}/manager')
    def manager(request: Request, team_id: str, body: MemberBody):
        admin(request)
        guarded(store.set_manager, token_of(request), team_id, body.user_id, expected_workspace=workspace_of(request))
        return {'ok': True}

    @app.post('/api/teams/{team_id}/avatar')
    def set_team_avatar(request: Request, team_id: str, body: AvatarChange):
        admin(request)
        revision = guarded(store.set_team_avatar, token_of(request), team_id, body.pixels, expected_workspace=workspace_of(request))
        return {'revision': revision}

    @app.get('/api/teams/{team_id}/avatar')
    def team_avatar(request: Request, team_id: str):
        admin(request)
        png = guarded(store.team_avatar_png, token_of(request), team_id, expected_workspace=workspace_of(request))
        if png is None:
            raise HTTPException(404, 'No team photo set.')
        return Response(png, media_type='image/png', headers={'Cache-Control': 'private, no-store'})

    @app.get('/api/teams/{team_id}/activity')
    def activity(request: Request, team_id: str, week: str | None = None):
        admin(request)
        today = chicago_today()
        week_start = _week_start(week or today.isoformat())
        detail = guarded(store.team_detail, token_of(request), team_id, expected_workspace=workspace_of(request))
        members = []
        for member in detail['members']:
            if member['status'] != 'active':
                continue
            try:
                path = teams_data.workspace_db_path(store, pool, original_db, store.workspace_for_user(member['user_id']))
            except (ValueError, LookupError):
                members.append({'user_id': member['user_id'], 'username': member['username'], 'role': member['role'], 'available': False,
                               'daily': {}, 'applications_total': 0, 'interviews_total': 0})
                continue
            week_data = teams_data.member_week_activity(path, week_start, history_weeks=4, include_applications=False)
            if week_data is None:
                members.append({'user_id': member['user_id'], 'username': member['username'], 'role': member['role'], 'available': False,
                               'daily': {}, 'applications_total': 0, 'interviews_total': 0})
            else:
                members.append({'user_id': member['user_id'], 'username': member['username'], 'role': member['role'], 'available': True,
                               'daily': week_data['daily'], 'applications_total': week_data['applications_total'],
                               'interviews_total': week_data['interviews_total'], 'history': week_data['history']})
        return {'team_id': team_id, 'team_name': detail['name'], 'week_start': week_start.isoformat(),
                'week_end': (week_start+timedelta(days=6)).isoformat(), 'today': today.isoformat(), 'members': members}

    @app.get('/api/teams/{team_id}/members/{user_id}/interviews')
    def member_interviews(request: Request, team_id: str, user_id: int, week: str | None = None):
        identity = admin(request)
        week_start = _week_start(week)
        detail = guarded(store.team_detail, token_of(request), team_id, expected_workspace=workspace_of(request))
        if detail['my_role'] not in ('owner', 'manager') and identity['user_id'] != user_id:
            raise HTTPException(403, 'Only the team manager, the owner, or the member themselves can view this.')
        member = next((m for m in detail['members'] if m['user_id'] == user_id and m['status'] == 'active'), None)
        if not member:
            raise HTTPException(404, 'That admin is not an active member of this team.')
        try:
            path = teams_data.workspace_db_path(store, pool, original_db, store.workspace_for_user(user_id))
        except (ValueError, LookupError):
            raise HTTPException(503, 'That workspace is currently unavailable.') from None
        week_data = teams_data.member_week_activity(path, week_start, include_applications=False)
        if week_data is None:
            raise HTTPException(503, 'That workspace is currently unavailable.')
        return {'user_id': user_id, 'username': member['username'], 'week_start': week_start.isoformat(), 'interviews': week_data['interviews']}

    @app.get('/api/teams/{team_id}/members/{user_id}/applications')
    def member_applications(request: Request, team_id: str, user_id: int, week: str | None = None):
        identity = admin(request)
        week_start = _week_start(week)
        detail = guarded(store.team_detail, token_of(request), team_id, expected_workspace=workspace_of(request))
        if detail['my_role'] not in ('owner', 'manager') and identity['user_id'] != user_id:
            raise HTTPException(403, 'Only the team manager, the owner, or the member themselves can view this.')
        member = next((m for m in detail['members'] if m['user_id'] == user_id and m['status'] == 'active'), None)
        if not member:
            raise HTTPException(404, 'That admin is not an active member of this team.')
        try:
            path = teams_data.workspace_db_path(store, pool, original_db, store.workspace_for_user(user_id))
        except (ValueError, LookupError):
            raise HTTPException(503, 'That workspace is currently unavailable.') from None
        week_data = teams_data.member_week_activity(path, week_start)
        if week_data is None:
            raise HTTPException(503, 'That workspace is currently unavailable.')
        return {'user_id': user_id, 'username': member['username'], 'week_start': week_start.isoformat(), 'applications': week_data['applications']}
