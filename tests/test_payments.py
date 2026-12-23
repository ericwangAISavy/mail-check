"""Real SQLite accounting, dated assignments, settlements and server permissions."""
from tests.web_client import sign_in_bidder
import tempfile
import unittest
from datetime import date, datetime, timezone
from pathlib import Path
from unittest.mock import patch

from mailcheck import config, db, payments
from mailcheck.models import Classification, NormalizedMessage
from mailcheck.web.app import create_app
from tests.web_client import TestClient


def mark_checked(conn, tab_id, link_prefix):
    """Test fixture: check the tab's jobs whose link starts with link_prefix."""
    conn.execute("""INSERT INTO native_cells(row_id,column_id,value)
        SELECT r.id, cc.id, 'true' FROM native_rows r
        JOIN native_columns lc ON lc.tab_id=r.tab_id AND lc.kind='link'
        JOIN native_cells l ON l.row_id=r.id AND l.column_id=lc.id AND l.value LIKE ? || '%'
        JOIN native_columns cc ON cc.tab_id=r.tab_id AND cc.kind='check'
        WHERE r.tab_id=?
        ON CONFLICT(row_id,column_id) DO UPDATE SET value='true'""", (link_prefix, tab_id))
    conn.commit()


class PaymentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.path = self.root / "mail.db"
        self.conn = db.connect(self.path)
        self.addCleanup(self.conn.close)
        for name, value in (("db_path", self.path), ("config_dir", self.root), ("config_path", self.root / "config.toml")):
            active = patch.object(config, name, return_value=value)
            active.start(); self.addCleanup(active.stop)
        active = patch.object(payments, "today", return_value=date(2026, 10, 20))
        active.start(); self.addCleanup(active.stop)
        self.account = db.add_account(self.conn, label="personal", email="me@example.test")
        self.other = db.add_account(self.conn, label="work", email="work@example.test")
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('Alex','2026-01-01')")
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('Blair','2026-01-01')")
        self.conn.commit()
        self.client = TestClient(create_app())
        self.addCleanup(self.client.close)

    def assign(self, who=1, account=None, start=date(2026,10,12), end=None):
        payments.assign(self.conn, who, payments.AssignmentBody(account_id=account or self.account, start_date=start, end_date=end))
        self.conn.commit()

    def message(self, key, stamp="2026-10-13T01:00:00+00:00", category="application_ack", account=None):
        msg = NormalizedMessage(account_id=account or self.account, account_label="personal", message_id=key, uid=key, folder="INBOX", from_addr="hr@example.test", from_name="HR", subject="Received", date_utc=datetime.fromisoformat(stamp) if stamp else None, body="Thanks")
        pk = db.upsert_message(self.conn, msg)
        db.save_classification(self.conn, pk, Classification(category=category), "model", "v1")
        return pk

    def report(self, week=date(2026,10,12)):
        result = payments.report(self.conn, week, admin=True)
        self.conn.commit()
        return result

    def test_received_today_uses_chicago_day_and_unique_receipts_across_accounts(self):
        with patch.object(payments, 'today', return_value=date(2026,10,12)):
            self.message('before', '2026-10-12T04:59:59Z')
            self.message('start', '2026-10-12T05:00:00Z')
            self.message('start', '2026-10-12T05:00:00Z')
            self.message('end', '2026-10-13T04:59:59Z', account=self.other)
            self.message('after', '2026-10-13T05:00:00Z')
            self.message('noise', '2026-10-12T12:00:00Z', category='noise')
            self.assertEqual(payments.received_today(self.conn), 2)

    def test_multi_account_daily_weekly_and_repeated_fetch_counts(self):
        self.assign(); self.assign(account=self.other)
        self.message("one"); self.message("one"); self.message("two", account=self.other)
        self.message("unrelated", category="interview_invite")
        row = self.report()["bidders"][0]
        self.assertEqual(row["daily"], [2,0,0,0,0,0,0])
        self.assertEqual(row["received_reply_total"], 2)
        db.set_handled(self.conn, 1, True)
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"], 2)

    def test_transfer_uses_receipt_date_and_rejects_overlaps(self):
        self.assign(end=date(2026,10,14))
        self.assign(who=2, start=date(2026,10,15))
        self.message("before", "2026-10-14T15:00:00Z")
        self.message("after", "2026-10-15T15:00:00Z")
        self.assertEqual([b["received_reply_total"] for b in self.report()["bidders"]], [1,1])
        with self.assertRaisesRegex(ValueError, "already has an assignment"):
            self.assign(who=2, start=date(2026,10,15), end=date(2026,10,15))

    def test_week_boundary_and_dst_use_chicago_calendar_days(self):
        self.assign(start=date(2026,10,1))
        self.message("sunday", "2026-11-02T05:59:59Z")
        self.message("monday", "2026-11-02T06:00:00Z")
        row = self.report(date(2026,10,26))["bidders"][0]
        self.assertEqual(row["daily"], [0,0,0,0,0,0,1])
        self.assertEqual(self.report(date(2026,11,2))["bidders"][0]["daily"][0],1)

    def test_reclassification_changes_count_without_double_counting(self):
        self.assign(); pk=self.message("one")
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],1)
        db.save_classification(self.conn,pk,Classification(category="other"),"model","v1")
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],0)
        db.save_classification(self.conn,pk,Classification(category="application_ack"),"model","v1")
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],1)

    def test_counts_survive_retention_and_account_deletion_without_id_reuse(self):
        self.assign(); self.message("one")
        db.prune_messages(self.conn,before_iso="2027-01-01")
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],1)
        db.remove_account(self.conn,"personal")
        new=db.add_account(self.conn,label="replacement",email="new@example.test")
        self.assertNotEqual(new,self.account)
        self.message("one",account=new)
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],1)
        self.assertEqual(self.report()["unassigned"],1)

    def test_manual_payment_snapshot_and_idempotency(self):
        self.assign(); self.message("one"); self.add_verified_checks(1, self.account, 1)
        body=payments.PayBody(week=date(2026,10,12),expected_count=1,amount="125.50",note="Bank ref 123")
        payments.record_payment(self.conn,1,body); self.conn.commit()
        paid=self.report()["bidders"][0]["payment"]
        self.assertEqual(paid["amount_cents"],12550)
        self.assertEqual(paid["application_count"],1)
        self.message("late")
        self.assertEqual(self.report()["bidders"][0]["payment"],paid)
        with self.assertRaises(ValueError): payments.record_payment(self.conn,1,body)
        with self.assertRaisesRegex(ValueError,"recorded payment"):
            self.assign(who=1, account=self.other)
        self.assign(who=2, account=self.other)

    def test_reject_current_week_stale_count_invalid_amount_and_dates(self):
        self.assign(); self.message("one")
        for body in ({"week":"2026-10-19","expected_count":0,"amount":"10"}, {"week":"2026-10-12","expected_count":9,"amount":"10"}):
            response=self.client.post('/api/payments/bidders/1/paid',json=body)
            self.assertEqual(response.status_code,400,response.text)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid',json={"week":"2026-10-12","expected_count":1,"amount":"1.001"}).status_code,422)
        self.assertEqual(self.client.get('/api/payments?week=9999-12-31').status_code,422)

    def test_guest_reads_all_totals_but_cannot_modify_any_accounting_data(self):
        self.assign(); self.message("one")
        sign_in_bidder(self.client)
        report=self.client.get('/api/payments?week=2026-10-12')
        self.assertEqual(report.status_code,200)
        self.assertEqual([b["name"] for b in report.json()["bidders"]],["Alex"])
        self.assertEqual(report.json()["accounts"],[])
        self.assertEqual(self.client.get('/payments').status_code,200)
        for route in ('/api/payments/bidders','/api/payments/bidders/1','/api/payments/bidders/1/assignments','/api/payments/assignments/1/end','/api/payments/bidders/1/paid','/api/payments/bidders/1/remove'):
            self.assertEqual(self.client.post(route,json={}).status_code,403)

    def sheets_for(self, bidder_id):
        return self.conn.execute("SELECT t.account_id,t.archived FROM native_tabs t JOIN native_books b ON b.id=t.book_id WHERE b.bidder_id=?", (bidder_id,)).fetchall()

    def test_assigning_an_account_creates_its_profile_sheet(self):
        self.assertEqual(self.client.post('/api/payments/bidders',json={"name":"Casey"}).status_code,200)
        self.assertEqual(self.client.post('/api/payments/bidders/3/assignments',json={"account_id":self.account,"start_date":"2026-10-12"}).status_code,200)
        self.assertEqual([(row["account_id"], row["archived"]) for row in self.sheets_for(3)], [(self.account, 0)])
        # A later assignment of the same account never duplicates the sheet.
        self.client.post('/api/payments/assignments/1/end',json={"end_date":"2026-10-25"})
        self.assertEqual(self.client.post('/api/payments/bidders/3/assignments',json={"account_id":self.account,"start_date":"2026-10-26"}).status_code,200)
        self.assertEqual(len(self.sheets_for(3)), 1)

    def test_future_assignments_get_their_sheet_now_and_archived_or_ended_ones_are_left_alone(self):
        from mailcheck import native_sourcing as sheets
        self.assertEqual(self.client.post('/api/payments/bidders',json={"name":"Casey"}).status_code,200)
        self.assertEqual(self.client.post('/api/payments/bidders/3/assignments',json={"account_id":self.account,"start_date":"2026-10-27"}).status_code,200)
        self.assertEqual(len(self.sheets_for(3)), 1)  # starts later, already has its sheet
        self.conn.execute("UPDATE native_tabs SET archived=1"); self.conn.commit()
        self.assertEqual(sheets.ensure_assigned_sheets(self.conn, "2026-10-28"), [])
        self.assertEqual([row["archived"] for row in self.sheets_for(3)], [1])
        self.conn.execute("DELETE FROM native_tabs"); self.conn.execute("UPDATE bidder_assignments SET end_date='2026-10-27'"); self.conn.commit()
        self.assertEqual(sheets.ensure_assigned_sheets(self.conn, "2026-10-28"), [])  # ended: no sheet

    def test_upgrade_creates_missing_sheets_for_every_open_assignment(self):
        from mailcheck import native_sourcing as sheets
        self.assertEqual(self.client.post('/api/payments/bidders',json={"name":"Casey"}).status_code,200)
        self.assertEqual(self.client.post('/api/payments/bidders/3/assignments',json={"account_id":self.account,"start_date":"2026-10-12"}).status_code,200)
        self.conn.execute("DELETE FROM native_tabs"); self.conn.execute("DELETE FROM native_books"); self.conn.commit()
        sheets.migrate(self.conn)
        self.assertEqual([row["account_id"] for row in self.sheets_for(3)], [self.account])

    def test_admin_creates_bidder_assigns_accounts_and_records_manual_amount(self):
        self.message("one")
        self.assertEqual(self.client.post('/api/payments/bidders',json={"name":"Casey"}).status_code,200)
        self.assertEqual(self.client.post('/api/payments/bidders/3/assignments',json={"account_id":self.account,"start_date":"2026-10-12"}).status_code,200)
        self.add_verified_checks(3, self.account, 1)
        response=self.client.post('/api/payments/bidders/3/paid',json={"week":"2026-10-12","expected_count":1,"amount":"42.05"})
        self.assertEqual(response.status_code,200,response.text)
        response=self.client.get('/api/payments?week=2026-10-12').json()
        self.assertEqual(next(b for b in response["bidders"] if b["id"]==3)["payment"]["amount_cents"],4205)

    def test_bidder_removal_refreshes_sourcing_and_preserves_history(self):
        from mailcheck import native_sourcing
        self.assign(); self.message("one"); self.add_verified_checks(1, self.account, 1)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid', json={
            "week": "2026-10-12", "expected_count": 1, "amount": "10"}).status_code, 200)
        book = native_sourcing.create_book(self.conn, 1)
        response = self.client.post('/api/payments/bidders/1/remove', json={})
        self.assertEqual(response.status_code, 200, response.text)
        index = self.client.get('/api/sourcing').json()
        self.assertNotIn(1, [b["id"] for b in index["bidders"]])
        retained=next(b for b in index['books'] if b['bidder_id']==1)
        self.assertTrue(retained['removed_at'])
        self.assertTrue(all(tab['archived'] for tab in retained['tabs']))
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM bidder_payments WHERE bidder_id=1').fetchone()[0], 1)
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM native_tabs WHERE book_id=? AND archived=1', (book,)).fetchone()[0], 1)
        self.assertEqual(self.conn.execute('SELECT login_enabled FROM bidders WHERE id=1').fetchone()[0], 0)
        self.assertEqual(self.client.post('/api/payments/bidders/1/remove', json={}).status_code, 404)
        self.assertEqual(self.client.post('/api/payments/bidders', json={"name": "New bidder"}).status_code, 200)
        index = self.client.get('/api/sourcing').json()
        self.assertIn("New bidder", [b["name"] for b in index["books"]])

    def test_end_assignment_api_protects_paid_periods(self):
        self.assign(); self.message("one"); self.add_verified_checks(1, self.account, 1)
        paid=self.client.post('/api/payments/bidders/1/paid',json={"week":"2026-10-12","expected_count":1,"amount":"10"})
        self.assertEqual(paid.status_code,200)
        self.assertEqual(self.client.post('/api/payments/assignments/1/end',json={"end_date":"2026-10-14"}).status_code,400)
        self.assertEqual(self.client.post('/api/payments/assignments/1/end',json={"end_date":"2026-10-18"}).status_code,200)

    def test_edit_and_remove_assignment_recalculate_totals_without_deleting_receipts(self):
        self.assign(); self.message("one")
        url='/api/payments/assignments/1'
        response=self.client.post(url,json={"account_id":self.other,"start_date":"2026-10-12","end_date":"2026-10-14"})
        self.assertEqual(response.status_code,200,response.text)
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],0)
        self.assertEqual(self.client.post(url,json={"account_id":self.account,"start_date":"2026-10-12","end_date":None}).status_code,200)
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],1)
        self.assertEqual(self.client.post(url+'/remove',json={}).status_code,200)
        self.assertEqual(self.report()["bidders"][0]["received_reply_total"],0)
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM application_receipts').fetchone()[0],1)
        self.assertEqual(self.client.post(url+'/remove',json={}).status_code,404)

    def test_remove_paid_week_assignments_preserves_settlements_emails_and_job_sheets(self):
        self.assign()
        self.assign(account=self.other, end=date(2026,10,14))
        self.message("personal-receipt")
        self.message("work-receipt", account=self.other)
        self.add_verified_checks(1, self.account, 2)
        self.add_verified_checks(1, self.other, 1)
        response = self.client.post('/api/payments/bidders/1/paid', json={
            "week":"2026-10-12", "expected_count":3, "amount":"125.50", "note":"Already transferred"})
        self.assertEqual(response.status_code, 200, response.text)
        saved_payment = self.report()["bidders"][0]["payment"]
        preserved_tables = ('messages', 'application_receipts', 'native_books', 'native_tabs', 'native_rows', 'native_cells')
        before = {table:self.conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] for table in preserved_tables}
        assignments = self.conn.execute('SELECT id FROM bidder_assignments ORDER BY id').fetchall()
        for assignment in assignments:
            response = self.client.post(f'/api/payments/assignments/{assignment[0]}/remove', json={})
            self.assertEqual(response.status_code, 200, response.text)
        row = self.report()["bidders"][0]
        self.assertEqual(row["assignments"], [])
        self.assertEqual(row["total"], 0)
        self.assertEqual(row["payment"], saved_payment)
        self.assertEqual(row["payable_amount_cents"], 12550)
        self.assertEqual(saved_payment["application_count"], 3)
        self.assertEqual({table:self.conn.execute(f'SELECT COUNT(*) FROM {table}').fetchone()[0] for table in preserved_tables}, before)

    def test_shared_account_creation_edit_and_unassigned_counts(self):
        self.assign(end=date(2026,10,14))
        response = self.client.post('/api/payments/bidders/2/assignments', json={
            "account_id": self.account, "start_date": "2026-10-12"})
        self.assertEqual(response.status_code, 200, response.text)
        response = self.client.post('/api/payments/assignments/1', json={
            "account_id": self.account, "start_date": "2026-10-12", "end_date": None})
        self.assertEqual(response.status_code, 200, response.text)
        self.message("shared")
        self.message("unassigned", account=self.other)
        result = self.report()
        self.assertEqual([b["total"] for b in result["bidders"]], [0, 0])
        self.assertEqual(result["unallocated_daily"][0], 1)
        self.assertEqual(result["unassigned"], 1)
        self.assertEqual(result["daily"], [1, 0, 0, 0, 0, 0, 0])
        duplicate = self.client.post('/api/payments/bidders/2/assignments', json={
            "account_id": self.account, "start_date": "2026-10-13"})
        self.assertEqual(duplicate.status_code, 400)

    def add_checks(self, who, account, count, day="2026-10-12"):
        from mailcheck import native_sourcing as sheets
        book = sheets.create_book(self.conn, who)
        existing = self.conn.execute("SELECT id FROM native_tabs WHERE book_id=? AND account_id=?", (book, account)).fetchone()
        tab_id = existing[0] if existing else sheets.create_tab(self.conn, book, account, "Applications")
        tab = sheets.owned(self.conn, tab_id, {"role": "admin"})
        base = sheets.snapshot(self.conn, tab)
        prefix = f"https://jobs.test/{who}/{account}/{base['revision']}/"
        sheets.append(self.conn, tab, f"checks-{who}-{account}-{base['revision']}", base["revision"],
            # Different companies: a profile takes no new links once it completed enough at one.
            [[f"Acme{who}x{base['revision']}x{i}", "Engineer", f"{prefix}{i}"] for i in range(count)], work_date=day)
        # Pasted rows never carry a check, so mark these jobs checked directly.
        mark_checked(self.conn, tab_id, prefix)

    def add_verified_checks(self, who, account, count, day="2026-10-12"):
        from mailcheck import sourcing_activity

        self.add_checks(who, account, count, day)
        stamp = datetime.fromisoformat(f'{day}T18:00:00+00:00')
        rows = self.conn.execute(sourcing_activity._CHECKED_ROWS + " AND b.bidder_id=? AND t.account_id=? AND r.work_date=?",
                                 (who, account, day)).fetchall()
        for row in rows:
            sourcing_activity.confirm(self.conn, row['row_id'], stamp, f"verified-{row['row_id']}")
        self.conn.commit()

    def test_payment_report_workload_uses_live_assigned_sheets_and_carryover(self):
        from mailcheck import native_sourcing as sheets

        self.assign()
        self.assign(who=2)
        self.add_checks(1, self.account, 1, day="2026-10-19")
        self.add_checks(2, self.account, 1, day="2026-10-20")
        self.conn.execute("""INSERT OR REPLACE INTO sourcing_check_activity
            (row_id,bidder_id,account_id,work_date,detected_at,source)
            SELECT c.row_id,1,?,'2026-10-19','2026-10-21T02:00:00+00:00','manual-edit'
            FROM native_cells c WHERE c.value LIKE 'https://jobs.test/1/%'""", (self.account,))
        self.conn.commit()
        tab = self.conn.execute("""SELECT t.* FROM native_tabs t
            JOIN native_books b ON b.id=t.book_id WHERE b.bidder_id=1 AND t.account_id=?""",
            (self.account,)).fetchone()
        sheets.append(self.conn, tab, "carryover-links", str(tab["revision"]),
                      [["Acme", "Engineer", "https://jobs.test/carryover"],
                       ["Acme", "Engineer", "https://jobs.test/expired"]], work_date="2026-10-18")
        self.conn.execute("""UPDATE native_rows SET created_at=1 WHERE id IN
            (SELECT row_id FROM native_cells WHERE value='https://jobs.test/expired')""")
        self.conn.commit()
        current = self.client.get("/api/payments?refresh=false").json()
        alex, blair = current["bidders"]
        self.assertEqual(alex["checked_daily"][:2], [1, 0])
        self.assertEqual(alex["workload_checked_daily"][:2], [0, 1])
        self.assertEqual(alex["account_breakdown"][0]["workload_checked_daily"][:2], [0, 1])
        self.assertEqual(alex["daily"][:2], [0, 0])
        self.assertEqual(alex["workload_todo"], 1)
        self.assertEqual(alex["account_breakdown"][0]["workload_todo"], 1)
        self.assertEqual(blair["workload_todo"], 0)
        historical = self.client.get("/api/payments?refresh=false&week=2026-10-12").json()
        self.assertNotIn("workload_todo", historical["bidders"][0])
        projected = payments.bidder_report(current, 2, {"payment_visible": False, "other_work_visible": True})
        self.assertNotIn("workload_todo", projected["bidders"][0])
        self.assertEqual(projected["bidders"][1]["workload_todo"], 0)

    def test_shared_receipts_are_allocated_by_account_day_weights_and_rounded_to_total(self):
        self.assign(); self.assign(who=2)
        self.add_checks(1, self.account, 11)
        self.add_checks(2, self.account, 75)
        for i in range(105):
            self.message(str(i))
        result = self.report()
        self.assertEqual([b["daily"][0] for b in result["bidders"]], [13, 92])
        self.assertEqual(result["daily"][0], 105)
        self.assertEqual(result["unallocated_daily"][0], 0)
        self.assertEqual(result["unallocated_email_daily"][0], 105)
        self.conn.execute("""INSERT INTO sourcing_check_activity(row_id,bidder_id,account_id,work_date,source,confirmed_at,message_id)
            SELECT r.id,b.bidder_id,t.account_id,r.work_date,'confirmation','2026-10-12T18:00:00+00:00',r.id
            FROM native_rows r JOIN native_tabs t ON t.id=r.tab_id JOIN native_books b ON b.id=t.book_id
            JOIN native_columns col ON col.tab_id=t.id AND col.kind='check'
            JOIN native_cells c ON c.row_id=r.id AND c.column_id=col.id AND c.value='true'""")
        self.conn.commit()
        verified = self.report()['bidders']
        self.assertEqual([b['verified_daily'][0] for b in verified], [11, 75])
        self.assertEqual([b['allocated_email_daily'][0] for b in verified], [13, 92])
        # Bidder-scoped reports must use all competitors' weights before filtering.
        scoped = payments.report(self.conn, date(2026,10,12), bidder_id=1)
        self.conn.commit()
        self.assertEqual(scoped["daily"][0], 13)
        self.assertEqual([b["id"] for b in scoped["bidders"]], [1])
        payment = self.client.post('/api/payments/bidders/1/paid', json={
            "week":"2026-10-12", "expected_count":11, "amount":"10"})
        self.assertEqual(payment.status_code, 200, payment.text)
        self.assertEqual(self.report()["bidders"][0]["payment"]["application_count"], 11)

    def test_allocated_email_number_deduplicates_across_weeks_independently_of_payroll(self):
        self.assign(start=date(2026,10,5))
        self.add_verified_checks(1, self.account, 1)
        self.conn.executemany("""INSERT INTO application_receipts(account_id,message_id,received_at,category,company,role,job_refs)
            VALUES(?,?,?,'application_ack','Acme','Engineer',?)""", [
                (self.account,'first','2026-10-06T18:00:00+00:00','["100"]'),
                (self.account,'duplicate','2026-10-12T18:00:00+00:00','["100"]'),
                (self.account,'separate','2026-10-12T18:01:00+00:00','["200"]'),
                (self.account,'separate-2','2026-10-13T18:00:00+00:00','["300"]'),
            ])
        payments.save_rate(self.conn, 1, payments.RateBody(pay_per_bid='0.05',adjustment_percent='0'))
        self.conn.commit()
        old = payments.report(self.conn,date(2026,10,5),read_only=True)['bidders'][0]
        current = payments.report(self.conn,date(2026,10,12),read_only=True)['bidders'][0]
        self.assertEqual(sum(old['allocated_email_daily']), 1)
        self.assertEqual(sum(current['allocated_email_daily']), 2)
        self.assertEqual(current['payroll_application_count'], 1)
        self.assertEqual(current['calculated_amount_cents'], 5)

    def test_shared_weights_do_not_mix_accounts_and_zero_weight_gets_zero(self):
        self.assign(); self.assign(who=2)
        self.assign(account=self.other); self.assign(who=2, account=self.other)
        self.add_checks(1, self.account, 1)
        self.add_checks(2, self.other, 1)
        for i in range(3): self.message(f"a{i}")
        for i in range(7): self.message(f"b{i}", account=self.other)
        self.message("no-checks-next-day", "2026-10-13T15:00:00+00:00")
        result = self.report()
        self.assertEqual(result["unallocated_daily"][1], 1)
        self.assertEqual([b["total"] for b in result["bidders"]], [3, 7])
        self.assertEqual(result["daily"][0], 10)

    def test_two_shared_accounts_use_separate_contributors_before_summing_bidder_estimates(self):
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('Casey','2026-01-01')")
        self.assign(); self.assign(account=self.other)
        self.assign(who=2); self.assign(who=3, account=self.other)
        # Alex shares A with Blair and B with Casey. Neither account's weights
        # or receipt totals may enter the other account's allocation.
        self.add_checks(1, self.account, 1)
        self.add_checks(2, self.account, 3)
        self.add_checks(1, self.other, 3)
        self.add_checks(3, self.other, 1)
        for i in range(100): self.message(f"a-{i}")
        for i in range(40): self.message(f"b-{i}", account=self.other)
        result = self.report()
        rows = {b['id']: b for b in result['bidders']}
        # A: 25/75; B: 30/10. Alex receives 25 + 30, not a pooled share.
        self.assertEqual([rows[i]['daily'][0] for i in (1, 2, 3)], [55, 75, 10])
        self.assertEqual([rows[i]['checked_daily'][0] for i in (1, 2, 3)], [4, 3, 1])
        accounts = {a['account_id']: a for a in rows[1]['account_breakdown']}
        self.assertEqual(accounts[self.account]['daily'], [25,0,0,0,0,0,0])
        self.assertEqual(accounts[self.other]['daily'], [30,0,0,0,0,0,0])
        self.assertEqual(accounts[self.account]['checked_daily'], [1,0,0,0,0,0,0])
        self.assertEqual(accounts[self.other]['checked_daily'], [3,0,0,0,0,0,0])
        self.assertEqual(sum(a['total'] for a in accounts.values()), 55)
        self.assertEqual(rows[1]['total'], 55)
        self.assertEqual(result['daily'][0], 140)
        self.assertEqual(result['unallocated_daily'][0], 0)
        scoped = payments.report(self.conn, date(2026,10,12), bidder_id=1)
        self.assertEqual(scoped['bidders'][0]['daily'][0], 55)

    def test_payroll_count_sums_verified_links_across_assigned_accounts(self):
        self.assign(); self.assign(account=self.other)
        self.add_verified_checks(1, self.account, 2)
        self.add_verified_checks(1, self.other, 3)
        for i in range(9): self.message(f"received-{i}")
        row = self.report()["bidders"][0]
        self.assertEqual(row["application_total"], 9)
        self.assertEqual(row["checked_daily"][0], 5)
        response = self.client.post('/api/payments/bidders/1/paid', json={
            "week":"2026-10-12", "expected_count":5, "amount":"10"})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.report()["bidders"][0]["payment"]["application_count"], 5)

    def test_allocation_rounding_is_deterministic_for_ties(self):
        self.assign(); self.assign(who=2)
        self.add_checks(1, self.account, 1); self.add_checks(2, self.account, 1)
        self.message("one")
        self.assertEqual([b["received_reply_total"] for b in self.report()["bidders"]], [1, 0])

    def test_edit_rejects_same_bidder_overlaps_and_invalid_dates(self):
        self.assign(end=date(2026,10,14));self.assign(start=date(2026,10,15))
        for body in ({"account_id":self.account,"start_date":"2026-10-12","end_date":None},
                     {"account_id":self.account,"start_date":"2026-10-14","end_date":"2026-10-12"}):
            self.assertEqual(self.client.post('/api/payments/assignments/1',json=body).status_code,400)
        self.assertEqual(self.conn.execute('SELECT end_date FROM bidder_assignments WHERE id=1').fetchone()[0],'2026-10-14')

    def test_paid_weeks_protect_edits_but_allow_assignment_removal(self):
        self.assign();self.message("one");self.add_verified_checks(1, self.account, 1)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid',json={"week":"2026-10-12","expected_count":1,"amount":"10"}).status_code,200)
        url='/api/payments/assignments/1'
        for body in ({"account_id":self.account,"start_date":"2026-10-13","end_date":None},
                     {"account_id":self.other,"start_date":"2026-10-12","end_date":None}):
            self.assertEqual(self.client.post(url,json=body).status_code,400)
        self.assertEqual(self.client.post(url,json={"account_id":self.account,"start_date":"2026-10-12","end_date":"2026-10-18"}).status_code,200)
        self.assertEqual(self.client.post(url,json={"account_id":self.account,"start_date":"2026-10-12","end_date":None}).status_code,200)
        self.assertEqual(self.client.post(url+'/remove',json={}).status_code,200)
        self.assertEqual(self.client.post(url+'/remove',json={}).status_code,404)

    def test_guest_cannot_edit_or_remove_assignments(self):
        self.assign()
        sign_in_bidder(self.client)
        for route in ('/api/payments/assignments/1','/api/payments/assignments/1/remove'):
            self.assertEqual(self.client.post(route,json={}).status_code,403)

    def test_preassigned_links_count_on_confirmation_day_and_allocate_shared_receipts(self):
        from mailcheck import sourcing_activity as activity
        self.assign(); self.assign(who=2)
        self.add_checks(1,self.account,1,day='2026-10-11')
        self.add_checks(2,self.account,3,day='2026-10-11')
        for row in self.conn.execute(activity._CHECKED_ROWS).fetchall():
            activity.confirm(self.conn,row['row_id'],datetime(2026,10,13,1,tzinfo=timezone.utc),'receipt-'+row['row_id'])
        for i in range(20): self.message('confirmation-'+str(i))
        report = self.report()
        self.assertEqual([b['checked_daily'][0] for b in report['bidders']],[1,3])
        self.assertEqual([b['daily'][0] for b in report['bidders']],[5,15])
        self.assertEqual(report['unallocated_daily'][0],0)
        self.assertEqual(report['checked_daily'][0],4)
        # Cross-week work is counted once, on the Chicago confirmation date.
        previous = self.report(date(2026,10,5))
        self.assertEqual(previous['checked_daily'],[0]*7)
        scoped = payments.report(self.conn,date(2026,10,12),bidder_id=1)
        self.assertEqual(scoped['bidders'][0]['checked_daily'][0],1)
        self.assertEqual(scoped['bidders'][0]['daily'][0],5)

    def test_completion_day_requires_assignment_on_that_day_and_survives_rechecks(self):
        from mailcheck import sourcing_activity as activity
        self.assign(start=date(2026,10,13)); self.assign(who=2,end=date(2026,10,12))
        self.add_checks(1,self.account,1)
        self.add_checks(2,self.account,1)
        for row in self.conn.execute(activity._CHECKED_ROWS).fetchall():
            activity.confirm(self.conn,row['row_id'],datetime(2026,10,13,4,59,tzinfo=timezone.utc),'receipt-'+row['row_id'])
        self.assertEqual(self.report()['checked_daily'],[1,0,0,0,0,0,0])
        for row in self.conn.execute(activity._CHECKED_ROWS).fetchall():
            activity.confirm(self.conn,row['row_id'],datetime(2026,10,13,6,tzinfo=timezone.utc),'receipt-'+row['row_id'])
        report = self.report()
        self.assertEqual([b['checked_daily'][1] for b in report['bidders']],[1,0])
        self.assertEqual(report['checked_daily'],[0,1,0,0,0,0,0])

    def test_wallet_save_validation_permissions_and_rename_preservation(self):
        address='0x6A33C5254C47DEfE820d93EAa2F4bd7ab9C378BD'
        response=self.client.post('/api/payments/bidders/1/wallet',json={'wallet_network':'usdt.bep20','wallet_address':address})
        self.assertEqual(response.status_code,200,response.text)
        row=self.client.get('/api/payments').json()['bidders'][0]
        self.assertEqual((row['wallet_network'],row['wallet_address']),('USDT.BEP20',address))
        self.client.post('/api/payments/bidders/1',json={'name':'Renamed'})
        self.assertEqual(self.conn.execute('SELECT wallet_address FROM bidders WHERE id=1').fetchone()[0],address)
        for invalid in ('0x123','bad\naddress','0x'+'g'*40):
            self.assertEqual(self.client.post('/api/payments/bidders/1/wallet',json={'wallet_address':invalid}).status_code,422)
        self.assertEqual(self.client.post('/api/payments/bidders/1/wallet',json={'wallet_address':''}).status_code,200)
        self.assertEqual(self.conn.execute('SELECT wallet_address FROM bidders WHERE id=1').fetchone()[0],'')
        sign_in_bidder(self.client,1)
        self.assertEqual(self.client.post('/api/payments/bidders/1/wallet',json={'wallet_address':address}).status_code,403)
        self.assertNotIn('wallet_address',self.client.get('/api/payments').json()['bidders'][0])

    def test_bidder_rate_calculates_money_with_adjustment_and_manual_week_override(self):
        self.assign()
        for i in range(309):self.message(f'rate-{i}')
        self.add_verified_checks(1, self.account, 309)
        self.assertEqual(self.client.post('/api/payments/bidders/1/rate',json={'pay_per_bid':'0.05','adjustment_percent':'20'}).status_code,200)
        row=self.client.get('/api/payments?week=2026-10-12').json()['bidders'][0]
        self.assertEqual(row['calculated_amount_cents'],1854)
        self.assertEqual(row['payable_amount_cents'],1854)
        self.assertEqual(self.client.post('/api/payments/bidders/1/amount',json={'week':'2026-10-12','expected_count':309,'amount':'22.00'}).status_code,200)
        self.assertEqual(self.client.get('/api/payments?week=2026-10-12').json()['bidders'][0]['payable_amount_cents'],2200)
        self.assertEqual(self.client.post('/api/payments/bidders/1/amount',json={'week':'2026-10-12','expected_count':308,'amount':'30'}).status_code,400)
        self.assertEqual(self.client.post('/api/payments/bidders/1/amount',json={'week':'2026-10-12','expected_count':309,'amount':None}).status_code,200)
        self.assertEqual(self.client.get('/api/payments?week=2026-10-12').json()['bidders'][0]['payable_amount_cents'],1854)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid',json={'week':'2026-10-12','expected_count':309,'amount':'18.54'}).status_code,200)
        self.client.post('/api/payments/bidders/1/rate',json={'pay_per_bid':'0.06','adjustment_percent':'20'})
        paid=self.client.get('/api/payments?week=2026-10-12').json()['bidders'][0]
        self.assertEqual(paid['calculated_amount_cents'],2225)
        self.assertEqual(paid['payable_amount_cents'],1854)
        self.assertEqual(self.client.post('/api/payments/bidders/1/amount',json={'week':'2026-10-12','expected_count':309,'amount':'25'}).status_code,400)

    def test_pay_uses_verified_links_and_preserves_paid_amount(self):
        self.assign()
        payments.save_rate(self.conn, 1, payments.RateBody(pay_per_bid="0.05", adjustment_percent="20"))
        for i in range(171): self.message(f"reply-{i}")
        row = self.report()["bidders"][0]
        # Email confirmations alone do not create payable links.
        self.assertEqual((row["total"], row["received_reply_total"], row["calculated_amount_cents"]), (171, 171, 0))
        self.add_verified_checks(1, self.account, 76)
        row = self.report()["bidders"][0]
        # Verified links generate pay without changing the received email total.
        self.assertEqual((row["total"], row["application_total"], row["calculated_amount_cents"]), (171, 171, 456))
        self.assertEqual(row["account_breakdown"][0]["total"], 171)
        with self.assertRaisesRegex(ValueError, "Counts changed"):
            payments.record_payment(self.conn, 1, payments.PayBody(week=date(2026,10,12), expected_count=171, amount="10"))
        payments.save_rate(self.conn, 1, payments.RateBody(pay_per_bid="0.05", adjustment_percent="50"))
        self.assertEqual(self.report()["bidders"][0]["calculated_amount_cents"], 570)
        payments.record_payment(self.conn, 1, payments.PayBody(week=date(2026,10,12), expected_count=76, amount="5.70"))
        recorded = self.report()["bidders"][0]["payment"]
        self.message("another-reply")
        row = self.report()["bidders"][0]
        self.assertEqual(row["received_reply_total"], 172)
        # A receipt without a link match changes only the email figure.
        self.assertEqual(row["calculated_amount_cents"], 570)
        self.assertEqual(row["payment"], recorded)
        self.assertEqual(recorded["application_count"], 76)

    def test_rate_rounding_validation_and_bidder_permissions(self):
        self.assertEqual(payments.calculate_amount('0.025',1,'0'),3)
        self.assertEqual(payments.calculate_amount('0.06',309,'20'),2225)
        self.assertIsNone(payments.calculate_amount(None,309,'20'))
        for invalid in ('-0.01','NaN','Infinity','0.0.6'):
            self.assertEqual(self.client.post('/api/payments/bidders/1/rate',json={'pay_per_bid':invalid}).status_code,422)
        sign_in_bidder(self.client,1)
        self.assertEqual(self.client.post('/api/payments/bidders/1/rate',json={'pay_per_bid':'0.05'}).status_code,403)
        self.assertEqual(self.client.post('/api/payments/bidders/1/amount',json={'week':'2026-10-12','expected_count':0,'amount':'1'}).status_code,403)

    def test_paid_amount_can_be_edited_with_history_and_stale_edit_protection(self):
        self.assign();self.message('first');self.add_verified_checks(1,self.account,1)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid',json={'week':'2026-10-12','expected_count':1,'amount':'19.70','note':'Original'}).status_code,200)
        original=self.report()['bidders'][0]['payment']
        self.message('second')
        self.add_verified_checks(1,self.account,1)
        body={'week':'2026-10-12','expected_count':2,'expected_revision':0,'amount':'18.54','note':'Corrected'}
        response=self.client.post('/api/payments/bidders/1/paid/edit',json=body)
        self.assertEqual(response.status_code,200,response.text)
        paid=self.report()['bidders'][0]['payment']
        self.assertEqual((paid['amount_cents'],paid['application_count'],paid['revision']),(1854,2,1))
        self.assertEqual(paid['paid_at'],original['paid_at'])
        audit=self.conn.execute('SELECT * FROM bidder_payment_edits').fetchall()
        self.assertEqual(len(audit),1)
        import json
        self.assertEqual(json.loads(audit[0]['before_json'])['amount_cents'],1970)
        self.assertEqual(json.loads(audit[0]['after_json'])['amount_cents'],1854)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid/edit',json=body).status_code,400)
        self.assertEqual(len(self.conn.execute('SELECT * FROM bidder_payment_edits').fetchall()),1)
        sign_in_bidder(self.client,1)
        self.assertEqual(self.client.post('/api/payments/bidders/1/paid/edit',json={**body,'expected_revision':1}).status_code,403)

    def test_viewer_reads_do_not_reconcile_or_sync_receipts(self):
        from fastapi.testclient import TestClient as WorkerClient
        with WorkerClient(create_app(worker_secret="worker-only")) as client:
            headers={"x-offerpath-worker":"worker-only","x-offerpath-viewer":"bidder","x-offerpath-bidder":"1"}
            with patch("mailcheck.web.app.sourcing_verification.verify_all") as verify, patch("mailcheck.payments.sync_receipts") as sync:
                result=client.get("/api/payments",headers=headers)
                self.assertEqual(result.status_code,200,result.text)
                self.assertEqual([b['name'] for b in result.json()['bidders']],['Alex'])
                verify.assert_not_called();sync.assert_not_called()
            self.assertEqual(client.post("/api/payments/refresh",json={},headers=headers).status_code,403)
            self.assertEqual(client.get("/api/accounts",headers=headers).status_code,403)
            self.conn.execute("UPDATE bidders SET removed_at='2026-10-28' WHERE id=1");self.conn.commit()
            self.assertEqual(client.get("/api/dashboard",headers=headers).status_code,401)

    def test_new_bidder_amounts_need_explicit_rate_and_refresh_after_rate_save(self):
        self.conn.execute("UPDATE bidders SET name='Nifemi' WHERE id=1")
        self.conn.commit()
        self.assign()
        for i in range(10):
            self.message(f'nifemi-{i}')
        self.add_verified_checks(1, self.account, 10)
        before=payments.report(self.conn,date(2026,10,12),bidder_id=1)['bidders'][0]
        self.assertEqual(before['total'],10)
        self.assertIsNone(before['calculated_amount_cents'])
        self.assertIsNone(before['payable_amount_cents'])
        self.conn.commit()
        saved=self.client.post('/api/payments/bidders/1/rate',json={'pay_per_bid':'0.05','adjustment_percent':'20'})
        self.assertEqual(saved.status_code,200,saved.text)
        after=payments.report(self.conn,date(2026,10,12),bidder_id=1)['bidders'][0]
        self.assertEqual(after['total'],10)
        self.assertEqual(after['calculated_amount_cents'],60)
        self.assertEqual(after['payable_amount_cents'],60)
        self.conn.commit()
        zero=self.client.post('/api/payments/bidders/1/rate',json={'pay_per_bid':'0','adjustment_percent':'20'})
        self.assertEqual(zero.status_code,200,zero.text)
        self.assertEqual(payments.report(self.conn,date(2026,10,12),bidder_id=1)['bidders'][0]['calculated_amount_cents'],0)

    def test_account_breakdown_merges_assignment_periods_and_includes_zero_accounts(self):
        self.assign(end=date(2026,10,12))
        self.assign(start=date(2026,10,13))
        self.assign(account=self.other)
        self.message("one")
        row=self.report()["bidders"][0]
        accounts={a["account_id"]:a for a in row["account_breakdown"]}
        self.assertEqual(len(accounts),2)
        self.assertEqual(accounts[self.account]["daily"],[1,0,0,0,0,0,0])
        self.assertEqual(accounts[self.other]["daily"],[0]*7)
        self.assertEqual(accounts[self.other]["checked_daily"],[0]*7)
        self.assertEqual(sum(a["total"] for a in accounts.values()),row["total"])

    def test_bidder_account_breakdown_does_not_expose_other_bidders_accounts(self):
        self.assign()
        self.assign(who=2,account=self.other)
        self.message("mine")
        self.message("other",account=self.other)
        sign_in_bidder(self.client,1)
        response=self.client.get('/api/payments?week=2026-10-12')
        self.assertEqual(response.status_code,200)
        bidders=response.json()["bidders"]
        self.assertEqual([b["id"] for b in bidders],[1])
        self.assertEqual([a["account_id"] for a in bidders[0]["account_breakdown"]],[self.account])
        self.assertNotIn("received_reply_total", bidders[0]["account_breakdown"][0])

    def test_report_query_count_does_not_grow_with_bidder_count(self):
        def queries():
            statements=[]
            self.conn.set_trace_callback(statements.append)
            try:
                payments.report(self.conn,date(2026,10,12),admin=True,read_only=True)
            finally:
                self.conn.set_trace_callback(None)
            return len([sql for sql in statements if sql.lstrip().upper().startswith("SELECT")])
        before=queries()
        for i in range(15):
            self.conn.execute("INSERT INTO bidders(name,created_at) VALUES(?,'2026-01-01')",(f"Extra {i}",))
        self.conn.commit()
        self.assertEqual(queries(),before)

    def test_removed_bidders_manual_checks_cannot_steal_reply_shares(self):
        self.assign(); self.assign(who=2)
        self.add_checks(1, self.account, 1)
        self.add_checks(2, self.account, 9)
        for i in range(10): self.message(f'shared-{i}')
        payments.remove_bidder(self.conn, 2)
        self.conn.commit()
        result = self.report()
        self.assertEqual(result['bidders'][0]['daily'][0], 10)
        self.assertEqual(result['bidders'][0]['total'], 10)
        self.assertEqual(sum(result['checked_daily']), 1)

    def test_zero_dollar_payment_can_be_recorded_and_edited(self):
        # Checked but never confirmed: the pay basis is 0, same as having no activity at all.
        self.assign(); self.add_checks(1, self.account, 1)
        response = self.client.post('/api/payments/bidders/1/paid', json={'week':'2026-10-12','expected_count':0,'amount':'0'})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(self.report()['bidders'][0]['payment']['amount_cents'], 0)
        edited = self.client.post('/api/payments/bidders/1/paid/edit', json={'week':'2026-10-12','expected_count':0,'expected_revision':0,'amount':'0','note':'No payment due'})
        self.assertEqual(edited.status_code, 200, edited.text)

    def test_unchanged_report_does_not_rewrite_receipt_ledger(self):
        self.assign(); self.message('unchanged')
        self.report()
        before = self.conn.total_changes
        self.report()
        self.assertEqual(self.conn.total_changes, before)

    def test_single_day_counts_use_chicago_midnight_not_source_day(self):
        from mailcheck.sourcing_verification import completed_account_counts
        self.assign(); self.add_checks(1, self.account, 1)
        row = self.conn.execute('SELECT id FROM native_rows WHERE work_date IS NOT NULL LIMIT 1').fetchone()[0]
        self.conn.execute("INSERT INTO sourcing_check_activity(row_id,bidder_id,account_id,work_date,source,confirmed_at,message_id) VALUES(?,1,?,'2026-10-12','confirmation','2026-10-13T04:59:59Z','boundary')", (row,self.account))
        counts = completed_account_counts(self.conn, '2026-10-12', '2026-10-12')
        self.assertEqual(counts, {(1,self.account,'2026-10-12'):1})
        self.conn.execute("UPDATE sourcing_check_activity SET confirmed_at='2026-10-13T05:00:00Z'")
        self.assertEqual(completed_account_counts(self.conn, '2026-10-12', '2026-10-12'), {})
        self.conn.execute("UPDATE sourcing_check_activity SET confirmed_at='invalid-legacy-time'")
        self.assertEqual(completed_account_counts(self.conn, '2026-10-12', '2026-10-12'), {(1,self.account,'2026-10-12'):1})

    def test_bidder_payment_payload_shows_both_confirmed_and_checked_counts(self):
        self.assign(); self.add_checks(1, self.account, 1)
        for i in range(3): self.message(f'private-reply-{i}')
        self.conn.commit()
        admin = self.client.get('/api/payments?week=2026-10-12').json()
        self.assertEqual(admin['bidders'][0]['daily'][0], 3)
        self.assertEqual(admin['bidders'][0]['received_reply_total'], 3)
        self.assertEqual(admin['bidders'][0]['checked_daily'][0], 1)
        self.conn.execute("INSERT INTO bidder_payments(bidder_id,week_start,application_count,amount_cents,paid_at,note) VALUES(1,'2026-10-12',3,100,'2026-10-19','Saved')")
        self.conn.execute("INSERT INTO bidder_payment_amounts VALUES(1,'2026-10-12',100,3)")
        self.conn.commit()
        sign_in_bidder(self.client,1)
        response = self.client.get('/api/payments?week=2026-10-12')
        self.assertEqual(response.status_code,200,response.text)
        payload=response.json(); row=payload['bidders'][0]
        # Bidders now see their real confirmed total (the pay basis) alongside the checked count.
        self.assertEqual(payload['daily'][0], 3)
        self.assertEqual(payload['checked_daily'][0], 1)
        self.assertEqual(row['daily'][0], 3)
        self.assertEqual(row['checked_daily'][0], 1)
        self.assertNotIn('received_reply_total',row)
        self.assertNotIn('override_application_count',row)
        self.assertNotIn('application_count',row['payment'])
        self.assertEqual(row['payment']['amount_cents'],100)
        self.assertNotIn('unallocated_daily',payload)
        for account in row['account_breakdown']:
            self.assertEqual(account['daily'][0], 3)
            self.assertEqual(account['checked_daily'][0], 1)
            self.assertNotIn('received_reply_total',account)

    def test_visibility_defaults_updates_conflicts_and_bidder_write_denied(self):
        response = self.client.get('/api/payments/visibility')
        self.assertEqual(response.status_code, 200)
        alex = response.json()['bidders'][0]
        self.assertEqual((alex['payment_visible'], alex['other_work_visible'], alex['visibility_revision']), (1, 0, 0))
        body = dict(payment_visible=False, other_work_visible=True, expected_revision=0)
        self.assertEqual(self.client.post('/api/payments/bidders/1/visibility', json=body).status_code, 200)
        self.assertEqual(self.client.post('/api/payments/bidders/1/visibility', json=body).status_code, 400)
        self.assertEqual(payments.visibility(self.conn, 1), dict(payment_visible=False, other_work_visible=True))
        sign_in_bidder(self.client)
        self.assertEqual(self.client.get('/api/payments/visibility').status_code, 403)
        self.assertEqual(self.client.post('/api/payments/bidders/1/visibility', json=body).status_code, 403)

    def test_hidden_money_and_shared_work_are_redacted_for_local_and_worker_bidders(self):
        from fastapi.testclient import TestClient as WorkerClient
        self.assign(); self.assign(who=2, account=self.other)
        self.add_verified_checks(1, self.account, 1); self.add_checks(2, self.other, 2)
        self.message('mine'); self.message('theirs', account=self.other)
        self.conn.execute("UPDATE bidders SET pay_per_bid='1',payment_visible=0,other_work_visible=1 WHERE id=1")
        self.conn.execute("UPDATE bidders SET pay_per_bid='100',wallet_address='private-wallet' WHERE id=2")
        self.conn.execute("INSERT INTO bidder_payments(bidder_id,week_start,application_count,amount_cents,paid_at,note) VALUES(2,'2026-10-12',2,9999,'2026-10-19','private-note')")
        self.conn.commit()
        sign_in_bidder(self.client)
        with WorkerClient(create_app(worker_secret='trusted')) as worker:
            headers={'x-offerpath-worker':'trusted','x-offerpath-viewer':'bidder','x-offerpath-bidder':'1'}
            for client, extra in ((self.client, {}), (worker, {'headers':headers})):
                response=client.get('/api/payments?week=2026-10-12&bidder=2', **extra)
                self.assertEqual(response.status_code,200,response.text)
                data=response.json()
                self.assertFalse(data['payment_visible'])
                # total is now the confirmed count (1 message each), not the checked count (1,2).
                self.assertEqual([b['total'] for b in data['bidders']], [1,1])
                for row in data['bidders']:
                    for field in ('pay_per_bid','gross_amount_cents','calculated_amount_cents','payable_amount_cents','amount_override_cents','deduction_daily','deduction_total_cents','wallet_address','received_reply_total'):
                        self.assertNotIn(field,row)
                    self.assertIsNone(row['payment'])
                    self.assertEqual(sum(row['daily']), 1)
                self.assertEqual(sum(data['bidders'][0]['checked_daily']), 1)
                self.assertEqual(sum(data['bidders'][1]['checked_daily']), 2)
                self.assertEqual(data['bidders'][1]['assignments'],[])
                self.assertEqual(data['bidders'][1]['account_breakdown'],[])
                with patch.object(payments,'today',return_value=date(2026,10,12)):
                    self.assertEqual(client.get('/api/applications/today',**extra).json()['applications_today'],1)
                activity=client.get('/api/payments/activity?week=2026-10-12&bidder=2',**extra).json()
                self.assertEqual([b['id'] for b in activity['bidders']],[1,2])
                self.assertNotIn('accounts',activity)
                self.assertNotIn('account_runs',activity['workday'])
                self.assertNotIn('private-wallet',response.text)
                self.assertNotIn('private-note',response.text)
            missing={k:v for k,v in headers.items() if k!='x-offerpath-bidder'}
            self.assertEqual(worker.get('/api/payments',headers=missing).status_code,401)
        self.conn.execute('UPDATE bidders SET payment_visible=1,other_work_visible=0 WHERE id=1');self.conn.commit()
        data=self.client.get('/api/payments?week=2026-10-12').json()
        self.assertTrue(data['payment_visible'])
        self.assertEqual([b['id'] for b in data['bidders']],[1])
        self.assertEqual(data['bidders'][0]['gross_amount_cents'],120)

    def test_dashboard_graphs_are_own_assignment_scoped_and_have_no_messages_or_status(self):
        from fastapi.testclient import TestClient as WorkerClient
        self.assign(end=date(2026,10,13));self.assign(who=2,account=self.other)
        self.message('mine');self.message('others',account=self.other)
        self.message('after-assignment','2026-10-14T15:00:00+00:00')
        self.conn.execute('UPDATE bidders SET other_work_visible=1 WHERE id=1');self.conn.commit()
        sign_in_bidder(self.client)
        with WorkerClient(create_app(worker_secret='trusted')) as worker:
            headers={'x-offerpath-worker':'trusted','x-offerpath-viewer':'bidder','x-offerpath-bidder':'1'}
            for client,extra in ((self.client,{}),(worker,{'headers':headers})):
                response=client.get('/api/dashboard?start=2026-10-12&end=2026-10-18&tz=America/Chicago&bidder=2',**extra)
                self.assertEqual(response.status_code,200,response.text)
                data=response.json()
                self.assertEqual(data['summary']['total'],1)
                self.assertEqual(sum(day['total'] for day in data['daily']),1)
                self.assertNotIn('messages',data);self.assertNotIn('history',data)
                accounts=client.get('/api/dashboard/accounts',**extra).json()
                self.assertEqual(accounts,{'accounts':[{'label':'personal'}],'bidders':[]})
                self.assertEqual(client.get('/api/messages/1',**extra).status_code,404)
                self.assertEqual(client.get('/api/accounts',**extra).status_code,403)
                scoped=client.get('/api/dashboard?start=2026-10-12&end=2026-10-18&account=work',**extra).json()
                self.assertEqual(scoped['summary']['total'],0)
        self.assertEqual(self.client.get('/dashboard').status_code,200)
        self.assertEqual(self.client.get('/',follow_redirects=False).headers['location'],'/dashboard')

    def test_management_read_is_settings_only_and_does_not_verify_or_scan_payments(self):
        self.assign()
        self.conn.execute("UPDATE bidders SET pay_per_bid='0.05',wallet_address='wallet' WHERE id=1")
        self.conn.commit()
        with patch('mailcheck.web.app.sourcing_verification.verify_all') as verify, patch.object(payments,'report') as report:
            response=self.client.get('/api/payments/management')
            self.assertEqual(response.status_code,200,response.text)
            data=response.json()
            self.assertEqual(data['bidders'][0]['wallet_address'],'wallet')
            self.assertEqual(data['bidders'][0]['assignments'][0]['account_id'],self.account)
            self.assertEqual(len(data['accounts']),2)
            self.assertNotIn('daily',data['bidders'][0])
            verify.assert_not_called();report.assert_not_called()
        sign_in_bidder(self.client)
        self.assertEqual(self.client.get('/api/payments/management').status_code,403)
        from fastapi.testclient import TestClient as WorkerClient
        with WorkerClient(create_app(worker_secret='trusted')) as worker:
            headers={'x-offerpath-worker':'trusted','x-offerpath-viewer':'bidder','x-offerpath-bidder':'1'}
            self.assertEqual(worker.get('/api/payments/management',headers=headers).status_code,403)

    def test_payment_visible_viewers_can_see_visible_coworker_payment_status(self):
        from fastapi.testclient import TestClient as WorkerClient
        self.assign();self.assign(who=2,account=self.other)
        self.add_verified_checks(1,self.account,1);self.add_verified_checks(2,self.other,2)
        self.message('coworker-1',account=self.other);self.message('coworker-2',account=self.other)
        self.conn.execute("UPDATE bidders SET pay_per_bid='1',payment_visible=1,other_work_visible=1 WHERE id=1")
        self.conn.execute("UPDATE bidders SET pay_per_bid='100',payment_visible=0,wallet_address='private-wallet' WHERE id=2")
        self.conn.execute("INSERT INTO bidder_payments(bidder_id,week_start,application_count,amount_cents,paid_at,note) VALUES(2,'2026-10-12',2,9999,'2026-10-19','private-note')")
        self.conn.commit()
        sign_in_bidder(self.client)
        with WorkerClient(create_app(worker_secret='trusted')) as worker:
            headers={'x-offerpath-worker':'trusted','x-offerpath-viewer':'bidder','x-offerpath-bidder':'1'}
            for client,extra in ((self.client,{}),(worker,{'headers':headers})):
                response=client.get('/api/payments?week=2026-10-12',**extra)
                self.assertEqual(response.status_code,200,response.text)
                peer=next(b for b in response.json()['bidders'] if b['id']==2)
                self.assertTrue(peer['payment_visible'])
                self.assertEqual(peer['gross_amount_cents'],24000)
                self.assertEqual(peer['calculated_amount_cents'],24000)
                self.assertEqual(peer['payment'],{'amount_cents':9999,'paid_at':'2026-10-19'})
                for field in ('pay_per_bid','adjustment_percent','wallet_address','wallet_network','amount_override_cents'):
                    self.assertNotIn(field,peer)
                self.assertEqual(peer['assignments'],[])
                self.assertEqual(peer['account_breakdown'],[])
                self.assertNotIn('private-wallet',response.text)
                self.assertNotIn('private-note',response.text)

    def test_bidder_report_filters_peer_rows_even_with_an_unscoped_input(self):
        self.assign();self.assign(who=2,account=self.other)
        self.add_checks(1,self.account,1);self.add_checks(2,self.other,2)
        original=self.report()
        result=payments.bidder_report(original,1,{'payment_visible':True,'other_work_visible':False})
        self.assertEqual([r['id'] for r in result['bidders']],[1])
        self.assertEqual(sum(result['checked_daily']),1)
        self.assertEqual(len(original['bidders']),2)

    def test_shared_payment_status_includes_saved_amount_without_private_editor_fields(self):
        self.assign();self.assign(who=2,account=self.other)
        self.add_verified_checks(2,self.other,2)
        self.message('coworker-1',account=self.other);self.message('coworker-2',account=self.other)
        self.conn.execute("UPDATE bidders SET pay_per_bid='1',payment_visible=1,other_work_visible=1 WHERE id=1")
        self.conn.execute("UPDATE bidders SET pay_per_bid='1',wallet_address='private-wallet' WHERE id=2")
        self.conn.execute("INSERT INTO bidder_payment_amounts VALUES(2,'2026-10-12',777,2)")
        self.conn.commit()
        sign_in_bidder(self.client)
        data=self.client.get('/api/payments?week=2026-10-12').json()
        peer=next(row for row in data['bidders'] if row['id']==2)
        self.assertEqual(peer['calculated_amount_cents'],240)
        self.assertEqual(peer['payable_amount_cents'],777)
        self.assertIsNone(peer['payment'])
        self.assertNotIn('amount_override_cents',peer)
        self.assertNotIn('wallet_address',peer)
