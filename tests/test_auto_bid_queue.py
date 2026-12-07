"""Workspace queue ownership, browser evidence and durable intake history."""
import importlib
import importlib.util
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from mailcheck import db, native_sourcing as sheets, sourcing_filters


def uid():
    return str(uuid4())


class AutoBidQueueTests(unittest.TestCase):
    def setUp(self):
        self.assertIsNotNone(importlib.util.find_spec("mailcheck.auto_bid_queue"), "Missing workspace queue")
        self.q = importlib.import_module("mailcheck.auto_bid_queue")
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "workspace.sqlite"
        self.conn = db.connect(self.path)
        self.addCleanup(self.conn.close)
        self.a = db.add_account(self.conn, label="A", email="a@example.test")
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('B','2026-01-01')")
        self.conn.execute("INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date) VALUES(1,?,'A','2020-01-01')", (self.a,))
        self.conn.commit()
        book = sheets.create_book(self.conn, 1)
        self.tab_id = sheets.create_tab(self.conn, book, self.a, "A")
        self.tab = sheets.owned(self.conn, self.tab_id, {"role":"admin"})
        self.scope = dict(bidder_id=1, account_generation=self.q.credential_scope(self.conn, self.a, 1), device_id="test-device")
        self.q.set_mode(self.conn, self.a, "pilot")
        self.item = dict(clientItemId="job-1", company="Acme", role="Engineer",
                         applyUrl="https://boards.greenhouse.io/acme/jobs/501",
                         applicationType="one-page", applicationVariant="hosted")

    def ingest(self, *items, batch=None):
        return self.q.ingest(self.conn,self.a, {"batchId":batch or uid(),"jobs":list(items),"source":"jobright"}, **self.scope)

    def change(self, key, action, attempt=None, **scope):
        payload = {"operationId":uid(),"action":action, "mode":"auto"}
        if attempt:
            payload["attemptId"] = attempt
        return self.q.claim(self.conn,self.a,key,payload, **(self.scope | scope))

    def finish(self, key, attempt, result, evidence):
        return self.q.outcome(self.conn,self.a,{"eventId":uid(),"queueItemId":key,"attemptId":attempt,
                              "outcome":result,"evidence":evidence},**self.scope)

    def test_batch_replay_identity_filters_and_native_dock(self):
        sourcing_filters.add_company(self.conn, "Example")
        sourcing_filters.set_roles(self.conn, self.a, ["Vice President"])
        self.conn.commit()
        batch=uid()
        rows=[self.item, self.item | dict(clientItemId="alias", applyUrl="https://job-boards.greenhouse.io/embed/job_app?for=acme&token=501", applicationVariant="greenhouse_embed"),
              self.item | dict(clientItemId="blocked",company="Example Corp"),
              self.item | dict(clientItemId="role",role="Vice-President"),
              self.item | dict(clientItemId="other",applyUrl="https://boards.greenhouse.io/acme/jobs/502")]
        result=self.ingest(*rows,batch=batch)
        self.assertEqual(result,self.ingest(*rows,batch=batch))
        self.assertEqual(["job-1","other"],[r["clientItemId"] for r in result["accepted"]])
        self.assertEqual(["duplicate_in_batch","blocked_company","blocked_role"],[r["reason"] for r in result["skipped"]])
        self.assertEqual("Vice President",result["skipped"][2]["matchedRule"])
        self.assertEqual(2,len(self.q.row_statuses(self.conn,self.tab_id)))
        with self.assertRaises(self.q.QueueError):
            self.ingest(self.item,batch=batch)

    def test_claim_fence_and_nonexpiring_dispatch(self):
        key=self.ingest(self.item)["accepted"][0]["queueItemId"]
        claim=self.change(key,"claim")
        attempt=claim["attemptId"]
        with self.assertRaises(self.q.QueueError):
            self.change(key,"claim",device_id="second")
        with self.assertRaises(self.q.QueueError):
            self.change(key,"expose",attempt,device_id="second")
        self.assertEqual("exposed", self.change(key,"expose",attempt)["status"])
        self.assertEqual("submitting",self.change(key,"begin",attempt)["status"])
        with self.assertRaises(self.q.QueueError):
            self.finish(key,attempt,"not_submitted","no_click_tab_closed")
        self.assertEqual("needs_verification",self.finish(key,attempt,"needs_verification","ambiguous_dispatch")["status"])
        with self.assertRaises(self.q.QueueError):
            self.change(key,"claim")
        page=self.q.changes(self.conn,self.a,limit=2,**self.scope)
        self.assertTrue(page["hasMore"])
        second=self.q.changes(self.conn,self.a,page["nextCursor"],**self.scope)
        self.assertEqual("needs_verification",second["changes"][-1]["status"])
        self.assertEqual(0,self.conn.execute("SELECT count(*) FROM sourcing_check_activity").fetchone()[0])

    def test_manual_hold_and_authorized_release(self):
        key=self.ingest(self.item)["accepted"][0]["queueItemId"]
        row_id=next(iter(self.q.row_statuses(self.conn,self.tab_id)))
        stamp=self.conn.execute("SELECT created_at FROM native_rows WHERE id=?",(row_id,)).fetchone()[0]
        opened=self.q.manual_open(self.conn,self.tab,row_id,stamp,uid(),"bidder:1")
        self.assertEqual(key,opened["queueItemId"])
        with self.assertRaises(self.q.QueueError):
            self.change(key,"claim")
        payload=dict(operationId=uid(),attemptId=opened["attemptId"],outcome="not_submitted",evidence="no_click_tab_closed")
        self.assertEqual("queued",self.q.manual_outcome(self.conn,self.tab,row_id,payload,"bidder:1")["status"])

    def test_native_mutation_emits_tombstone_and_preserves_history(self):
        key=self.ingest(self.item)["accepted"][0]["queueItemId"]
        row=next(iter(self.q.row_statuses(self.conn,self.tab_id)))
        self.conn.execute("DELETE FROM native_rows WHERE id=?",(row,))
        self.conn.commit()
        feed=self.q.changes(self.conn,self.a,**self.scope)
        self.assertEqual("cancelled",feed["changes"][-1]["status"])
        with self.assertRaises(self.q.QueueError):
            self.change(key,"claim")
        self.assertEqual("already_queued",self.ingest(self.item)["skipped"][0]["reason"])

    def test_late_policy_or_generation_change_fences_exposure(self):
        key=self.ingest(self.item)["accepted"][0]["queueItemId"]
        attempt=self.change(key,"claim")["attemptId"]
        sourcing_filters.add_company(self.conn,"acme")
        self.conn.commit()
        with self.assertRaises(self.q.QueueError):
            self.change(key,"expose",attempt)
        with self.assertRaises(self.q.QueueError):
            self.q.changes(self.conn,self.a,**(self.scope|{"account_generation":"stale"}))

    def test_disabled_legacy_event_survives_activation(self):
        self.q.set_mode(self.conn,self.a,"draining")
        self.q.set_mode(self.conn,self.a,"disabled")
        event=dict(eventId=uid(),action="legacy_reconciliation",outcome="submitted",applyUrl=self.item["applyUrl"])
        self.assertEqual("submitted",self.q.outcome(self.conn,self.a,event,**self.scope)["status"])
        self.q.set_mode(self.conn,self.a,"pilot")
        self.assertEqual("previously_applied",self.ingest(self.item)["skipped"][0]["reason"])
