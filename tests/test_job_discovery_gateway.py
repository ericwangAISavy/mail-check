"""Gateway integration for the independent Job Discovery service (services/job-discovery).

The service is imported here only to run it in-process behind the real gateway; OfferPath's runtime
code never imports it.
"""
import re
from pathlib import Path

import httpx
import pytest
from fastapi.testclient import TestClient

from mailcheck.web import discovery_proxy
from tests.test_workspace_gateway import login, system  # noqa: F401  (fixture)

SERVICE = Path(__file__).resolve().parent.parent / 'services' / 'job-discovery'


@pytest.fixture
def service_app(tmp_path, monkeypatch):
    monkeypatch.syspath_prepend(str(SERVICE))
    from job_discovery.api import create_app
    from job_discovery.config import Settings
    from job_discovery.db import open_database
    settings = Settings(database_path=tmp_path / 'discovery.db', gateway_secret='shared-secret')
    open_database(settings.database_path).close()
    return create_app(settings)


def route_to(monkeypatch, app):
    real = httpx.AsyncClient

    class Routed(real):
        def __init__(self, *args, **kwargs):
            kwargs['transport'] = httpx.ASGITransport(app=app)
            super().__init__(*args, **kwargs)
    monkeypatch.setattr(discovery_proxy.httpx, 'AsyncClient', Routed)


@pytest.fixture
def gateway(system, monkeypatch, tmp_path):
    from mailcheck.web.gateway import create_gateway
    _, store, pool = system
    monkeypatch.setattr('mailcheck.web.gateway.config.db_path', lambda: tmp_path / 'unused.db')
    monkeypatch.setenv('OFFERPATH_DISCOVERY_SECRET', 'shared-secret')
    monkeypatch.delenv('OFFERPATH_JOB_DISCOVERY', raising=False)
    return lambda: create_gateway(store=store, pool=pool, start_workers=False)


def test_end_to_end_through_the_gateway(gateway, service_app, monkeypatch):
    route_to(monkeypatch, service_app)
    with TestClient(gateway()) as client:
        login(client)
        assert client.get('/api/v1/discovery/feature').json()['enabled'] is True
        added = client.post('/api/v1/discovery/boards', json={'url': 'https://jobs.ashbyhq.com/Notion'})
        assert added.status_code == 200, added.text
        # identity headers sent by the browser are replaced by the gateway's signed ones
        spoofed = client.get('/api/v1/discovery/boards', headers={'X-Discovery-Workspace': 'other', 'X-Discovery-User': 'admin:99'})
        assert [b['board_id'] for b in spoofed.json()['items']] == ['Notion']
        assert client.post('/api/v1/discovery/jobs/search', json={}).json()['total'] == 0
        assert client.get('/api/v1/discovery/..%2F..%2Fhealth/ready').status_code == 404
        # the workspace header is still required like every other OfferPath API
        assert client.get('/api/v1/discovery/boards', headers={'x-offerpath-workspace': 'nope'}).status_code == 409


def test_service_down_is_feature_local(gateway, monkeypatch):
    monkeypatch.setenv('OFFERPATH_DISCOVERY_URL', 'http://127.0.0.1:9')
    with TestClient(gateway()) as client:
        login(client)
        response = client.get('/api/v1/discovery/coverage')
        assert response.status_code == 503
        assert response.json()['discovery_unavailable'] is True and response.json()['reason'] == 'unreachable'
        assert client.get('/api/auth/session').status_code == 200


def test_secret_mismatch_never_signs_the_user_out(gateway, service_app, monkeypatch):
    route_to(monkeypatch, service_app)
    monkeypatch.setenv('OFFERPATH_DISCOVERY_SECRET', 'different')
    with TestClient(gateway()) as client:
        login(client)
        response = client.get('/api/v1/discovery/coverage')
        assert response.status_code == 503 and response.json()['reason'] == 'misconfigured'
        assert client.get('/api/auth/session').json()['role'] == 'admin'


def test_feature_flag_and_missing_secret(gateway, monkeypatch):
    monkeypatch.setenv('OFFERPATH_JOB_DISCOVERY', 'off')
    with TestClient(gateway()) as client:
        login(client)
        assert client.get('/api/v1/discovery/feature').json() == {'enabled': False, 'configured': True, 'disabled': True}
        response = client.get('/api/v1/discovery/coverage')
        assert response.status_code == 404 and response.json()['discovery_disabled'] is True
    monkeypatch.delenv('OFFERPATH_JOB_DISCOVERY')
    monkeypatch.delenv('OFFERPATH_DISCOVERY_SECRET')
    with TestClient(gateway()) as client:
        login(client)
        assert client.get('/api/v1/discovery/feature').json()['enabled'] is False
        assert client.get('/api/v1/discovery/coverage').json()['reason'] == 'not_configured'


def test_unauthenticated_requests_are_refused(gateway):
    with TestClient(gateway()) as client:
        assert client.get('/api/v1/discovery/feature').status_code == 401
        assert client.get('/api/v1/discovery/boards').status_code == 401


def test_only_the_owner_gets_an_identity():
    assert discovery_proxy.caller({'role': 'admin', 'user_id': 1, 'is_owner': True}) == ('admin:1', 'owner')
    assert discovery_proxy.caller({'role': 'admin', 'user_id': 3, 'is_owner': False}) is None
    assert discovery_proxy.caller({'role': 'bidder', 'bidder_id': 4}) is None
    assert discovery_proxy.caller({'role': 'companion'}) is None
    assert discovery_proxy.caller(None) is None


def test_signature_matches_the_service_contract(monkeypatch):
    monkeypatch.syspath_prepend(str(SERVICE))
    from job_discovery.identity import sign
    args = ('s', '1700000000', 'POST', '/api/v1/discovery/boards', 'ws', 'admin:1', 'admin')
    assert discovery_proxy.sign(*args) == sign(*args)


def test_offerpath_runtime_does_not_import_the_service():
    root = Path(__file__).resolve().parent.parent / 'mailcheck'
    pattern = re.compile(r'^\s*(?:from|import)\s+job_discovery\b', re.MULTILINE)
    offenders = [str(p) for p in root.rglob('*.py') if pattern.search(p.read_text(encoding='utf-8', errors='ignore'))]
    assert offenders == []


def test_other_admins_are_refused(gateway, service_app, system, monkeypatch):
    route_to(monkeypatch, service_app)
    _, store, _ = system
    store.create_admin(store.owner_token, 'alice', 'Alice', 'temporary-pass-123')
    with TestClient(gateway()) as admin:
        login(admin, 'alice', 'temporary-pass-123')
        assert admin.post('/api/auth/password', json={'password': 'alice-final-pass-123'}).status_code == 200
        assert admin.get('/api/v1/discovery/feature').json()['enabled'] is False
        for method, path in (('GET', '/api/v1/discovery/coverage'), ('POST', '/api/v1/discovery/jobs/search'),
                             ('POST', '/api/v1/discovery/boards')):
            response = admin.request(method, path, json={} if method == 'POST' else None)
            assert response.status_code == 403, (path, response.text)
