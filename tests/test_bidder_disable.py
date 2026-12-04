"""Pausing a bidder seat keeps its records and can be handed to another person."""
from datetime import date
from unittest.mock import patch

from mailcheck import db, payments


def seat(tmp_path):
    conn = db.connect(tmp_path / "seat.db")
    aid = db.add_account(conn, label="p", email="p@example.test")
    conn.execute("INSERT INTO bidders(name,created_at,login_enabled,pay_per_bid) VALUES('Joseph','2026-01-01',1,'0.05')")
    conn.execute("INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date) VALUES(1,?,'p','2026-11-02')", (aid,))
    conn.execute("UPDATE payment_deduction_rule SET minimum_daily=5,amount_cents=100") if conn.execute("SELECT 1 FROM payment_deduction_rule").fetchone() \
        else conn.execute("INSERT INTO payment_deduction_rule(id,minimum_daily,amount_cents) VALUES(1,5,100)")
    conn.commit()
    return conn


def test_disable_keeps_records_stops_deductions_and_enable_restores(tmp_path):
    conn = seat(tmp_path)
    try:
        with patch.object(payments, "today", return_value=date(2026, 11, 4)):
            payments.disable_bidder(conn, 1)
        with patch.object(payments, "today", return_value=date(2026, 11, 9)):
            row = payments.report(conn, date(2026, 11, 2), admin=True, read_only=True)["bidders"][0]
        # Monday and Tuesday were before the pause; Wednesday to Friday are not charged.
        assert row["below_minimum_daily"][:5] == [True, True, False, False, False]
        member = payments.management(conn)["bidders"][0]
        assert member["disabled_at"] == "2026-11-04" and len(member["assignments"]) == 1 and member["pay_per_bid"]
        assert conn.execute("SELECT login_enabled FROM bidders").fetchone()[0] == 0
        payments.enable_bidder(conn, 1)
        member = payments.management(conn)["bidders"][0]
        assert member["disabled_at"] is None and len(member["assignments"]) == 1
    finally:
        conn.close()
