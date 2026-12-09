from tests.test_workspace_gateway import system
from mailcheck.control_store import ControlStore
from mailcheck.web.auth import AuthStore

def test_credential_path_matches_the_complex_ingest_route():
    from mailcheck.auto_bid_access import credential_path

    assert credential_path("/api/v1/applicants/42/job-queue/ingest-complex", "POST") == 42
    assert credential_path("/api/v1/applicants/42/job-queue/ingest-complex", "GET") is None

def test_device_credential_is_scoped_and_rotation_retires_old_secret(tmp_path):
    auth = AuthStore(lambda: tmp_path / "auth.json")
    auth.change_password("admin", "fixture-owner-password")
    store = ControlStore(tmp_path / "control", auth)
    from mailcheck.auto_bid_access import AutoBidAccess

    access = AutoBidAccess(store)
    grant = access.provision("legacy", 42, "created-account", 12, "Test companion", actor=1)
    assert access.authenticate(grant["secret"], "legacy", 41) is None
    assert access.authenticate(grant["secret"], "elsewhere", 42) is None
    assert access.authenticate(grant["secret"], "legacy", 42)["deviceId"] == grant["deviceId"]
    renewed = access.rotate("legacy", grant["deviceId"], actor=1)
    assert renewed["deviceId"] == grant["deviceId"]
    assert access.authenticate(grant["secret"], "legacy", 42) is None
    assert access.authenticate(renewed["secret"], "legacy", 42)["accountGeneration"] == "created-account"
    assert "secret" not in access.list_devices("legacy")[0]
    access.revoke("legacy", grant["deviceId"], actor=1)
    assert access.authenticate(renewed["secret"], "legacy", 42) is None

def test_gateway_uses_only_authenticated_companion_identity(system, monkeypatch):
    import asyncio
    import httpx
    from fastapi import FastAPI, Request
    from mailcheck.auto_bid_access import AutoBidAccess

    gateway, store, _ = system
    grant = AutoBidAccess(store).provision("legacy", 42, "account-generation", 12, "Test", actor=1)
    worker = FastAPI()
    seen = []

    @worker.get("/api/v1/applicants/42/job-queue/changes")
    def changes(request: Request):
        seen.append(dict(request.headers))
        return {"changes": [], "nextCursor": "", "hasMore": False}

    async def scenario():
        http_client = httpx.AsyncClient
        async with http_client(transport=httpx.ASGITransport(app=gateway), base_url="http://testserver") as client:
            monkeypatch.setattr(
                "mailcheck.web.gateway.httpx.AsyncClient",
                lambda **kwargs: http_client(transport=httpx.ASGITransport(app=worker), **kwargs),
            )
            path = "/api/v1/applicants/42/job-queue/changes"
            headers = {"X-OfferPath-Workspace": "legacy", "Authorization": "Bearer " + grant["secret"]}
            assert (await client.get(path)).status_code == 401
            assert (await client.get(path.replace("/42/", "/43/"), headers=headers)).status_code in (401, 404)
            assert (await client.get("/api/bootstrap", headers=headers)).status_code == 401
            response = await client.get(path, headers={**headers, "X-OfferPath-Auto-Bid-Device": "spoof"})
            assert response.status_code == 200, response.text

    asyncio.run(scenario())
    assert len(seen) == 1
    assert seen[0]["x-offerpath-auto-bid-device"] == grant["deviceId"]
    assert seen[0]["x-offerpath-auto-bid-account"] == "42"
    assert seen[0]["x-offerpath-auto-bid-bidder"] == "12"
    assert "authorization" not in seen[0]

def test_private_worker_requires_companion_context_in_addition_to_worker_secret():
    from fastapi.testclient import TestClient
    from mailcheck.web.app import create_app

    worker = create_app(worker_secret="the-private-worker-secret")
    client = TestClient(worker)
    path = "/api/v1/applicants/42/job-queue/changes"
    assert client.get(path).status_code == 403
    response = client.get(path, headers={"x-offerpath-worker": "the-private-worker-secret"})
    assert response.status_code == 401, response.text

def test_private_worker_ingest_manual_open_and_competing_device(tmp_path, monkeypatch):
    from contextlib import contextmanager
    from uuid import uuid4
    from fastapi.testclient import TestClient
    from mailcheck import auto_bid_queue, db, native_sourcing as sheets
    from mailcheck.web.app import create_app

    file = tmp_path / "workspace.sqlite"
    normal_session = db.session

    @contextmanager
    def local_session(*args, **kwargs):
        with normal_session(file) as conn:
            yield conn

    with local_session() as conn:
        account = db.add_account(conn, label="Example", email="example@example.test")
        conn.execute("INSERT INTO bidders(name,created_at) VALUES('Operator','2020-01-01')")
        conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,start_date,account_label)
                        VALUES(1,?,'2020-01-01','Example')""",(account,))
        conn.commit()
        book = sheets.create_book(conn, 1)
        tab = sheets.create_tab(conn, book, account, "Applications")
        generation = auto_bid_queue.credential_scope(conn, account, 1)
        auto_bid_queue.set_mode(conn, account, "pilot")

    monkeypatch.setattr(db, "session", local_session)
    worker = TestClient(create_app(worker_secret="worker-fixture"))
    base = f"/api/v1/applicants/{account}/job-queue"
    token = {"x-offerpath-worker": "worker-fixture"}
    companion = {**token, "x-offerpath-auto-bid-device": "test-one",
                 "x-offerpath-auto-bid-account": str(account), "x-offerpath-auto-bid-bidder": "1",
                 "x-offerpath-auto-bid-generation": generation}
    url = "https://jobs.ashbyhq.com/example-org/b74f87bc-59ad-49cf-a6c5-9361e3bbb19b/application"
    batch = {"batchId": str(uuid4()), "source": "jobright",
             "jobs": [{"clientItemId":"1", "company":"Example", "role":"Engineer", "applyUrl":url,
                       "applicationType":"one-page", "applicationVariant":"hosted"}]}
    response = worker.post(base+"/ingest", headers=companion, json=batch)
    assert response.status_code == 200, response.text
    item, = response.json()["accepted"]
    feed = worker.get(base+"/changes", headers=companion).json()
    assert feed["changes"][0]["applyUrl"] == url
    tab_url = f"/api/sourcing/tabs/{tab}"
    admin = {**token, "x-offerpath-auto-bid-operator":"admin:1"}
    snapshot = worker.get(tab_url,headers=admin).json()
    row_id, = snapshot["auto_bid_rows"]
    stamp = snapshot["row_created"][snapshot["row_ids"].index(row_id)]
    response = worker.post(tab_url+"/opened", headers=admin, json={
        "row_id":row_id, "job_created_at":stamp, "operationId":str(uuid4())})
    assert response.status_code == 200, response.text
    assert response.json()["applyUrl"] == url
    second = {**companion, "x-offerpath-auto-bid-device": "test-two"}
    response = worker.post(f"{base}/items/{item['queueItemId']}/claim", headers=second,
                           json={"operationId":str(uuid4()),"action":"claim","mode":"auto"})
    assert response.status_code == 409
    assert response.json()["code"] == "item_unavailable"

def test_private_worker_ingest_complex_docks_into_a_different_bidders_sheet(tmp_path, monkeypatch):
    from contextlib import contextmanager
    from uuid import uuid4
    from fastapi.testclient import TestClient
    from mailcheck import auto_bid_queue, db, native_sourcing as sheets
    from mailcheck.web.app import create_app

    file = tmp_path / "workspace.sqlite"
    normal_session = db.session

    @contextmanager
    def local_session(*args, **kwargs):
        with normal_session(file) as conn:
            yield conn

    with local_session() as conn:
        account = db.add_account(conn, label="Example", email="example@example.test")
        conn.execute("INSERT INTO bidders(name,created_at) VALUES('EW','2020-01-01')")
        conn.execute("INSERT INTO bidders(name,created_at) VALUES('Sam','2020-01-01')")
        conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,start_date,account_label)
                        VALUES(1,?,'2020-01-01','Example')""",(account,))
        conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,start_date,account_label)
                        VALUES(2,?,'2020-01-01','Example')""",(account,))
        conn.commit()
        book = sheets.create_book(conn, 2)
        tab = sheets.create_tab(conn, book, account, "Complex applications")
        generation = auto_bid_queue.credential_scope(conn, account, 2)

    monkeypatch.setattr(db, "session", local_session)
    worker = TestClient(create_app(worker_secret="worker-fixture"))
    base = f"/api/v1/applicants/{account}/job-queue"
    companion = {"x-offerpath-worker": "worker-fixture", "x-offerpath-auto-bid-device": "complex-device",
                 "x-offerpath-auto-bid-account": str(account), "x-offerpath-auto-bid-bidder": "2",
                 "x-offerpath-auto-bid-generation": generation}
    url = "https://careers.example.test/apply/complex-role"
    batch = {"batchId": str(uuid4()), "source": "jobright",
             "jobs": [{"clientItemId":"1", "company":"Example", "role":"Engineer", "applyUrl":url,
                       "applicationType":"complex", "applicationVariant":"hosted"}]}
    response = worker.post(base+"/ingest-complex", headers=companion, json=batch)
    assert response.status_code == 200, response.text
    item, = response.json()["accepted"]
    assert item["status"] == "submitted"
    tab_url = f"/api/sourcing/tabs/{tab}"
    admin = {"x-offerpath-worker": "worker-fixture", "x-offerpath-auto-bid-operator":"admin:1"}
    snapshot = worker.get(tab_url, headers=admin).json()
    assert any(cell["value"] == url for cell in snapshot["rows"][1])
