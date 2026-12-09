"""Complex/other job links route to a sheet without the one-page auto-submit lifecycle."""
import tempfile
import unittest
from pathlib import Path
from uuid import uuid4

from mailcheck import auto_bid_queue as q, db, native_sourcing as sheets, sourcing_filters


def uid():
    return str(uuid4())


class AutoBidComplexTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "workspace.sqlite"
        self.conn = db.connect(self.path)
        self.addCleanup(self.conn.close)
        self.a = db.add_account(self.conn, label="A", email="a@example.test")
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('EW','2026-01-01')")
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('Sam','2026-01-01')")
        self.conn.execute("INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date) VALUES(1,?,'A','2020-01-01')", (self.a,))
        self.conn.execute("INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date) VALUES(2,?,'A','2020-01-01')", (self.a,))
        self.conn.commit()
        onepage_book = sheets.create_book(self.conn, 1)
        self.onepage_tab = sheets.create_tab(self.conn, onepage_book, self.a, "A")
        complex_book = sheets.create_book(self.conn, 2)
        self.complex_tab = sheets.create_tab(self.conn, complex_book, self.a, "A")
        self.gen = q.credential_scope(self.conn, self.a, 2)
        self.scope = dict(bidder_id=2, account_generation=self.gen, device_id="complex-device")
        self.item = dict(clientItemId="job-1", company="Acme", role="Engineer",
                         applyUrl="https://careers.example.test/apply/acme-engineer",
                         applicationType="complex", applicationVariant="hosted")

    def ingest(self, *items, batch=None):
        return q.ingest_complex(self.conn, self.a, {"batchId":batch or uid(),"jobs":list(items),"source":"jobright"}, **self.scope)

    def test_accepted_job_docks_into_the_assigned_bidders_sheet_without_pilot_mode(self):
        self.assertEqual("disabled", q.get_mode(self.conn, self.a))
        result = self.ingest(self.item)
        self.assertEqual([{"clientItemId":"job-1","queueItemId":result["accepted"][0]["queueItemId"],"status":"submitted"}],
                          result["accepted"])
        rows = self.conn.execute("SELECT status,category,tab_id FROM auto_bid_jobs").fetchall()
        self.assertEqual(1, len(rows))
        self.assertEqual(("submitted","complex",self.complex_tab), tuple(rows[0]))
        self.assertEqual(0, len(q.row_statuses(self.conn, self.onepage_tab)))
        cells = self.conn.execute("""SELECT c.value FROM native_cells c JOIN native_columns col ON col.id=c.column_id
            WHERE col.tab_id=? AND col.kind='link'""", (self.complex_tab,)).fetchall()
        self.assertEqual([("https://careers.example.test/apply/acme-engineer",)], [tuple(row) for row in cells])

    def test_duplicate_batch_replay_and_previously_submitted_dedupe(self):
        batch = uid()
        result = self.ingest(self.item, batch=batch)
        self.assertEqual(result, self.ingest(self.item, batch=batch))
        second = self.ingest(self.item | dict(clientItemId="job-2"))
        self.assertEqual("previously_applied", second["skipped"][0]["reason"])

    def test_link_already_present_on_the_sheet_is_skipped_as_already_queued(self):
        columns = {r["kind"]: r["id"] for r in self.conn.execute(
            "SELECT id,kind FROM native_columns WHERE tab_id=?", (self.complex_tab,))}
        from mailcheck.sourcing_structure import insert_rows
        row_id, = insert_rows(self.conn, self.complex_tab, 1, work_date=sheets._chicago_today())
        self.conn.execute("INSERT INTO native_cells(row_id,column_id,value) VALUES(?,?,?)",
                          (row_id, columns["link"], self.item["applyUrl"]))
        self.conn.commit()
        result = self.ingest(self.item)
        self.assertEqual("already_queued", result["skipped"][0]["reason"])

    def test_company_and_role_blocking_still_applies(self):
        sourcing_filters.add_company(self.conn, "Acme")
        self.conn.commit()
        result = self.ingest(self.item)
        self.assertEqual("blocked_company", result["skipped"][0]["reason"])

    def test_non_complex_application_type_is_rejected(self):
        result = self.ingest(self.item | dict(applicationType="one-page"))
        self.assertEqual("unsupported_application", result["skipped"][0]["reason"])

    def test_bidder_without_an_active_assignment_is_rejected(self):
        with self.assertRaises(q.QueueError):
            q.ingest_complex(self.conn, self.a, {"batchId":uid(),"jobs":[self.item],"source":"jobright"},
                              **(self.scope | dict(bidder_id=99)))
