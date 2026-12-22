"""JSON page data contracts for the React console."""

from __future__ import annotations

import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch

from tests.web_client import TestClient

from mailcheck import config, db
from mailcheck.models import Classification, NormalizedMessage
from mailcheck.web import app as web_app
from mailcheck.web.app import create_app


class FrontendApiTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / "mail.db"
        self.conn = db.connect(self.path)
        self.addCleanup(self.conn.close)
        self.account_id = db.add_account(
            self.conn, label="personal", email="me@example.test", imap_host="imap.example.test"
        )
        self.patches = [
            patch.object(config, "db_path", return_value=self.path),
            patch.object(config, "config_dir", return_value=self.root),
            patch.object(config, "config_path", return_value=self.root / "config.toml"),
        ]
        for active in self.patches:
            active.start()
            self.addCleanup(active.stop)
        self.client = TestClient(create_app())
        self.addCleanup(self.client.close)

    def test_lightweight_bootstrap_skips_both_header_aggregations(self):
        with patch.object(db, "queue_counts", side_effect=AssertionError("mail aggregate")), \
             patch.object(web_app.payments, "checked_today", side_effect=AssertionError("payment aggregate")):
            response = self.client.get("/api/bootstrap?include_counts=false")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["counts"], {})
        self.assertIn("actionable", self.client.get("/api/queue-counts").json())

    def test_calendar_defaults_use_each_unused_color_and_keep_explicit_overrides(self):
        initial = self.client.get("/api/interviews").json()["accounts"][0]
        response = self.client.post(f"/api/interviews/account-colors/{self.account_id}", json={"color": 7})
        self.assertEqual(response.status_code, 200, response.text)
        for index in range(7):
            db.add_account(self.conn, label=f"Applicant {index}", email=f"applicant{index}@example.test")
        accounts = self.client.get("/api/interviews").json()["accounts"]
        chosen = {a["id"]: a["calendar_color"] if a["calendar_color"] is not None else a["calendar_default_color"] for a in accounts}
        self.assertEqual(set(chosen.values()), set(range(8)))
        original = next(a for a in accounts if a["id"] == self.account_id)
        self.assertEqual(original["calendar_default_color"], initial["calendar_default_color"])
        another = next(a for a in accounts if a["id"] != self.account_id)
        self.assertEqual(self.client.post(f"/api/interviews/account-colors/{another['id']}", json={"color": 7}).status_code, 200)
        self.assertEqual(self.client.post(f"/api/interviews/account-colors/{self.account_id}", json={"color": None}).status_code, 200)
        reset = next(a for a in self.client.get("/api/interviews").json()["accounts"] if a["id"] == self.account_id)
        self.assertIsNone(reset["calendar_color"])
        self.assertEqual(reset["calendar_default_color"], initial["calendar_default_color"])

    def test_calendar_default_migration_preserves_existing_color_choices(self):
        from contextlib import closing
        from mailcheck import calendar_colors

        calendar_colors.set_color(self.conn, self.account_id, 5)
        self.conn.execute("DROP TABLE account_calendar_defaults")
        self.conn.execute("PRAGMA user_version = 60")
        self.conn.commit()
        with closing(db.connect(self.path)) as conn:
            self.assertEqual(calendar_colors.colors(conn)[self.account_id], 5)
            self.assertIn(calendar_colors.default_colors(conn)[self.account_id], range(8))

    def test_concurrent_settings_updates_preserve_unrelated_fields(self):
        import threading
        from concurrent.futures import ThreadPoolExecutor
        real_load,real_save=config.load,config.save
        first_read=threading.Event();second_read=threading.Event()
        release_first=threading.Event();first_saved=threading.Event()
        count_lock=threading.Lock();reads=0
        def queued_load():
            nonlocal reads
            cfg=real_load()
            with count_lock:
                reads+=1;number=reads
            if number==1:
                first_read.set()
                assert release_first.wait(5)
            elif number==2:
                second_read.set()
                assert first_saved.wait(5)
            return cfg
        def tracked_save(cfg):
            path=real_save(cfg)
            first_saved.set()
            return path
        with patch.object(config,'load',side_effect=queued_load),patch.object(config,'save',side_effect=tracked_save):
            with ThreadPoolExecutor(max_workers=2) as workers:
                first=workers.submit(self.client.post,'/api/settings',json={'retain_days':99})
                self.assertTrue(first_read.wait(5))
                second=workers.submit(self.client.post,'/api/settings',json={'interval_minutes':30})
                second_read.wait(.2)
                release_first.set()
                self.assertEqual(first.result(timeout=5).status_code,200)
                self.assertEqual(second.result(timeout=5).status_code,200)
        saved=real_load()
        self.assertEqual(saved.check.retain_days,99)
        self.assertEqual(saved.watch.interval_minutes,30)

    def test_imap_reconnect_tests_new_secret_before_saving_and_keeps_account(self):
        before = db.get_account(self.conn, "personal")
        with patch.object(web_app, "IMAPSource") as source, \
             patch.object(web_app.secrets, "set_account_password") as store:
            source.return_value.test.side_effect = lambda: self.assertFalse(store.called)
            response = self.client.post("/api/accounts/personal/reconnect", json={"password": "abcd efgh ijkl mnop"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(source.call_args.kwargs["password"], "abcdefghijklmnop")
        self.assertEqual(source.call_args.kwargs["username"], before.email)
        store.assert_called_once_with("personal", "abcdefghijklmnop")
        self.assertEqual(db.get_account(self.conn, "personal"), before)

    def test_failed_imap_reconnect_never_replaces_existing_secret(self):
        with patch.object(web_app, "IMAPSource") as source, \
             patch.object(web_app.secrets, "set_account_password") as store:
            source.return_value.test.side_effect = web_app.SourceError("Authentication failed.")
            response = self.client.post("/api/accounts/personal/reconnect", json={"password": "wrong"})
        self.assertEqual(response.status_code, 400)
        store.assert_not_called()

    def test_imap_reconnect_rejects_missing_accounts_and_empty_passwords(self):
        with patch.object(web_app, "IMAPSource") as source, \
             patch.object(web_app.secrets, "set_account_password") as store:
            self.assertEqual(self.client.post("/api/accounts/missing/reconnect", json={"password": "new"}).status_code, 404)
            self.assertEqual(self.client.post("/api/accounts/personal/reconnect", json={"password": "   "}).status_code, 400)
            source.assert_not_called()
            store.assert_not_called()

    def test_imap_reconnect_rejects_outlook_and_handles_keyring_failure(self):
        db.add_account(self.conn, label="microsoft", email="me@outlook.com", provider="outlook")
        with patch.object(web_app, "IMAPSource") as source, \
             patch.object(web_app.secrets, "set_account_password") as store:
            response = self.client.post("/api/accounts/microsoft/reconnect", json={"password": "new"})
            self.assertEqual(response.status_code, 400)
            source.assert_not_called()
            store.assert_not_called()
            store.side_effect = web_app.secrets.SecretError("Credential store locked.")
            response = self.client.post("/api/accounts/personal/reconnect", json={"password": "new"})
            self.assertEqual(response.status_code, 400)
            self.assertIn("Credential store locked", response.text)

    def test_outlook_account_test_accepts_empty_inbox_without_profile_access(self):
        import httpx
        from mailcheck.sources.outlook import OutlookGraphSource

        db.add_account(self.conn, label="microsoft", email="me@outlook.com", provider="outlook")
        before = db.get_account(self.conn, "microsoft")
        requests = []

        def graph(request):
            requests.append(request)
            if request.url.path == "/v1.0/me/mailFolders/inbox/messages":
                return httpx.Response(200, json={"value": []})
            return httpx.Response(403, json={"error": {"code": "Authorization_RequestDenied"}})

        with patch.object(OutlookGraphSource, "_client", return_value=httpx.Client(transport=httpx.MockTransport(graph))):
            response = self.client.post("/api/accounts/microsoft/test")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["ok"])
        self.assertEqual(len(requests), 1)
        self.assertEqual(requests[0].method, "GET")
        self.assertEqual(db.get_account(self.conn, "microsoft"), before)

    def test_outlook_account_test_surfaces_real_mailbox_auth_failure(self):
        import httpx
        from mailcheck.sources.outlook import OutlookGraphSource

        db.add_account(self.conn, label="microsoft", email="me@outlook.com", provider="outlook")
        transport = httpx.MockTransport(lambda request: httpx.Response(401))
        with patch.object(OutlookGraphSource, "_client", return_value=httpx.Client(transport=transport)):
            response = self.client.post("/api/accounts/microsoft/test")
        self.assertEqual(response.status_code, 400)
        self.assertFalse(response.json()["ok"])
        self.assertIn("Reconnect the account", response.json()["error"])

    def test_spa_shell_revalidates_html_and_contains_a_boot_recovery_message(self):
        response = self.client.get("/?view=queue&days=30")

        self.assertEqual(response.status_code, 200)
        self.assertIn("no-store", response.headers.get("cache-control", ""))
        import re
        self.assertIn("Preparing your workspace", response.text)
        self.assertIn("data-offerpath-startup", response.text)
        startup = re.search(r'src="(/assets/startup-recovery-v\d+\.js)"', response.text)
        self.assertIsNotNone(startup)
        recovery = self.client.get(startup.group(1))
        self.assertEqual(recovery.status_code, 200)
        self.assertIn("Try loading OfferPath again", recovery.text)

    def test_check_routes_select_mail_or_calendar_and_share_lock(self):
        with patch.object(web_app, "_state", return_value={"has_accounts": True, "llm_ready": True}), \
             patch.object(web_app, "_job_lock") as lock, \
             patch.object(web_app, "_run_check") as run:
            lock.acquire.return_value = True
            for path, body, expected in [
                ("/api/check", {}, "mail"),
                ("/api/check", {"mode": "calendar"}, "calendar"),
                ("/api/interviews/sync", {"mode": "mail"}, "calendar"),
            ]:
                self.assertEqual(self.client.post(path, json=body).status_code, 200)
                self.assertEqual(run.call_args.args[0].mode, expected)
            lock.acquire.return_value = False
            self.assertEqual(self.client.post("/api/check", json={}).status_code, 409)

    def test_only_mail_checks_require_a_model(self):
        with patch.object(web_app, "_state", return_value={"has_accounts": True, "llm_ready": False}), \
             patch.object(web_app, "_job_lock"), patch.object(web_app, "_run_check") as run:
            self.assertEqual(self.client.post("/api/check", json={}).status_code, 400)
            run.assert_not_called()
            self.assertEqual(self.client.post("/api/interviews/sync").status_code, 200)
            self.assertEqual(run.call_args.args[0].mode, "calendar")

    def test_reader_keeps_original_layout_separate_from_classification_text(self):
        from mailcheck.models import RawMessage
        from mailcheck.normalize import normalize
        url = "https://example.test/application?token=" + "a" * 180
        original = f'<style>.letter {{ padding: 24px; }}</style><table class="letter" cellpadding="12"><tr><td><h2>Next steps</h2><p><b>Hello</b> applicant</p><a href="{url}">View application</a><script>alert(1)</script><img src="x" onerror="alert(1)"></td></tr></table>'
        raw = RawMessage(message_id="html@example.test", uid="1", folder="Inbox", from_addr="hr@example.test", from_name="HR", subject="Next steps", date_utc=None, text=original, original_html=original)
        message = normalize(raw, account_id=self.account_id, account_label="personal", max_body_chars=30)
        self.assertIn("truncated", message.body)
        pk = db.upsert_message(self.conn, message)
        db.save_classification(self.conn, pk, Classification(category="application_ack"), "model", "v1")
        self.conn.commit()
        response = self.client.get(f"/api/messages/{pk}")
        self.assertEqual(response.status_code, 200)
        html = response.json()["original_html"]
        for value in ("<table", "cellpadding", "<h2>", "<b>", url, "padding: 24px"):
            self.assertIn(value, html)
        self.assertNotIn("<script", html)
        self.assertNotIn("onerror", html)
        self.assertNotIn("alert(1)", html)
        db.set_handled(self.conn, pk, True)
        db.upsert_message(self.conn, message)
        self.assertIsNotNone(db.get_triaged(self.conn, pk)["handled_at"])

    def test_legacy_reader_still_has_plain_text_fallback(self):
        pk = self.add_message("legacy")
        response = self.client.get(f"/api/messages/{pk}").json()
        self.assertIsNone(response["original_html"])
        self.assertIn("Choose a time", response["body_html"])

    def add_message(self, key, *, category="interview_invite", done=False):
        message = NormalizedMessage(
            account_id=self.account_id,
            account_label="personal",
            message_id=f"<{key}@example.test>",
            uid=str(key),
            folder="INBOX",
            from_addr="recruiter@example.test",
            from_name="Recruiter",
            subject=f"Interview at Acme {key}",
            date_utc=(datetime.now(timezone.utc) - timedelta(hours=1)).replace(tzinfo=None),
            body="Hello <script>alert(1)</script> applicant.\n\nChoose a time.",
        )
        pk = db.upsert_message(self.conn, message)
        db.save_classification(
            self.conn,
            pk,
            Classification(
                category=category,
                summary="Choose a time for your interview.",
                company="Acme",
                role="Engineer",
                action_required=True,
            ),
            "model",
            "v1",
        )
        if done:
            db.set_handled(self.conn, pk, True)
        return pk

    def test_queue_counts_report_items_new_since_the_last_seen_message(self):
        first = self.add_message("one")
        self.add_message("two", done=True)
        baseline = self.client.get("/api/queue-counts").json()
        self.assertEqual(baseline["actionable"], 1)
        self.assertNotIn("new", baseline)
        seen = baseline["latest"]
        self.assertGreaterEqual(seen, first)
        self.assertEqual(self.client.get(f"/api/queue-counts?seen={seen}").json()["new"], 0)
        self.add_message("three")
        self.add_message("four", category="info_request")  # searchable, not in the action queue
        after = self.client.get(f"/api/queue-counts?seen={seen}").json()
        self.assertEqual(after["actionable"], 2)
        self.assertEqual(after["new"], 1)
        self.assertGreater(after["latest"], seen)
        # Mail still waiting for classification is reported apart and never counted as queue or new.
        self.add_message("five", category="unclassified")
        waiting = self.client.get(f"/api/queue-counts?seen={seen}").json()
        self.assertEqual((waiting["actionable"], waiting["new"], waiting["waiting"]), (2, 1, 1))

    def test_bootstrap_exposes_readiness_navigation_and_taxonomy(self):
        self.add_message("one")

        response = self.client.get("/api/bootstrap")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertIn("readiness", payload)
        self.assertEqual(payload["counts"]["actionable"], 1)
        self.assertTrue(payload["taxonomy"])
        self.assertTrue(payload["presets"])

    def test_today_filter_uses_chicago_midnight_including_dst(self):
        from datetime import timezone
        before = self.add_message("before-midnight")
        inside = self.add_message("after-midnight")
        for instant, lower in (("2026-11-04T18:00:00+00:00", "2026-11-04T06:00:00+00:00"),
                               ("2026-11-02T04:30:00+00:00", "2026-11-01T05:00:00+00:00")):
            with self.subTest(instant=instant):
                boundary = datetime.fromisoformat(lower)
                self.conn.execute("UPDATE messages SET date_utc=? WHERE id=?", ((boundary-timedelta(seconds=1)).isoformat(), before))
                self.conn.execute("UPDATE messages SET date_utc=? WHERE id=?", (boundary.isoformat(), inside))
                self.conn.commit()
                with patch.object(web_app, "datetime", wraps=datetime) as clock:
                    clock.now.return_value = datetime.fromisoformat(instant)
                    response = self.client.get("/api/triage?view=all&days=0&account=personal")
                self.assertEqual(response.status_code, 200, response.text)
                payload = response.json()
                self.assertEqual([row["pk"] for group in payload["groups"] for row in group["items"]], [inside])
                self.assertEqual(sum(payload["counts"].values()), 1)
                self.assertEqual(payload["days"], 0)

    def test_triage_text_search_matches_saved_fields_and_literal_characters(self):
        wanted = self.add_message("wanted")
        other = self.add_message("other")
        self.conn.execute("UPDATE messages SET subject='Unique subject',from_addr='hello@special.test',from_name='Talent Team',body_text='Literal 100%_ match' WHERE id=?", (wanted,))
        self.conn.execute("UPDATE classifications SET company='ExampleCorp',role='Rust engineer',summary='Choose a slot' WHERE message_pk=?", (wanted,))
        self.conn.commit()
        for term in ("unique", "SPECIAL.TEST", "Talent Team", "100%_", "examplecorp", "Rust", "Choose a slot"):
            with self.subTest(term=term):
                response = self.client.get("/api/triage", params={"view":"all", "account":"personal", "q":term})
                self.assertEqual(response.status_code, 200, response.text)
                payload = response.json()
                self.assertEqual([row["pk"] for group in payload["groups"] for row in group["items"]], [wanted])
                self.assertEqual(sum(payload["counts"].values()), 1)
                self.assertEqual(payload["summary"]["actionable"], 1)
                self.assertNotIn("body_text", str(payload["groups"]))
        self.assertEqual(self.client.get("/api/triage", params={"view":"all", "q":"' OR 1=1 --"}).json()["total"], 0)
        self.assertEqual(self.client.get("/api/triage", params={"view":"all", "q":"unique", "category":"rejection"}).json()["total"], 0)
        self.assertEqual(self.client.get("/api/triage", params={"view":"all", "q":"   "}).json()["total"], 2)

    def test_today_filter_compares_timezone_offsets_as_instants(self):
        before = self.add_message("offset-before")
        inside = self.add_message("offset-inside")
        self.conn.execute("UPDATE messages SET date_utc='2026-11-04T06:30:00+01:00' WHERE id=?", (before,))
        self.conn.execute("UPDATE messages SET date_utc='2026-11-04T00:30:00-06:00' WHERE id=?", (inside,))
        self.conn.commit()
        with patch.object(web_app, "datetime", wraps=datetime) as clock:
            clock.now.return_value = datetime.fromisoformat("2026-11-04T18:00:00+00:00")
            response = self.client.get("/api/triage?view=all&days=0")
        self.assertEqual(response.status_code, 200, response.text)
        payload = response.json()
        self.assertEqual([row['pk'] for group in payload['groups'] for row in group['items']], [inside])
        self.assertEqual(sum(payload['counts'].values()), 1)
        self.assertEqual(payload['summary']['actionable'], 1)

    def test_triage_search_uses_all_stored_dates_and_outlook_keyword_filters(self):
        wanted = self.add_message("old-match")
        other = self.add_message("recent")
        self.conn.execute("""UPDATE messages SET date_utc='2020-01-03T12:00:00+00:00',
            from_name='Raymond Talent',subject='Technical interview',body_text='Schedule your call'
            WHERE id=?""", (wanted,))
        self.conn.execute("""UPDATE messages SET from_name='Talent Operations',subject='Disarray',
            body_text='An interview about a technical challenge' WHERE id=?""", (other,))
        self.conn.commit()

        for query, expected in (
            ("ray", [wanted]),
            ('subject:"technical interview" AND from:ray', [wanted]),
            ('body:interview OR body:schedule', [other, wanted]),
            ('technical AND NOT from:ray', [other]),
        ):
            with self.subTest(query=query):
                response = self.client.get("/api/triage", params={"view": "all", "q": query})
                self.assertEqual(response.status_code, 200, response.text)
                result = response.json()
                self.assertEqual([row["pk"] for group in result["groups"] for row in group["items"]], expected)
                self.assertEqual(result["total"], len(expected))
        recent = self.client.get("/api/triage", params={"view": "all", "q": "ray", "days": 30})
        self.assertEqual(recent.json()["total"], 0)

    def test_triage_filters_views_and_keeps_message_bodies_out_of_rows(self):
        active = self.add_message("active")
        self.add_message("finished", done=True)

        queue = self.client.get("/api/triage?view=queue")
        completed = self.client.get("/api/triage?view=completed")

        self.assertEqual(queue.status_code, 200)
        self.assertEqual([row["pk"] for group in queue.json()["groups"] for row in group["items"]], [active])
        self.assertEqual(completed.status_code, 200)
        self.assertEqual(completed.json()["view"], "completed")
        serialized_rows = str(queue.json()["groups"])
        self.assertNotIn("body_text", serialized_rows)
        self.assertNotIn("Choose a time.\\n", serialized_rows)

    def test_message_reader_returns_sanitized_body_and_404_for_missing(self):
        pk = self.add_message("one")

        response = self.client.get(f"/api/messages/{pk}")

        self.assertEqual(response.status_code, 200)
        body_html = response.json()["body_html"]
        self.assertIn("&lt;script&gt;", body_html)
        self.assertNotIn("<script>", body_html)
        self.assertEqual(self.client.get("/api/messages/999999").status_code, 404)

    def test_message_conversation_follows_headers_and_provider_ids_within_one_account(self):
        from tests.web_client import sign_in_bidder

        other = db.add_account(self.conn, label="other", email="other@example.test")
        date = datetime(2026, 1, 1, 10, tzinfo=timezone.utc)

        def mail(key, hour, *, account=None, refs=(), thread=None, folder="INBOX"):
            pk = db.upsert_message(self.conn, NormalizedMessage(
                account_id=account or self.account_id, account_label="personal", message_id=f"<{key}@example.test>",
                uid=key, folder=folder, from_addr="hi@example.test", from_name="Recruiter", subject="Interview",
                date_utc=date + timedelta(hours=hour), body=f"Body {key}", references=list(refs), thread_id=thread,
            ))
            db.save_classification(self.conn, pk, Classification(category="interview_invite"), "model", "v1")
            return pk

        root = mail("root", 0, folder="Archive")
        mid = mail("middle", 1, refs=["<root@example.test>"], thread="provider-conversation")
        newest = mail("newest", 3, refs=["<middle@example.test>"])
        peer = mail("peer", 2, thread="provider-conversation")
        other_mail = mail("middle", 4, account=other, refs=["<root@example.test>"], thread="provider-conversation")
        singleton = mail("same-subject", 4, thread="singleton-provider-id")
        sent_only = mail("sent-only", 5)
        self.conn.executemany("""INSERT INTO mail_replies
            (operation,message_pk,account_id,original_message_id,body,mode,mark_done,status,created_at,sent_at)
            VALUES(?,?,?,?, 'My earlier reply','reply',0,'sent',?,?)""",
            [(operation, pk, self.account_id, message_id, date.isoformat(), date.isoformat()) for operation, pk, message_id in (
                ("reply-id", root, "<root@example.test>"), ("sent-only-id", sent_only, "<sent-only@example.test>"),
            )])
        self.conn.commit()

        def marked():
            response = self.client.get("/api/triage?view=all&days=-1")
            self.assertEqual(response.status_code, 200, response.text)
            return {item["pk"]: item["has_conversation"] for group in response.json()["groups"] for item in group["items"]}

        self.assertEqual(marked(), {root: True, mid: True, newest: True, peer: True,
                                    other_mail: False, singleton: False, sent_only: True})
        response = self.client.get(f"/api/messages/{newest}")
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()["conversation"]
        self.assertEqual([item["pk"] for item in result["messages"]], [newest, peer, mid, root])
        self.assertEqual([item["body"] for item in result["sent"]], ["My earlier reply"])
        self.assertIsNone(self.client.get(f"/api/messages/{root}?conversation=false").json()["conversation"])
        self.assertIn("Body root", self.client.get(f"/api/messages/{root}?conversation=false").json()["body_html"])

        sign_in_bidder(self.client)
        self.conn.execute("""INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date)
            VALUES(1,?,'personal','2026-01-01')""", (self.account_id,))
        self.conn.commit()
        self.conn.execute("DROP TRIGGER mail_thread_refs_insert")
        self.conn.execute("DROP TRIGGER mail_thread_refs_update")
        self.conn.execute("DROP TABLE mail_thread_references")
        self.conn.execute("PRAGMA user_version=73")
        self.conn.commit()
        response = self.client.get(f"/api/messages/{newest}")
        self.assertEqual(response.status_code, 200, response.text)
        bidder = response.json()
        self.assertEqual([item["pk"] for item in bidder["conversation"]["messages"]], [newest, peer, mid, root])
        self.assertEqual(bidder["conversation"]["sent"], [])
        self.assertEqual(marked(), {root: True, mid: True, newest: True, peer: True, singleton: False, sent_only: False})

    def test_account_api_never_returns_credentials(self):
        response = self.client.get("/api/accounts")

        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()["accounts"][0]["label"], "personal")
        self.assertNotIn("password", str(response.json()).lower())

    def test_account_api_counts_only_current_mailbox_read_updates(self):
        self.conn.execute("UPDATE accounts SET provider='outlook' WHERE id=?", (self.account_id,))
        self.conn.executemany('INSERT INTO outlook_read_tasks VALUES(?,?,?)', [
            (self.account_id, 'me@example.test', 'pending'),
            (self.account_id, 'previous@example.test', 'old-mailbox'),
        ])
        self.conn.commit()
        response = self.client.get('/api/accounts')
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json()['accounts'][0]['pending_read_updates'], 1)
        self.assertIs(response.json()['accounts'][0]['read_updates_need_permission'], False)
        from types import SimpleNamespace
        from mailcheck import read_marking
        read_marking._set_needs_permission(SimpleNamespace(id=self.account_id), 'me@example.test', True)
        self.assertIs(self.client.get('/api/accounts').json()['accounts'][0]['read_updates_need_permission'], True)

    def test_create_outlook_event_retries_with_same_transaction_and_displays_one_event(self):
        from unittest.mock import patch
        from mailcheck.outlook_auth import ReconnectRequired
        import httpx

        self.conn.execute("UPDATE accounts SET provider='outlook' WHERE id=?", (self.account_id,))
        self.conn.commit()
        payload = {"operation": "7072ec53-72e1-4920-8303-b484476bd84f", "account_id": self.account_id,
                   "title": "Meeting", "start": "2026-12-18T09:00", "end": "2026-12-18T09:30",
                   "timezone": "America/Chicago", "attendees": ["Recruiter@example.test", "recruiter@example.test"]}
        url = "/api/interviews/events"
        with patch("mailcheck.sources.outlook.acquire_token", side_effect=ReconnectRequired("consent")):
            self.assertEqual(self.client.post(url, json=payload).status_code, 409)

        event = {"id": "graph-meeting", "iCalUId": "global-meeting", "subject": "Meeting",
                 "start": {"dateTime": "2026-12-18T15:00:00", "timeZone": "UTC"},
                 "end": {"dateTime": "2026-12-18T15:30:00", "timeZone": "UTC"}, "isOrganizer": True}
        with patch("mailcheck.sources.outlook.acquire_token", return_value="test-token") as acquire, \
                patch("mailcheck.sources.outlook.httpx.post", return_value=httpx.Response(201, json=event)) as post:
            invalid = self.client.post(url, json={**payload, "end": "2026-12-18T08:30"})
            self.assertEqual(invalid.status_code, 422)
            post.assert_not_called()
            first = self.client.post(url, json=payload)
            retry = self.client.post(url, json=payload)
            self.assertEqual(first.status_code, 201, first.text)
            self.assertEqual(retry.json(), first.json())
            self.assertEqual(acquire.call_args.kwargs["scopes"], ["Calendars.ReadWrite"])
            self.assertEqual(post.call_count, 2)
            for call in post.call_args_list:
                self.assertEqual(call.args, ("https://graph.microsoft.com/v1.0/me/calendar/events",))
                sent = call.kwargs["json"]
                self.assertEqual(sent["transactionId"], payload["operation"])
                self.assertEqual(sent["start"], {"dateTime": "2026-12-18T15:00:00", "timeZone": "UTC"})
                self.assertEqual(sent["attendees"], [{"type": "required", "emailAddress": {"address": "recruiter@example.test"}}])
        self.assertEqual([event["id"] for event in self.client.get("/api/interviews").json()["events"]], [first.json()["id"]])

    def test_calendar_account_colors_are_chosen_from_the_palette(self):
        def color():
            data = self.client.get("/api/interviews").json()
            return next(a for a in data["accounts"] if a["id"] == self.account_id)["calendar_color"]
        self.assertIsNone(color())                                    # automatic by default
        response = self.client.post(f"/api/interviews/account-colors/{self.account_id}", json={"color": 6})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(color(), 6)
        self.assertEqual(self.client.post(f"/api/interviews/account-colors/{self.account_id}", json={"color": 8}).status_code, 422)
        self.assertEqual(self.client.post(f"/api/interviews/account-colors/{self.account_id}", json={"color": -1}).status_code, 422)
        self.assertEqual(self.client.post("/api/interviews/account-colors/9999", json={"color": 1}).status_code, 404)
        self.assertEqual(color(), 6)
        self.client.post(f"/api/interviews/account-colors/{self.account_id}", json={"color": None})
        self.assertIsNone(color())                                    # back to automatic

    def test_account_api_reports_why_live_collection_is_failing(self):
        from unittest.mock import patch
        from mailcheck.outlook_auth import ReconnectRequired
        from mailcheck.realtime import settings as realtime_settings, storage as realtime_storage
        from mailcheck.realtime.sync_status import record_failure
        realtime_storage.set_account(self.conn, self.account_id, True)
        record_failure(self.conn, self.account_id, ReconnectRequired("raw provider detail"))
        configured = realtime_settings.Settings(amqp_url="amqp://broker.test/")
        with patch.object(realtime_settings.Settings, "from_env", classmethod(lambda cls: configured)):
            row = self.client.get("/api/accounts").json()["accounts"][0]
            self.assertIs(row["live"], True)
            self.assertEqual(row["sync_error"], "Microsoft sign-in expired. Reconnect this mailbox.")
            self.assertNotIn("raw provider detail", str(row))
            # Read-marking warnings after a successful sync are not a collection failure.
            realtime_storage.set_status(self.conn, self.account_id, error="Read marking pending.", last_sync=1.0)
            self.assertIsNone(self.client.get("/api/accounts").json()["accounts"][0]["sync_error"])
        # Without the background service there is no live collection to report on.
        record_failure(self.conn, self.account_id, ReconnectRequired("x"))
        self.assertIsNone(self.client.get("/api/accounts").json()["accounts"][0]["sync_error"])

    def test_account_api_reports_latest_sync_and_live_collection(self):
        from datetime import datetime, timedelta, timezone
        from unittest.mock import patch
        from mailcheck import mail_checkpoints
        from mailcheck.realtime import settings as realtime_settings, storage as realtime_storage
        account = db.get_account(self.conn, "personal")
        full = datetime.now(timezone.utc) - timedelta(hours=2)
        mail_checkpoints.record(self.conn, account, full)
        self.conn.commit()
        first = self.client.get("/api/accounts").json()["accounts"][0]
        self.assertEqual(first["last_synced_at"], first["last_checked_at"])
        self.assertIs(first["live"], False)
        live = datetime.now(timezone.utc) - timedelta(minutes=1)
        realtime_storage.set_account(self.conn, self.account_id, True)
        realtime_storage.set_status(self.conn, self.account_id, last_sync=live.timestamp())
        configured = realtime_settings.Settings(amqp_url="amqp://broker.test/")
        with patch.object(realtime_settings.Settings, "from_env", classmethod(lambda cls: configured)):
            row = self.client.get("/api/accounts").json()["accounts"][0]
            self.assertIs(row["live"], True)
            self.assertEqual(datetime.fromisoformat(row["last_synced_at"]), datetime.fromtimestamp(live.timestamp(), timezone.utc))
            self.assertEqual(datetime.fromisoformat(row["last_checked_at"]), full)  # unchanged
            realtime_storage.set_status(self.conn, self.account_id, last_sync=(datetime.now(timezone.utc) + timedelta(days=1)).timestamp())
            skewed = self.client.get("/api/accounts").json()["accounts"][0]
            self.assertEqual(skewed["last_synced_at"], skewed["last_checked_at"])  # future stamps ignored
            self.conn.execute("UPDATE accounts SET enabled=0 WHERE id=?", (self.account_id,))
            self.conn.commit()
            self.assertIs(self.client.get("/api/accounts").json()["accounts"][0]["live"], False)
        # Without the background service, an opted-in account is not live.
        self.conn.execute("UPDATE accounts SET enabled=1 WHERE id=?", (self.account_id,))
        self.conn.commit()
        self.assertIs(self.client.get("/api/accounts").json()["accounts"][0]["live"], False)

    def test_settings_api_provides_editable_state_without_secrets(self):
        response = self.client.get("/api/settings")

        self.assertEqual(response.status_code, 200)
        payload = response.json()
        self.assertIn("llm", payload["settings"])
        self.assertIn("rules", payload)
        self.assertNotIn("client_secret", str(payload).lower())

    def test_status_completion_id_changes_after_a_job(self):
        first = self.client.get("/api/status").json()
        with patch("mailcheck.web.app._job", {"running": False, "message": "Done", "detail": "",
                                                "at": "12:00", "ok": True, "stage_started": None,
                                                "completion_id": 7}):
            second = self.client.get("/api/status").json()

        self.assertIn("completion_id", first)
        self.assertEqual(second["completion_id"], 7)

    def test_built_react_app_owns_existing_routes_and_deep_links(self):
        build = self.root / "frontend_dist"
        build.mkdir()
        (build / "index.html").write_text("<div id='root'>React app</div>", encoding="utf-8")
        with patch.object(web_app, "FRONTEND_DIST", build):
            client = TestClient(create_app())
            self.addCleanup(client.close)
            for path in ("/", "/dashboard", "/accounts", "/settings", "/future/page"):
                with self.subTest(path=path):
                    response = client.get(path)
                    self.assertEqual(response.status_code, 200)
                    self.assertIn("React app", response.text)

    def test_today_count_is_available_without_loading_workspace_settings(self):
        from mailcheck import payments
        self.conn.execute("INSERT INTO application_receipts(account_id,message_id,received_at,category) VALUES(?,?,?,?)",(self.account_id,'counter-test','2026-11-03T18:00:00+00:00','application_ack'))
        self.conn.commit()
        from datetime import date
        with patch.object(payments,'today',return_value=date(2026,11,3)),patch('mailcheck.web.app.cfgmod.load',side_effect=ValueError('invalid settings')),patch.object(db,'queue_counts',side_effect=AssertionError('full queue must not load')):
            response=self.client.get('/api/applications/today')
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(response.json(),{'applications_today':0})

    def test_bootstrap_reads_queue_counts_once_without_changing_response(self):
        with patch.object(db, "queue_counts", wraps=db.queue_counts) as counts:
            response = self.client.get("/api/bootstrap")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(counts.call_count, 1)
        self.assertIn("applications_today", response.json()["counts"])


if __name__ == "__main__":
    unittest.main()
