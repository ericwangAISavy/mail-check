import base64
import struct
import time
import uuid
import zlib
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from mailcheck import application_confirmation, auto_bid_queue, db, native_sourcing, payments
from mailcheck import dashboard_metrics, sourcing_activity, sourcing_verification, teams
from mailcheck.web.app import create_app
from tests.test_sourcing_fallbacks import records


def png():
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data))

    header = struct.pack(">IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    return base64.b64encode(b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", header)
                            + chunk(b"IDAT", zlib.compress(b"\x00\x01\x00\x00"))
                            + chunk(b"IEND", b"")).decode()


WEBP = "UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"


def chromium_webp():
    frame = base64.b64decode(WEBP)[12:]
    extended = b"WEBPVP8X" + struct.pack("<I", 10) + b"\x20" + bytes(9)
    extended += b"ICCP" + struct.pack("<I", 3) + b"icc\x00" + frame
    return base64.b64encode(b"RIFF" + struct.pack("<I", len(extended)) + extended).decode()


@pytest.mark.parametrize(("email_first", "completed_by_platform", "screenshot_only", "via_dialog"), [
    (True, False, False, False), (False, False, False, False), (False, True, False, True),
    (False, False, True, False), (False, False, True, True),
])
def test_one_admin_action_checks_and_approves_screenshot(
    records, tmp_path, monkeypatch, email_first, completed_by_platform, screenshot_only, via_dialog,
):
    conn, account, tab, job, receipt = records
    url = "https://job-boards.greenhouse.io/acme/jobs/12345"
    row = job("Acme", "Engineer", url, day=payments.today().isoformat())
    conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date)
        VALUES(1,?,'personal','2020-01-01')""", (account,))
    conn.commit()
    monkeypatch.setattr(application_confirmation, "enrolled", lambda aid: aid == account)
    original_session = db.session

    @contextmanager
    def local_session(*args, **kwargs):
        with original_session(tmp_path / "mail.db") as session:
            yield session

    monkeypatch.setattr(db, "session", local_session)
    client = TestClient(create_app(worker_secret="test-worker"))
    admin = {"x-offerpath-worker": "test-worker", "x-offerpath-auto-bid-operator": "admin:7"}
    bidder = {**admin, "x-offerpath-viewer": "bidder", "x-offerpath-bidder": "1"}
    sheet_path = f"/api/sourcing/tabs/{tab}"
    browser_path = f"/api/browser-confirmation/tabs/{tab}"
    queue_path = f"/api/browser-confirmation/todo?tab_id={tab}"
    assert client.get(queue_path + "&limit=251", headers=bidder).status_code == 422
    counts_path = "/api/browser-confirmation/review-counts"
    book_id = conn.execute("SELECT book_id FROM native_tabs WHERE id=?", (tab,)).fetchone()[0]
    assert client.get(counts_path, headers=bidder).status_code == 403
    assert client.get(counts_path, headers=admin).json()["total"] == 0
    if email_first:
        receipt("Acme", "Engineer", f"Your application was received. {url}")
    snapshot = client.get(sheet_path, headers=bidder).json()
    index = snapshot["row_ids"].index(row)
    check_index = next(i for i, c in enumerate(snapshot["columns"]) if c["kind"] == "check")
    unvisited, = client.get(queue_path + "&limit=75", headers=bidder).json()["jobs"]
    assert unvisited["row_id"] == row and not unvisited["opened"]
    assert client.post(browser_path + "/launch", headers=bidder, json={
        "row_id": row, "job_created_at": unvisited["created"], "link_version": unvisited["version"] + 1,
    }).status_code == 409
    response = client.post(browser_path + "/launch", headers=bidder, json={
        "row_id": row, "job_created_at": unvisited["created"], "link_version": unvisited["version"],
    })
    assert response.status_code == 200, response.text
    visited, = client.get(queue_path, headers=bidder).json()["jobs"]
    assert visited["opened"]
    assert row in client.get(sheet_path, headers=bidder).json()["opened_row_ids"]
    context = response.json()
    attempt = f"/api/browser-confirmation/attempts/{context['attempt']}"
    operation = str(uuid.uuid4())
    capture_page = url if email_first else "https://accounts.acme.example/create"
    encoded = png() if email_first else chromium_webp()
    upload = {"grant": context["grant"], "image": encoded, "operation": operation, "page": capture_page}
    assert client.post(attempt + "/upload", headers=bidder, json={**upload, "page":url + "0"}).status_code == 422
    for _ in range(2):
        assert client.post(attempt + "/upload", headers=bidder, json=upload).json() == {"decision":"pending"}
    assert client.get(counts_path, headers=admin).json() == {
        "total": 1, "books": {str(book_id): 1}, "tabs": {str(tab): 1},
    }
    status = client.get(sheet_path, headers=admin).json()
    assert status["screenshot_rows"][row]["decision"] == "pending"
    assert status["rows"][index][check_index]["value"] != "true"
    if screenshot_only:
        bidder_stats, = payments.report(conn, read_only=True, include_workload=True)["bidders"]
        assert sum(bidder_stats["checked_daily"]) == 0
        assert sum(bidder_stats["workload_checked_daily"]) == 0
        assert bidder_stats["workload_todo"] == 1
        assert teams.member_week_activity(tmp_path / "mail.db", payments.monday(payments.today()))["applications_total"] == 0
    reviews_path = "/api/browser-confirmation/reviews"
    assert client.get(reviews_path, headers=bidder).status_code == 403
    queue = client.get(reviews_path, headers=admin).json()
    assert queue["total"] == client.get(counts_path, headers=admin).json()["total"] == 1
    waiting, = queue["items"]
    assert (waiting["id"], waiting["tab_id"], waiting["row_id"], waiting["company"], waiting["role"], waiting["account"]) == (
        uuid.UUID(operation).hex, tab, row, "Acme", "Engineer", "personal")
    person, = queue["bidders"]
    assert person["name"] == "Current" and person["waiting"] == 1 and person["oldest"] == waiting["received_at"]
    private = client.get(reviews_path + "?details=false", headers=admin).json()
    assert set(private["items"][0]) == {"id", "tab_id", "bidder_id", "received_at"} and private["bidders"][0]["name"] == ""
    image_path = browser_path + "/evidence/" + operation
    assert client.get(image_path + "?image=true", headers=bidder).status_code == 403
    image = client.get(image_path + "?image=true", headers=admin)
    assert image.content == base64.b64decode(encoded if email_first else WEBP)
    assert image.headers["content-type"] == ("image/png" if email_first else "image/webp")
    if not email_first and not screenshot_only:
        if completed_by_platform:
            receipt("Acme", "Engineer", f"Your application was received. {url}",
                    stamp=payments.today().isoformat() + "T18:00:00+00:00")
        else:
            receipt("Acme", "Engineer", f"Your application was received. {url}")
    evidence = client.get(image_path, headers=admin).json()
    assert evidence["mail_matches"] == (0 if screenshot_only else 1)
    assert evidence["capture_page"] == capture_page
    assert evidence["manual_match"] is not email_first
    check_change = {
        "row_id":row, "column_id":status["columns"][check_index]["id"],
        "expected_version":status["rows"][index][check_index]["version"],
        "value":"true",
    }
    assert client.post(image_path + "/accept", headers=bidder).status_code == 403
    if completed_by_platform:
        waiting_url = "https://job-boards.greenhouse.io/other/jobs/98765"
        waiting_row = job("Other", "Engineer", waiting_url, day=payments.today().isoformat())
        waiting_job = next(job for job in client.get(queue_path, headers=bidder).json()["jobs"] if job["row_id"] == waiting_row)
        waiting_attempt = client.post(browser_path + "/launch", headers=bidder, json={
            "row_id": waiting_row, "job_created_at": waiting_job["created"], "link_version": waiting_job["version"],
        }).json()
        assert client.post(f"/api/browser-confirmation/attempts/{waiting_attempt['attempt']}/upload", headers=bidder, json={
            "grant": waiting_attempt["grant"], "image": png(), "operation": str(uuid.uuid4()), "page": waiting_url,
        }).json() == {"decision": "pending"}
        assert client.get(counts_path, headers=admin).json() == {
            "total": 2, "books": {str(book_id): 2}, "tabs": {str(tab): 2},
        }
        sourcing_verification.verify_all(conn, sample=False)
        assert application_confirmation.row_checked(conn, tab, row)
        assert not application_confirmation.pending_row(conn, tab, row)
        assert client.get(counts_path, headers=admin).json() == {
            "total": 1, "books": {str(book_id): 1}, "tabs": {str(tab): 1},
        }
        screenshots = client.get(sheet_path, headers=admin).json()["screenshot_rows"]
        assert screenshots[row]["decision"] == "on_file"
        assert screenshots[waiting_row]["decision"] == "pending"
        assert client.get(image_path + "?image=true", headers=admin).content == base64.b64decode(WEBP)
        assert client.post(attempt + "/upload", headers=bidder, json=upload).json() == {"decision":"pending"}
        assert client.post(attempt + "/upload", headers=bidder, json={**upload, "operation":str(uuid.uuid4())}).json() == {
            "decision":"ready", "completed":True,
        }
        assert client.post(image_path + "/accept", headers=admin).json() == {"ok":True}
        assert client.post(image_path + "/reject", headers=admin).json() == {"ok":True}
        assert conn.execute("SELECT decision FROM browser_evidence WHERE id=?", (uuid.UUID(operation).hex,)).fetchone()[0] == "pending"
        assert list(application_confirmation.approved_checked_applications(conn)) == []
        return
    assert client.post(sheet_path + "/save", headers=admin,
                       json={"operation":str(uuid.uuid4()), "changes":[check_change]}).status_code == 409
    if via_dialog:
        assert client.post(image_path + "/accept", headers=admin).json() == {"ok": True}
        checked = client.get(sheet_path, headers=admin)
    else:
        checked = client.post(sheet_path + "/save", headers=admin, json={"operation":str(uuid.uuid4()), "changes":[
            {**check_change, "screenshot_evidence_id":operation},
        ]})
    assert checked.status_code == 200, checked.text
    assert checked.json()["screenshot_rows"][row]["decision"] == "accepted"
    assert client.post(image_path + "/accept", headers=admin).json() == {"ok": True}
    assert client.get(counts_path, headers=admin).json() == {"total": 0, "books": {}, "tabs": {}}
    done = client.get(reviews_path, headers=admin).json()
    assert done["items"] == [] and [(p["waiting"], p["approved_today"]) for p in done["bidders"]] == [(0, 1)]
    assert client.post(attempt + "/status", headers=bidder, json={"grant":context["grant"]}).json() == {
        "decision":"accepted", "completed":True,
    }
    assert checked.json()["rows"][index][check_index]["value"] == "true"
    assert checked.json()["screenshot_shadow"] == {"email":int(not screenshot_only), "screenshot_only":int(screenshot_only), "confirmed":1}
    if screenshot_only:
        today_index = payments.today().weekday()
        bidder_stats, = payments.report(conn, read_only=True, include_workload=True)["bidders"]
        assert bidder_stats["checked_daily"][today_index] == 1
        assert bidder_stats["verified_daily"][today_index] == 1
        assert bidder_stats["payroll_application_count"] == 1
        assert bidder_stats["allocated_email_daily"][today_index] == 0
        assert bidder_stats["workload_checked_daily"][today_index] == 1
        assert bidder_stats["workload_todo"] == 0
        assert bidder_stats["application_total"] == 0
        graph = sourcing_activity.report(conn)["workday"]
        assert payments.checked_today(conn, bidder_id=1) == graph["workload_totals"]["1"] == 1
        assert sum(p["counts"]["1"] for p in graph["checked_intervals"]) == 1
        assert graph["untimed_checks"]["1"] == 0
        week = payments.monday(payments.today())
        team_progress = teams.member_week_activity(tmp_path / "mail.db", week)
        assert list(team_progress["daily"].values()) == bidder_stats["workload_checked_daily"]
        assert team_progress["applications"] == [{"date": payments.today().isoformat(), "status": "applied"}]
        assert dashboard_metrics.report(conn)["summaries"]["applications"]["current"] == team_progress["applications_total"] == 1
        monkeypatch.setattr(application_confirmation, "enrolled", lambda _: False)
        receipt("Acme", "Engineer", f"Your application was received. {url}",
                stamp=payments.today().isoformat() + "T18:00:00+00:00")
        after_email, = payments.report(conn, read_only=True, include_workload=True)["bidders"]
        assert sum(after_email["checked_daily"]) == 1
        assert sum(after_email["workload_checked_daily"]) == 1
        assert after_email["application_total"] == 1
        assert after_email["payroll_application_count"] == 1
        assert sourcing_activity.report(conn)["workday"]["workload_totals"]["1"] == 1
        assert teams.member_week_activity(tmp_path / "mail.db", week) == team_progress
        assert dashboard_metrics.report(conn)["summaries"]["applications"]["current"] == 1
        next_week = week + timedelta(days=7)
        receipt("Acme", "Engineer", f"Confirmation for your application. {url}",
                stamp=next_week.isoformat() + "T18:00:00+00:00")
        unassigned = db.add_account(conn, label="Direct", email="direct@example.test")
        receipt("Acme", "Engineer", account_id=unassigned, stamp=next_week.isoformat() + "T18:00:00+00:00")
        following_as_of = datetime.combine(next_week, datetime.min.time(), timezone.utc) + timedelta(hours=23)
        combined = teams.member_week_activity(tmp_path / "mail.db", next_week, history_weeks=1, as_of=following_as_of)
        assert combined["applications_total"] == 1
        assert combined["history"][0]["daily"] == list(team_progress["daily"].values())
    assert client.get(queue_path, headers=bidder).json()["jobs"] == []
    assert conn.execute("SELECT COUNT(*) FROM browser_applications").fetchone()[0] == 1
    assert conn.execute("SELECT COUNT(*) FROM browser_evidence").fetchone()[0] == 1
    if screenshot_only and via_dialog:
        from mailcheck import link_history

        now = time.time()
        conn.execute('UPDATE native_rows SET created_at=? WHERE id=?',
                     (now - native_sourcing.LINK_RETENTION_SECONDS - 1, row))
        conn.commit()
        assert link_history.expire_links(conn, now) == 1
        proof, = application_confirmation.approved_checked_applications(conn)
        assert proof['original_url'] is None
        assert proof['posting_reference'] == '12345'
        assert not application_confirmation.has_current_evidence(conn, proof['id'], now)
        assert teams.member_week_activity(tmp_path / 'mail.db', next_week, history_weeks=1, as_of=following_as_of) == combined


def test_png_rejects_untrusted_image_data():
    with pytest.raises(ValueError, match="PNG"):
        application_confirmation.clean_image(base64.b64encode(b"<svg/>").decode())


def test_webp_strips_chromium_color_profile_and_rejects_unsupported_frames():
    valid = base64.b64decode(WEBP)
    assert application_confirmation.clean_image(WEBP) == valid
    assert application_confirmation.clean_image(chromium_webp()) == valid
    extended = base64.b64decode(chromium_webp())
    for image in (valid[:12] + b"VP8X" + valid[16:], valid[:26] + b"\xff\x3f" * 2 + valid[30:],
                  valid + b"tail", valid[:-1], extended[:20] + b"\x22" + extended[21:],
                  extended[:24] + b"\x01" + extended[25:]):
        with pytest.raises(ValueError, match="static WebP"):
            application_confirmation.clean_image(base64.b64encode(image).decode())


def test_workday_job_can_send_a_screenshot_without_pilot_enrollment(records, monkeypatch):
    conn, account, tab_id, job, _ = records
    host = "fico.wd1.myworkdayjobs.com"
    path = "/External/job/United-States/Principal-Engineer_R12345"
    url = f"https://{host}{path}?tracking=value#start"
    row = job("FICO", "Principal Engineer", url, day=payments.today().isoformat())
    conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date)
        VALUES(1,?,'personal','2020-01-01')""", (account,))
    conn.execute("INSERT INTO bidders(id,name,created_at) VALUES(2,'Other bidder','2026-11-01')")
    conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date)
        VALUES(2,?,'personal','2020-01-01')""", (account,))
    conn.commit()
    tab = native_sourcing.owned(conn, tab_id, {"role":"bidder", "bidder_id":1})
    item, = application_confirmation.todo(conn, 1, tab_id)["jobs"]
    assert item["row_id"] == row and item["can_open"] and not item["opened"]
    assert item["display_link"] == host + path
    monkeypatch.setattr(application_confirmation, "enrolled", lambda _: False)
    assert native_sourcing.snapshot(conn, tab)["screenshot_review"]
    attempt = application_confirmation.launch(conn, tab, row, item["created"], 1)
    assert row in native_sourcing.opened_rows(conn, tab)
    assert attempt["manual_match"] and attempt["url"] == url
    with pytest.raises(LookupError):
        application_confirmation.scoped_attempt(conn, attempt["attempt"], 2, attempt["grant"])
    capture_page = f"https://{host}/External/login"
    assert application_confirmation.upload(conn, attempt["attempt"], 1, attempt["grant"], uuid.uuid4().hex,
        png(), capture_page) == {"decision":"pending"}
    assert application_confirmation.todo(conn, 1, tab_id)["jobs"][0]["decision"] == "pending"
    conn.execute("DELETE FROM bidder_assignments WHERE bidder_id=1 AND account_id=?", (account,))
    conn.commit()
    with pytest.raises(auto_bid_queue.QueueError, match="assignment_inactive"):
        application_confirmation.scoped_attempt(conn, attempt["attempt"], 1, attempt["grant"])


@pytest.mark.parametrize("expired", [False, True])
def test_unavailable_evidence_allows_recapture(records, monkeypatch, expired):
    conn, account, tab_id, job, _ = records
    url = "https://job-boards.greenhouse.io/acme/jobs/12345"
    row = job("Acme", "Engineer", url, day=payments.today().isoformat())
    conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date)
        VALUES(1,?,'personal','2020-01-01')""", (account,))
    conn.commit()
    monkeypatch.setattr(application_confirmation, "enrolled", lambda aid: aid == account)
    tab = native_sourcing.owned(conn, tab_id, {"role":"bidder", "bidder_id":1})
    item, = application_confirmation.todo(conn, 1, tab_id)["jobs"]
    attempt = application_confirmation.launch(conn, tab, row, item["created"], 1)
    operation = uuid.uuid4().hex
    args = (conn, attempt["attempt"], 1, attempt["grant"])
    assert application_confirmation.upload(*args, operation, png(), url) == {"decision":"pending"}
    assert application_confirmation.pending_row(conn, tab_id, row)
    assert application_confirmation.pending_review_counts(conn)["total"] == 1
    if expired:
        conn.execute("UPDATE browser_evidence SET received_at=received_at-? WHERE id=?",
                     (application_confirmation.IMAGE_TTL + 1, operation))
    else:
        conn.execute("UPDATE browser_evidence SET decision='rejected' WHERE id=?", (operation,))
    conn.commit()
    assert not application_confirmation.pending_row(conn, tab_id, row)
    assert application_confirmation.pending_review_counts(conn)["total"] == 0
    assert application_confirmation.todo(conn, 1, tab_id)["jobs"][0]["decision"] == "rejected"
    assert application_confirmation.upload(*args, operation, png(), url) == {"decision":"rejected"}
    with pytest.raises(FileExistsError, match="Capture a new screenshot"):
        application_confirmation.upload(*args, uuid.uuid4().hex, png(), url)
    replacement = application_confirmation.launch(conn, tab, row, item["created"], 1)
    assert replacement["attempt"] != attempt["attempt"]
    assert application_confirmation.upload(conn, replacement["attempt"], 1, replacement["grant"],
        uuid.uuid4().hex, png(), url) == {"decision":"pending"}
