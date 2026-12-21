import json
import random
import time

import pytest
from fastapi.testclient import TestClient

from job_discovery.api import create_app
from job_discovery.identity import Identity
from job_discovery.providers import Posting, Snapshot
from job_discovery.sync import apply_snapshot, claim_due_boards

from .conftest import ADMIN, OTHER_ADMIN, OTHER_WORKSPACE, SECRET, signed_headers

BIDDER = Identity("ws1", "bidder:5", "bidder")
PLAIN_ADMIN = Identity("ws1", "admin:3", "admin")


class Api:
    def __init__(self, client):
        self.client = client

    def call(self, method, path, identity=ADMIN, **kwargs):
        full = "/api/v1/discovery" + path
        return self.client.request(method, full, headers=signed_headers(method, full.split("?")[0], identity), **kwargs)

    def ok(self, method, path, identity=ADMIN, **kwargs):
        response = self.call(method, path, identity, **kwargs)
        assert response.status_code == 200, response.text
        return response.json()

    def search(self, identity=ADMIN, **filters):
        return self.ok("POST", "/jobs/search", identity, json=filters)


@pytest.fixture
def api(settings):
    with TestClient(create_app(settings)) as client:
        yield Api(client)


def post(pid, title, **extra):
    return Posting(external_id=str(pid), title=title, company="Acme", job_url=f"https://job-boards.greenhouse.io/acme/jobs/{pid}",
                   apply_url=f"https://job-boards.greenhouse.io/acme/jobs/{pid}", **extra)


def seed(conn, settings, postings, now, board="acme"):
    conn.execute("UPDATE boards SET next_sync_at=0 WHERE board_id=?", (board,))
    boards = [b for b in claim_due_boards(conn, "w", now, 10, settings) if b["board_id"] == board]
    stats = apply_snapshot(conn, boards[0], "w", Snapshot(postings, True), now, settings, rng=random.Random(0))
    conn.execute("UPDATE boards SET lease_owner=NULL, lease_expires_at=NULL")
    return stats


def test_requests_need_a_valid_gateway_signature(api, settings):
    path = "/api/v1/discovery/coverage"
    assert api.client.get(path).status_code == 401
    assert api.client.get(path, headers=signed_headers("GET", path, secret="wrong")).status_code == 401
    assert api.client.get(path, headers=signed_headers("GET", path, ts=time.time() - 3600)).status_code == 401
    # a signature for one path cannot be replayed on another
    assert api.client.get(path, headers=signed_headers("GET", "/api/v1/discovery/boards")).status_code == 401
    forged = signed_headers("GET", path)
    forged["X-Discovery-User"] = "admin:2"
    assert api.client.get(path, headers=forged).status_code == 401
    assert api.client.get(path, headers=signed_headers("GET", path)).status_code == 200


def test_health_endpoints(api):
    assert api.client.get("/health/live").json()["status"] == "live"
    ready = api.client.get("/health/ready").json()
    assert ready["status"] == "ready" and ready["database"] == "ok" and ready["configured"] is True


def test_registry_manual_import_and_roles(api, conn):
    assert api.ok("POST", "/boards", json={"url": "https://boards.greenhouse.io/acme/jobs/1"})["added"] is True
    assert api.ok("POST", "/boards", json={"provider": "ashby", "board_id": "Notion", "company_name": "Notion"})["added"] is True
    assert api.call("POST", "/boards", json={"url": "https://jobs.lever.co/acme"}).status_code == 422
    assert api.call("POST", "/boards", json={"provider": "ashby", "board_id": "../x"}).status_code == 422
    report = api.ok("POST", "/boards/import", json={"text": "https://jobs.ashbyhq.com/Notion\nhttps://jobs.ashbyhq.com/Linear\nfoo", "format": "text"})
    assert (report["added"], report["already_tracked"], report["invalid"]) == (1, 1, 1)
    csv_report = api.ok("POST", "/boards/import", json={"text": "name,url\nRamp,https://jobs.ashbyhq.com/ramp\n", "format": "csv"})
    assert csv_report["added"] == 1
    boards = api.ok("GET", "/boards")["items"]
    assert {b["board_id"] for b in boards} == {"acme", "Notion", "Linear", "ramp"}
    assert all(b["health"] == "pending" for b in boards)
    # only the owner gets in: other admins and bidders are refused, reads included
    for who in (PLAIN_ADMIN, BIDDER):
        assert api.call("GET", "/boards", who).status_code == 403
        assert api.call("POST", "/jobs/search", who, json={}).status_code == 403
        assert api.call("GET", "/saved-searches", who).status_code == 403
    assert api.call("POST", "/boards", BIDDER, json={"url": "https://jobs.ashbyhq.com/x"}).status_code == 403
    assert api.call("DELETE", f"/boards/{boards[0]['id']}", BIDDER).status_code == 403
    # other workspaces see nothing
    assert api.ok("GET", "/boards", OTHER_WORKSPACE)["items"] == []
    assert api.call("DELETE", f"/boards/{boards[0]['id']}", OTHER_WORKSPACE).status_code == 404
    assert api.ok("POST", f"/boards/{boards[0]['id']}/sync")["result"] == "queued"


def test_search_filters_sort_and_pagination(api, conn, settings):
    api.ok("POST", "/boards", json={"url": "https://boards.greenhouse.io/acme"})
    now = time.time()
    seed(conn, settings, [post(1, "Backend Engineer", location="Remote - US", workplace="remote", published_at=now - 86400 * 20)], now - 86400 * 10)
    seed(conn, settings, [
        post(1, "Backend Engineer", location="Remote - US", workplace="remote", published_at=now - 86400 * 20),
        post(2, "Frontend Engineer", location="New York, NY", workplace="onsite", employment_type="full_time", published_at=now - 3600),
        post(3, "Engineering Intern", location="Remote", workplace="remote", employment_type="internship", published_at=now - 7200),
        post(4, "Internal Tools Engineer", location="London", workplace="hybrid"),
    ], now - 600)
    titles = lambda result: [item["title"] for item in result["items"]]

    search = api.search()
    assert search["total"] == 4
    assert set(titles(api.search(include=["engineer"], exclude=["intern"]))) == {"Backend Engineer", "Frontend Engineer", "Internal Tools Engineer"}
    assert titles(api.search(locations=["new york"])) == ["Frontend Engineer"]
    assert set(titles(api.search(workplace=["remote"]))) == {"Backend Engineer", "Engineering Intern"}
    assert titles(api.search(employment=["internship"])) == ["Engineering Intern"]
    # published range: jobs with no publication date are excluded, Greenhouse updated_at is never used
    assert set(titles(api.search(range="24h", time_field="published"))) == {"Frontend Engineer", "Engineering Intern"}
    # discovered range: initial imports are not "discovered"
    assert set(titles(api.search(range="24h", time_field="discovered"))) == {"Frontend Engineer", "Engineering Intern", "Internal Tools Engineer"}
    assert titles(api.search(sort="title"))[0] == "Backend Engineer"
    assert titles(api.search(sort="newest"))[0] == "Frontend Engineer"

    first = api.search(page_size=10, sort="title")
    assert first["as_of"] <= time.time()
    # a new job discovered after as_of does not shift the page under the user
    seed(conn, settings, [post(i, t) for i, t in [(1, "Backend Engineer"), (2, "Frontend Engineer"), (3, "Engineering Intern"),
                                                  (4, "Internal Tools Engineer"), (5, "AAA Engineer")]], time.time() + 1)
    again = api.search(page_size=10, sort="title", as_of=first["as_of"])
    assert titles(again) == titles(first)
    new = api.ok("POST", "/jobs/new-count", json={"new_since": first["as_of"]})
    assert new["count"] == 1
    assert api.ok("POST", "/jobs/new-count", json={"new_since": first["as_of"], "include": ["intern"]})["count"] == 0
    assert api.call("POST", "/jobs/search", json={"page_size": 1000}).status_code == 422


def test_user_state_is_isolated_per_user_and_workspace(api, conn, settings):
    api.ok("POST", "/boards", json={"url": "https://boards.greenhouse.io/acme"})
    seed(conn, settings, [post(1, "Engineer A"), post(2, "Engineer B"), post(3, "Engineer C")], time.time() - 60)
    ids = {item["title"]: item["id"] for item in api.search()["items"]}
    api.ok("PUT", f"/jobs/{ids['Engineer A']}/state", json={"dismissed": True})
    api.ok("PUT", f"/jobs/{ids['Engineer B']}/state", json={"saved": True, "viewed": True})
    api.ok("PUT", f"/jobs/{ids['Engineer C']}/state", json={"applied": True})
    mine = api.search()
    assert [i["title"] for i in mine["items"]] == ["Engineer B"]
    assert mine["items"][0]["state"]["saved"] and mine["items"][0]["state"]["viewed"]
    assert [i["title"] for i in api.search(only_saved=True)["items"]] == ["Engineer B"]
    assert api.search(hide_dismissed=False, hide_applied=False)["total"] == 3
    # another admin in the same workspace has their own state
    theirs = api.search(OTHER_ADMIN)
    assert theirs["total"] == 3 and not any(i["state"]["saved"] for i in theirs["items"])
    # a client-supplied user id is ignored; identity comes only from the signed headers
    api.ok("PUT", f"/jobs/{ids['Engineer A']}/state?user_key=admin:2", json={"saved": True, "user_key": "admin:2"})
    assert not any(i["state"]["saved"] for i in api.search(OTHER_ADMIN)["items"])
    # another workspace cannot see or change these jobs
    assert api.search(OTHER_WORKSPACE)["total"] == 0
    assert api.call("GET", f"/jobs/{ids['Engineer A']}", OTHER_WORKSPACE).status_code == 404
    assert api.call("PUT", f"/jobs/{ids['Engineer A']}/state", OTHER_WORKSPACE, json={"saved": True}).status_code == 404
    # unsetting works
    api.ok("PUT", f"/jobs/{ids['Engineer A']}/state", json={"dismissed": False})
    assert api.search()["total"] == 2


def test_job_details_and_closed_jobs(api, conn, settings):
    api.ok("POST", "/boards", json={"url": "https://boards.greenhouse.io/acme"})
    seed(conn, settings, [post(1, "Engineer", description_html="<p>Role</p>"), post(2, "Designer")], 1000)
    for now in (2000, 3000):
        seed(conn, settings, [post(1, "Engineer", description_html="<p>Role</p>")], now)
    assert [i["title"] for i in api.search()["items"]] == ["Engineer"]
    closed = api.search(hide_closed=False)
    assert {i["title"]: i["status"] for i in closed["items"]} == {"Engineer": "open", "Designer": "closed"}
    engineer = next(i for i in closed["items"] if i["title"] == "Engineer")
    detail = api.ok("GET", f"/jobs/{engineer['id']}")
    assert detail["description_html"] and detail["apply_url"].startswith("https://")


def test_bootstrap_registers_boards_and_hides_applied_jobs(api, conn, settings):
    report = api.ok("POST", "/bootstrap", json={"urls": [
        "https://boards.greenhouse.io/acme/jobs/1", "https://boards.greenhouse.io/acme/jobs/2",
        "https://www.linkedin.com/jobs/view/9", "https://jobs.lever.co/x/abc", "garbage"]})
    assert (report["seen"], report["supported"], report["unsupported"], report["invalid"], report["added"]) == (5, 2, 2, 1, 1)
    seed(conn, settings, [post(1, "Engineer A"), post(2, "Engineer B"), post(3, "Engineer C")], time.time() - 60)
    assert [i["title"] for i in api.search()["items"]] == ["Engineer C"]
    every = api.search(hide_applied=False)["items"]
    assert {i["title"]: i["state"]["applied_source"] for i in every} == {"Engineer A": "offerpath", "Engineer B": "offerpath", "Engineer C": None}
    coverage = api.ok("GET", "/coverage")
    assert coverage["bootstrap"]["unsupported_urls"] == 2 and coverage["boards"] == 1 and coverage["open_jobs"] == 3
    assert api.ok("GET", "/coverage", OTHER_WORKSPACE)["bootstrap"] is None


def test_saved_searches_keep_relative_ranges_and_are_private(api):
    saved = api.ok("POST", "/saved-searches", json={"name": "Remote backend", "filters": {"include": ["backend"], "range": "7d", "workplace": ["remote"]}})
    assert saved["filters"]["range"] == "7d" and saved["filters"]["since"] is None
    assert api.call("POST", "/saved-searches", json={"name": "Remote backend", "filters": {}}).status_code == 422
    updated = api.ok("PUT", f"/saved-searches/{saved['id']}", json={"name": "Remote backend", "filters": {"range": "24h"}})
    assert updated["filters"]["range"] == "24h"
    assert api.ok("GET", "/saved-searches", OTHER_ADMIN)["items"] == []
    assert api.call("DELETE", f"/saved-searches/{saved['id']}", OTHER_ADMIN).status_code == 404
    assert api.call("PUT", f"/saved-searches/{saved['id']}", OTHER_ADMIN, json={"name": "x", "filters": {}}).status_code == 404
    assert api.ok("DELETE", f"/saved-searches/{saved['id']}")["removed"]
    assert api.ok("GET", "/saved-searches")["items"] == []
