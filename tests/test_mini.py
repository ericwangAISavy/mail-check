"""OfferPath Mini reads the same numbers the main app shows, and changes nothing."""
import sqlite3
from datetime import datetime, timedelta, timezone
from unittest import TestCase
from tests import test_frontend_api as fixtures
from tests.web_client import sign_in_bidder
from mailcheck import db, mini, payments
from mailcheck.models import NormalizedMessage, Classification


def stamp(moment):
    return moment.astimezone(timezone.utc).isoformat()


class MiniTests(TestCase):
    def setUp(self):
        fixtures.FrontendApiTests.setUp(self)
        self.now = datetime(2026, 12, 20, 18, 0, tzinfo=timezone.utc)

    def message(self, uid, category, received, subject="Hello"):
        pk = db.upsert_message(self.conn, NormalizedMessage(
            account_id=self.account_id, account_label="personal", message_id=f"<{uid}@test>", uid=uid,
            folder="Inbox", from_addr="hr@example.test", from_name="HR", subject=subject, body="private body",
            date_utc=received))
        db.save_classification(self.conn, pk, Classification(category=category), "test", "1")
        self.conn.commit()
        return pk

    def event(self, start, *, status="Scheduled", end=None, url=None, company="Acme"):
        self.conn.execute(
            """INSERT INTO interview_events(company,role,stage,status,start_at,end_at,meeting_url,meeting_platform,
               participants,interviewers,manual_fields,needs_review,extraction_rank,sequence,confidence,created_at,updated_at)
               VALUES(?,?,?,?,?,?,?,?,?,?,?,0,2,0,1,?,?)""",
            (company, "Engineer", "Phone Screen", status, stamp(start), stamp(end) if end else None, url,
             "Zoom" if url else None, "[]", "[]", "[]", stamp(self.now), stamp(self.now)))
        event_id = self.conn.execute("SELECT max(id) FROM interview_events").fetchone()[0]
        account = self.conn.execute("SELECT id FROM accounts").fetchone()[0]
        self.conn.execute(
            "INSERT INTO interview_sources(event_id,account_id,external_message_id) VALUES(?,?,?)",
            (event_id, account, f"graph-event:{event_id}"))
        self.conn.commit()
        return event_id

    def test_empty_workspace_reports_real_zeros(self):
        data = mini.summary(self.conn, now=self.now)
        self.assertEqual(data["applications"]["today"], 0)
        self.assertEqual(data["priority"]["total"], 0)
        self.assertEqual(data["interviews"], [])

    def test_backlog_is_not_a_new_emergency(self):
        for index in range(5):
            self.message(f"old{index}", "interview_invite", self.now - timedelta(days=10))
        self.message("fresh", "offer", self.now - timedelta(hours=2))
        data = mini.summary(self.conn, now=self.now)["priority"]
        self.assertEqual(data["total"], 6)
        self.assertEqual(data["recent"], 1)
        self.assertEqual(data["urgent"], 1)

    def test_new_counts_queue_mail_after_what_triage_last_showed_like_the_sidebar_badge(self):
        seen = self.message("before", "interview_invite", self.now - timedelta(hours=3))
        self.message("after1", "offer", self.now - timedelta(hours=1))
        self.message("after2", "recruiter_outreach", self.now - timedelta(minutes=5))
        self.message("ordinary", "job_alert", self.now - timedelta(minutes=4))
        self.assertIsNone(mini.summary(self.conn, now=self.now)["priority"]["new"])
        self.assertEqual(mini.summary(self.conn, now=self.now, seen=seen)["priority"]["new"], 2)
        reply = self.client.get(f"/api/mini/summary?seen={seen}").json()["priority"]["new"]
        self.assertEqual(reply, self.client.get(f"/api/queue-counts?seen={seen}").json()["new"])

    def test_screenshot_reviews_match_job_sourcing(self):
        reviews = mini.summary(self.conn, now=self.now)["reviews"]["screenshots"]
        try:
            from mailcheck import application_confirmation
            expected = application_confirmation.pending_review_counts(self.conn)["total"]
        except (ImportError, sqlite3.OperationalError):
            expected = None  # this build or database has no screenshot review
        self.assertEqual(reviews, expected)

    def test_mail_without_a_date_does_not_break_the_summary(self):
        # Real mailboxes contain messages with no Date header; they fall back to when they were classified.
        self.message("undated", "offer", None)
        data = mini.summary(self.conn, now=datetime.now(timezone.utc), subjects=True)["priority"]
        self.assertEqual(data["total"], 1)
        self.assertEqual(data["recent"], 1)

    def test_reading_status_does_not_touch_mail(self):
        pk = self.message("m1", "offer", self.now - timedelta(hours=1))
        before = dict(db.get_message(self.conn, pk))
        mini.summary(self.conn, now=self.now, details=True, subjects=True)
        self.assertEqual(dict(db.get_message(self.conn, pk)), before)

    def test_subject_and_sender_only_when_details_requested(self):
        self.message("m1", "offer", self.now - timedelta(hours=1), subject="Offer letter")
        hidden = mini.summary(self.conn, now=self.now, details=True, subjects=False)["priority"]["items"][0]
        shown = mini.summary(self.conn, now=self.now, subjects=True)["priority"]["items"][0]
        self.assertNotIn("subject", hidden)
        self.assertNotIn("sender", hidden)
        self.assertEqual(shown["subject"], "Offer letter")

    def test_interviews_sorted_and_cancelled_or_finished_ignored(self):
        later = self.event(self.now + timedelta(days=1), company="Later")
        soon = self.event(self.now + timedelta(minutes=20), end=self.now + timedelta(minutes=50), company="Soon")
        self.event(self.now + timedelta(hours=3), status="Cancelled", company="Gone")
        self.event(self.now - timedelta(hours=4), end=self.now - timedelta(hours=3), company="Done")
        running = self.event(self.now - timedelta(minutes=10), end=self.now + timedelta(minutes=20), company="Now")
        self.event(self.now + timedelta(days=30), company="Far")
        ids = [item["id"] for item in mini.summary(self.conn, now=self.now)["interviews"]]
        self.assertEqual(ids, [running, soon, later])

    def test_meeting_url_must_be_https(self):
        good = self.event(self.now + timedelta(hours=1), url="https://zoom.us/j/123")
        bad = self.event(self.now + timedelta(hours=2), url="javascript:alert(1)")
        self.assertEqual(mini.meeting_url(self.conn, good), "https://zoom.us/j/123")
        self.assertIsNone(mini.meeting_url(self.conn, bad))

    def test_bidders_keep_their_colour_and_unassigned_work_is_counted(self):
        names = ["Ann", "Ben", "Cy"]
        for name in names:
            self.conn.execute("INSERT INTO bidders(name,created_at) VALUES(?,?)", (name, "2026-01-01"))
        self.conn.commit()
        data = mini.applications(self.conn)
        self.assertEqual([b["name"] for b in data["bidders"]], names)
        self.assertEqual([b["color"] for b in data["bidders"]], [0, 1, 2])
        self.assertEqual(data["today"], payments.checked_today(self.conn))

    def test_colours_follow_the_activity_chart_order_and_skip_removed_bidders(self):
        for name, removed in (("Zed", None), ("Amy", None), ("Gone", "2026-01-02"), ("Bob", None)):
            self.conn.execute("INSERT INTO bidders(name,created_at,removed_at) VALUES(?,?,?)", (name, "2026-01-01", removed))
        self.conn.commit()
        data = mini.applications(self.conn)
        self.assertEqual([(b["name"], b["color"]) for b in data["bidders"]], [("Amy", 0), ("Bob", 1), ("Zed", 2)])

    def test_summary_stays_fast_with_a_large_history(self):
        import time
        for index in range(300):
            self.message(f"bulk{index}", "info_request", self.now - timedelta(days=index % 25, hours=index % 7))
        for index in range(400):
            self.event(self.now + timedelta(days=index - 200), company=f"Co{index}")
        started = time.perf_counter()
        mini.summary(self.conn, now=self.now, details=True, subjects=True)
        self.assertLess(time.perf_counter() - started, 1.5)

    def test_route_is_admin_only_and_matches_applications_today(self):
        reply = self.client.get("/api/mini/summary")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual(reply.json()["applications"]["today"], self.client.get("/api/applications/today").json()["applications_today"])
        self.assertEqual(self.client.get("/api/mini/interviews/999/meeting").status_code, 404)

    def test_bidders_cannot_read_it(self):
        sign_in_bidder(self.client)
        self.assertGreaterEqual(self.client.get("/api/mini/summary").status_code, 401)
