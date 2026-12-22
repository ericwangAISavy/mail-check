"""Bidder IP and location records."""
from unittest.mock import patch

import pytest  # noqa: F401

from mailcheck import bidder_visits as v, config, db
from mailcheck.web.app import create_app
from tests.web_client import TestClient, sign_in_bidder

CHROME = "Mozilla/5.0 (Windows NT 10.0) AppleWebKit/537.36 Chrome/130.0 Safari/537.36"


def test_location_is_taken_from_cloudflare_only_when_it_carried_the_request():
    headers = {"cf-connecting-ip": "203.0.113.7", "cf-ipcountry": "us", "cf-ipcity": "Austin", "cf-region": "Texas", "user-agent": CHROME}
    visit = v.describe("203.0.113.7", headers)
    assert (visit["ip"], visit["country"], visit["city"], visit["region"], visit["browser"]) == ("203.0.113.7", "US", "Austin", "Texas", "Chrome on Windows")
    direct = v.describe("198.51.100.1", headers)  # the headers describe someone else: not trusted
    assert (direct["country"], direct["city"]) == ("", "")
    assert v.describe("127.0.0.1", {})["local"] is True


def test_vpn_is_reported_only_when_it_can_be_checked(tmp_path):
    base = {"cf-connecting-ip": "203.0.113.7"}
    assert v.describe("203.0.113.7", {**base, "x-visitor-asn": "9009"})["vpn"] == "yes"
    place = v.place("203.0.113.7", {**base, "cf-ipcountry": "US", "x-visitor-asn": "9009"})
    assert (place["country"], place["vpn"]) == ("US", "yes")
    assert v.describe("203.0.113.7", {**base, "cf-ipcountry": "T1"})["vpn"] == "yes"
    assert v.describe("203.0.113.7", {**base, "x-visitor-asn": "29465"})["vpn"] == "no"
    assert v.describe("203.0.113.7", base)["vpn"] == ""                       # no network number: not checked
    assert v.describe("198.51.100.1", {**base, "x-visitor-asn": "29465"})["vpn"] == ""  # not via Cloudflare
    # A history file written before the VPN column gains it without losing rows.
    import sqlite3, time
    path = tmp_path / v.FILENAME
    old = sqlite3.connect(path)
    old.execute("""CREATE TABLE bidder_visits(workspace TEXT NOT NULL, bidder_id INTEGER NOT NULL, ip TEXT NOT NULL, browser TEXT NOT NULL,
        country TEXT NOT NULL, region TEXT NOT NULL, city TEXT NOT NULL, local INTEGER NOT NULL, first_seen REAL NOT NULL,
        last_seen REAL NOT NULL, sign_ins INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(workspace,bidder_id,ip,browser))""")
    old.execute("INSERT INTO bidder_visits VALUES('',1,'203.0.113.7','Chrome','NG','','',0,?,?,1)", (time.time(), time.time()))
    old.commit()
    old.close()
    assert v.visits(path, "", 1)[0]["vpn"] == ""
    v.record(path, "", 1, {**v.describe("203.0.113.7", {**base, "x-visitor-asn": "9009"}), "browser": "Chrome"})
    rows = v.visits(path, "", 1)
    assert len(rows) == 1 and rows[0]["vpn"] == "yes"


def test_latest_connection_per_bidder_flags_recent_travel(tmp_path):
    import time
    path = tmp_path / v.FILENAME
    now = time.time()
    def seen(who, ip, country, ago):
        v.record(path, "", who, {**v.describe(ip, {}), "country": country}, now=now - ago)
    seen(1, "203.0.113.1", "NG", 3600)
    seen(1, "203.0.113.2", "US", 60)
    seen(2, "203.0.113.3", "NG", 60)
    seen(3, "203.0.113.4", "GB", 30 * 86400)   # too old to flag
    seen(3, "203.0.113.5", "US", 60)
    rows = {row["bidder_id"]: row for row in v.latest(path, "")}
    assert (rows[1]["country"], rows[1]["recent_foreign"]) == ("US", ["NG"])
    assert rows[2]["country"] == "NG" and rows[3]["recent_foreign"] == []
    assert v.latest(path, "other") == []


def test_records_merge_by_address_and_keep_bidders_and_workspaces_apart(tmp_path):
    path = tmp_path / v.FILENAME
    visit = v.describe("203.0.113.7", {"user-agent": CHROME})
    now = __import__("time").time()
    v.record(path, "w1", 1, visit, sign_in=True, now=now - 100)
    v.record(path, "w1", 1, {**visit, "city": "Austin"}, now=now)
    rows = v.visits(path, "w1", 1)
    assert len(rows) == 1 and rows[0]["sign_ins"] == 1 and rows[0]["city"] == "Austin"
    assert v.visits(path, "w1", 2) == [] and v.visits(path, "w2", 1) == []


def test_a_bidder_sign_in_is_recorded_and_only_admins_can_read_it(tmp_path):
    path = tmp_path / "mail.db"
    conn = db.connect(path)
    conn.execute("INSERT INTO bidders(name,created_at) VALUES('Alex','2026-01-01')")
    conn.commit()
    conn.close()
    patches = [patch.object(config, "db_path", return_value=path), patch.object(config, "config_dir", return_value=tmp_path),
               patch.object(config, "config_path", return_value=tmp_path / "config.toml")]
    for item in patches:
        item.start()
    try:
        client = TestClient(create_app())
        try:
            sign_in_bidder(client, 1)
            assert client.get("/api/auth/bidders/1/visits").status_code == 403
            assert client.get("/api/auth/bidder-locations").status_code == 403
            mine = client.get("/api/auth/location", headers={"cf-ipcountry": "US"}).json()
            assert set(mine) == {"country", "region", "city", "local", "vpn"}  # No address or history.
            assert v.visits(tmp_path / v.FILENAME, "", 1)[0]["sign_ins"] >= 1
        finally:
            client.close()
        admin = TestClient(create_app())
        try:
            body = admin.get("/api/auth/bidders/1/visits").json()
            assert body["visits"][0]["ip"]
            assert admin.get("/api/auth/bidder-locations").json()["bidders"][0]["bidder_id"] == 1
        finally:
            admin.close()
    finally:
        for item in reversed(patches):
            item.stop()


from mailcheck.bidder_access import BidderAccess  # noqa: E402
from tests.test_bidder_viewer import bidder_login, worker_mock  # noqa: E402,F401
from tests.test_workspace_gateway import login, system  # noqa: E402,F401
from fastapi.testclient import TestClient as GatewayClient  # noqa: E402


def test_gateway_records_bidder_visits_for_their_workspace_admin_only(system, worker_mock):
    app, store, pool = system
    from contextlib import closing
    with GatewayClient(app) as admin, closing(GatewayClient(app)) as bidder:
        login(admin)
        # Enable the login directly; the HTTP route's cross-workspace name check is not under test.
        BidderAccess(store).configure(store.owner_token, 'legacy', 1, 'Dany', password='bidder-password-123')
        entry = admin.get('/api/auth/bidders').json()['bidders'][0]
        bidder_login(bidder, entry)
        assert bidder.get('/api/auth/bidders/1/visits').status_code == 403
        assert set(bidder.get('/api/auth/location').json()) == {'country', 'region', 'city', 'local', 'vpn'}
        rows = admin.get('/api/auth/bidders/1/visits').json()['visits']
        assert len(rows) == 1 and rows[0]['sign_ins'] == 1 and rows[0]['ip']
        assert admin.get('/api/auth/bidders/2/visits').json()['visits'] == []


def test_timeline_merges_slots_per_day_and_keeps_the_riskier_reading(tmp_path):
    from datetime import date, datetime, timezone
    path = tmp_path / v.FILENAME
    base = datetime(2026, 12, 3, 12, tzinfo=timezone.utc).timestamp()  # 6 AM Chicago
    def seen(offset, country, vpn="no"):
        v.record(path, "", 1, {**v.describe("203.0.113.7", {}), "country": country, "vpn": vpn}, now=base + offset)
    seen(0, "US")
    seen(600, "US")          # next slot: merged
    seen(1200, "NG")
    seen(1260, "US")         # same slot: the foreign reading stays
    seen(7200, "US", "yes")  # later, through a VPN
    result = v.timeline(path, "", date(2026, 12, 3))
    segments = result["bidders"][0]["segments"]
    assert [(s["country"], s["vpn"]) for s in segments] == [("US", "no"), ("NG", "no"), ("US", "yes")]
    assert segments[0]["end"] == "2026-12-03T12:20:00+00:00"
    assert result["start"] == "2026-12-03T06:00:00+00:00" and result["history_since"] == "2026-12-03"
    assert v.timeline(path, "", date(2026, 12, 4))["bidders"] == []
    v.forget(path, "", 1)
    assert v.timeline(path, "", date(2026, 12, 3))["bidders"] == []
