"""Gateway side of Job Discovery: a feature flag and a signed reverse proxy to the independent service.

OfferPath does not import the Job Discovery service. The gateway authenticates the session as usual,
then forwards /api/v1/discovery/* over HTTP with the caller's workspace, user key, and role, signed
with a shared secret. When the service is stopped, unreachable, or not configured, only these routes
answer 503 with ``discovery_unavailable`` and the rest of OfferPath is unaffected.

Environment:
- OFFERPATH_JOB_DISCOVERY: "off" disables the feature entirely (default "on").
- OFFERPATH_DISCOVERY_URL: the service base URL (default http://127.0.0.1:52480).
- OFFERPATH_DISCOVERY_SECRET or OFFERPATH_DISCOVERY_SECRET_FILE: the shared signing secret.
  Without one the feature stays hidden.
"""

from __future__ import annotations

import hashlib
import hmac
import logging
import os
import re
import time
from pathlib import Path

import httpx
from fastapi import Request
from fastapi.responses import JSONResponse, Response

PREFIX = '/api/v1/discovery'
MAX_BODY = 1_100_000
_SAFE_PATH = re.compile(r'[A-Za-z0-9_\-]+(?:/[A-Za-z0-9_\-]+)*')
_UNAVAILABLE = 'Job Discovery is unavailable right now. The rest of OfferPath is unaffected.'
log = logging.getLogger(__name__)


def _secret() -> str:
    secret = os.environ.get('OFFERPATH_DISCOVERY_SECRET', '').strip()
    path = os.environ.get('OFFERPATH_DISCOVERY_SECRET_FILE', '').strip()
    if not secret and path:
        try:
            secret = Path(path).read_text(encoding='utf-8').strip()
        except OSError:
            secret = ''
    return secret


def feature_state() -> dict:
    flag = os.environ.get('OFFERPATH_JOB_DISCOVERY', 'on').strip().lower()
    disabled = flag in ('0', 'off', 'false', 'no', 'disabled')
    configured = bool(_secret())
    return {'enabled': not disabled and configured, 'configured': configured, 'disabled': disabled}


def sign(secret: str, timestamp: str, method: str, path: str, workspace: str, user: str, role: str) -> str:
    # Must stay byte-for-byte compatible with job_discovery.identity.signing_payload (not imported on purpose).
    payload = '\n'.join(('v1', timestamp, method.upper(), path, workspace, user, role)).encode()
    return hmac.new(secret.encode(), payload, hashlib.sha256).hexdigest()


def caller(identity: dict | None) -> tuple[str, str] | None:
    """(user key, role) for the owner's session. Other admins, bidders and companions get no access."""
    if not identity or identity.get('role') != 'admin' or identity.get('user_id') is None or not identity.get('is_owner'):
        return None
    return f"admin:{identity['user_id']}", 'owner'


def unavailable(reason: str, status: int = 503) -> JSONResponse:
    return JSONResponse({'error': _UNAVAILABLE, 'discovery_unavailable': True, 'reason': reason}, status,
                        headers={'Retry-After': '15', 'Cache-Control': 'no-store'})


def install(app, *, transport: httpx.AsyncBaseTransport | None = None) -> None:
    clients: dict[str, httpx.AsyncClient] = {}

    def client() -> httpx.AsyncClient:
        if 'c' not in clients:
            clients['c'] = httpx.AsyncClient(timeout=httpx.Timeout(15.0, connect=2.0), follow_redirects=False,
                                             trust_env=False, transport=transport)
        return clients['c']

    @app.get(PREFIX + '/feature')
    async def discovery_feature(request: Request):
        state = feature_state()
        allowed = caller(getattr(request.state, 'identity', None)) is not None
        return JSONResponse({**state, 'enabled': state['enabled'] and allowed}, headers={'Cache-Control': 'no-store'})

    @app.api_route(PREFIX + '/{path:path}', methods=['GET', 'POST', 'PUT', 'DELETE'])
    async def discovery_proxy(path: str, request: Request):
        state = feature_state()
        if state['disabled']:
            return JSONResponse({'error': 'Job Discovery is turned off.', 'discovery_disabled': True}, 404)
        if not state['configured']:
            return unavailable('not_configured')
        who = caller(getattr(request.state, 'identity', None))
        if who is None:
            return JSONResponse({'error': 'Job Discovery is available to the owner only.'}, 403)
        if not _SAFE_PATH.fullmatch(path) or len(path) > 200:
            return JSONResponse({'error': 'Not found.'}, 404)
        body = await request.body()
        if len(body) > MAX_BODY:
            return JSONResponse({'error': 'Request is too large.'}, 413)
        identity = request.state.identity
        upstream_path = f'{PREFIX}/{path}'
        stamp = str(int(time.time()))
        headers = {
            'X-Discovery-Workspace': identity['workspace_id'], 'X-Discovery-User': who[0], 'X-Discovery-Role': who[1],
            'X-Discovery-Timestamp': stamp,
            'X-Discovery-Signature': sign(_secret(), stamp, request.method, upstream_path, identity['workspace_id'], *who),
            'Accept': 'application/json',
        }
        if body:
            headers['Content-Type'] = request.headers.get('content-type', 'application/json')
        base = os.environ.get('OFFERPATH_DISCOVERY_URL', 'http://127.0.0.1:52480').rstrip('/')
        query = request.url.query
        url = base + upstream_path + (f'?{query}' if query and len(query) <= 2000 else '')
        try:
            result = await client().request(request.method, url, content=body or None, headers=headers)
        except (httpx.TimeoutException, httpx.TransportError) as exc:
            log.warning('Job Discovery service unreachable (%s).', type(exc).__name__)
            return unavailable('unreachable')
        if result.status_code == 401:
            # A signature the service refuses is a configuration problem, never the user's session:
            # a 401 here would sign the user out of OfferPath.
            log.warning('Job Discovery refused the gateway signature; check that both sides share the same secret.')
            return unavailable('misconfigured')
        if result.status_code >= 500:
            return unavailable('service_error')
        return Response(result.content, status_code=result.status_code,
                        media_type=result.headers.get('content-type', 'application/json'),
                        headers={'Cache-Control': 'no-store'})
