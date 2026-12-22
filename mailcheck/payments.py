"""Bidder accounting: checked-application payments and durable received replies."""
from __future__ import annotations

import json
import re
import sqlite3
from datetime import date, datetime, timedelta, timezone
from decimal import Decimal, ROUND_HALF_UP
from zoneinfo import ZoneInfo

from pydantic import BaseModel, Field, field_validator, model_validator

ZONE = ZoneInfo("America/Chicago")

SCHEMA = """
CREATE TABLE IF NOT EXISTS payment_deduction_rule (
 id INTEGER PRIMARY KEY CHECK(id=1),
 minimum_daily INTEGER NOT NULL CHECK(minimum_daily>=0),
 amount_cents INTEGER NOT NULL CHECK(amount_cents>=0)
);

CREATE TABLE IF NOT EXISTS bidder_payment_edits (
 id INTEGER PRIMARY KEY AUTOINCREMENT,payment_id INTEGER NOT NULL REFERENCES bidder_payments(id),
 edited_at TEXT NOT NULL,before_json TEXT NOT NULL,after_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bidder_payment_amounts (
 bidder_id INTEGER NOT NULL REFERENCES bidders(id),week_start TEXT NOT NULL,
 amount_cents INTEGER NOT NULL,application_count INTEGER NOT NULL,
 PRIMARY KEY(bidder_id,week_start)
);

CREATE TABLE IF NOT EXISTS bidders (
 id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE,
 created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS bidder_assignments (
 id INTEGER PRIMARY KEY AUTOINCREMENT, bidder_id INTEGER NOT NULL REFERENCES bidders(id),
 account_id INTEGER NOT NULL, account_label TEXT NOT NULL,
 start_date TEXT NOT NULL, end_date TEXT,
 CHECK(end_date IS NULL OR end_date >= start_date)
);
CREATE INDEX IF NOT EXISTS idx_bidder_assignments_account ON bidder_assignments(account_id, start_date);
CREATE TABLE IF NOT EXISTS application_receipts (
 account_id INTEGER NOT NULL, message_id TEXT NOT NULL, received_at TEXT NOT NULL,
 category TEXT NOT NULL, company TEXT NOT NULL DEFAULT '', role TEXT NOT NULL DEFAULT '', job_refs TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(account_id, message_id)
);
CREATE INDEX IF NOT EXISTS idx_receipts_week ON application_receipts(category, julianday(received_at));
CREATE TABLE IF NOT EXISTS bidder_payments (
 id INTEGER PRIMARY KEY AUTOINCREMENT, bidder_id INTEGER NOT NULL REFERENCES bidders(id),
 week_start TEXT NOT NULL, application_count INTEGER NOT NULL,
 amount_cents INTEGER NOT NULL, paid_at TEXT NOT NULL, note TEXT NOT NULL DEFAULT '',
 UNIQUE(bidder_id, week_start)
);
"""


def management(conn):
    """Settings-only read: no receipt scans, verification, or accounting writes."""
    assigned = {}
    for row in conn.execute("SELECT * FROM bidder_assignments ORDER BY start_date,id"):
        assigned.setdefault(row['bidder_id'], []).append(dict(row))
    members = []
    for row in conn.execute("SELECT id,name,pay_per_bid,adjustment_percent,wallet_network,wallet_address,disabled_at FROM bidders WHERE removed_at IS NULL ORDER BY name COLLATE NOCASE,id"):
        members.append(dict(row, assignments=assigned.get(row['id'], [])))
    return {'today':today().isoformat(), 'bidders':members,
            'accounts':[dict(row) for row in conn.execute("SELECT id,label FROM accounts ORDER BY id")]}


class VisibilityBody(BaseModel):
    payment_visible: bool
    other_work_visible: bool
    expected_revision: int = Field(ge=0)


def visibility(conn, bidder_id):
    row = conn.execute('SELECT payment_visible,other_work_visible FROM bidders WHERE id=? AND removed_at IS NULL',(bidder_id,)).fetchone()
    if not row:
        raise LookupError('Bidder not found')
    return {key:bool(row[key]) for key in ('payment_visible','other_work_visible')}


def save_visibility(conn, bidder_id, body):
    bidder(conn,bidder_id)
    changed = conn.execute('UPDATE bidders SET payment_visible=?,other_work_visible=?,visibility_revision=visibility_revision+1 WHERE id=? AND visibility_revision=?',(int(body.payment_visible),int(body.other_work_visible),bidder_id,body.expected_revision)).rowcount
    if not changed:
        raise ValueError('Visibility options changed elsewhere. Reload the saved options before saving.')


def bidder_report(report, viewer_id, policy):
    """Return checked counts and payment status permitted by the viewer policy."""
    result = dict(report)
    result['payment_visible'] = policy['payment_visible']
    result['other_work_visible'] = policy['other_work_visible']
    result.pop('unallocated_daily',None)
    result.pop('unallocated_email_daily',None)
    result.pop('deduction_rule',None)
    result['accounts'] = []
    result['unassigned'] = 0
    rows = []
    money_fields = ('pay_per_bid','adjustment_percent','gross_amount_cents','deduction_daily',
        'deduction_total_cents','calculated_amount_cents','payable_amount_cents','amount_override_cents',
        'override_application_count','wallet_network','wallet_address')
    for original in result['bidders']:
        own = original['id'] == viewer_id
        if not own and not policy['other_work_visible']:
            continue
        row = dict(original)
        # Keep both application figures available under the same visibility rules.
        row.pop('received_reply_total',None)
        row.pop('override_application_count',None)
        row['payment_visible'] = policy['payment_visible'] and (own or policy['other_work_visible'])
        row['account_breakdown'] = [dict(a) for a in row['account_breakdown']] if own else []
        for account in row['account_breakdown']:
            account.pop('received_reply_total',None)
        if row['payment_visible']:
            row['payment'] = dict(row['payment']) if row['payment'] else None
            if row['payment']:row['payment'].pop('application_count',None)
        else:
            for key in money_fields:row.pop(key,None)
            row['payment'] = None
        if not own:
            # Sharing payment status grants amounts, not wallet details, rates,
            # internal notes, or another bidder's payment editing metadata.
            for key in money_fields:
                if key not in ('gross_amount_cents','calculated_amount_cents','payable_amount_cents'):
                    row.pop(key,None)
            if row['payment']:
                row['payment'] = {key:row['payment'][key] for key in ('amount_cents','paid_at') if key in row['payment']}
            row['assignments'] = []
            row.pop('workload_todo', None)
            row.pop('below_minimum_daily',None)
        rows.append(row)
    result['bidders'] = rows
    result['daily'] = [sum(row['daily'][i] for row in rows) for i in range(7)]
    result['checked_daily'] = [sum(row['checked_daily'][i] for row in rows) for i in range(7)]
    return result


class BidderBody(BaseModel):
    name: str = Field(min_length=1, max_length=100)

    @field_validator("name")
    @classmethod
    def clean_name(cls, value):
        if not value.strip():
            raise ValueError("Enter a bidder name")
        return value.strip()


class RateBody(BaseModel):
    pay_per_bid: Decimal = Field(ge=0,le=100,decimal_places=6)
    adjustment_percent: Decimal = Field(default=Decimal('20'),ge=0,le=1000,decimal_places=4)


def save_rate(conn,bidder_id,body):
    bidder(conn,bidder_id)
    conn.execute('UPDATE bidders SET pay_per_bid=?,adjustment_percent=? WHERE id=?',(str(body.pay_per_bid),str(body.adjustment_percent),bidder_id))


def calculate_amount(pay_per_bid,count,adjustment_percent):
    if pay_per_bid is None:return None
    amount=Decimal(str(pay_per_bid))*count*(1+Decimal(str(adjustment_percent))/100)
    return int(amount.quantize(Decimal('.01'),rounding=ROUND_HALF_UP)*100)


class DeductionRuleSnapshot(BaseModel):
    minimum_daily: int = Field(ge=0, le=100000)
    amount_cents: int = Field(ge=0, le=100000000)


class DeductionRuleBody(BaseModel):
    minimum_daily: int = Field(ge=0, le=100000)
    deduction_amount: Decimal = Field(ge=0, le=1000000, decimal_places=2)
    expected_rule: DeductionRuleSnapshot | None = None


def deduction_rule(conn):
    row = conn.execute("SELECT minimum_daily,amount_cents FROM payment_deduction_rule WHERE id=1").fetchone()
    return dict(row) if row else {"minimum_daily": 0, "amount_cents": 0}


def ensure_deduction_rule_unchanged(conn, expected):
    if expected is not None and expected.model_dump() != deduction_rule(conn):
        raise ValueError("Daily deduction rule changed elsewhere. Refresh and review before saving.")


def save_deduction_rule(conn, body):
    ensure_deduction_rule_unchanged(conn, body.expected_rule)
    conn.execute("INSERT INTO payment_deduction_rule(id,minimum_daily,amount_cents) VALUES(1,?,?) "
                 "ON CONFLICT(id) DO UPDATE SET minimum_daily=excluded.minimum_daily,amount_cents=excluded.amount_cents",
                 (body.minimum_daily, int(body.deduction_amount * 100)))


def ensure_calculated_amount_unchanged(body, row):
    if ('expected_calculated_amount_cents' in body.model_fields_set
            and body.expected_calculated_amount_cents != row['calculated_amount_cents']):
        raise ValueError("Calculated amount changed. Close and reopen to review before saving.")


class AmountBody(BaseModel):
    week: date = Field(ge=date(1971,1,1),le=date(2100,12,31))
    expected_count: int = Field(ge=0)
    expected_calculated_amount_cents: int | None = Field(default=None, ge=0)
    expected_rule: DeductionRuleSnapshot | None = None
    amount: Decimal | None = Field(default=None,ge=0,le=1000000,decimal_places=2)


def save_amount(conn,bidder_id,body):
    ensure_deduction_rule_unchanged(conn, body.expected_rule)
    bidder(conn,bidder_id)
    start=monday(body.week)
    if start+timedelta(days=6)>=today():raise ValueError('Edit the final payment amount after the week has ended')
    row=next(b for b in report(conn,start,bidder_id=bidder_id)['bidders'] if b['id']==bidder_id)
    ensure_calculated_amount_unchanged(body, row)
    if row['payment']:raise ValueError('This payment is already recorded; its paid amount remains saved')
    if row['payroll_application_count']!=body.expected_count:raise ValueError('Counts changed. Refresh and review before saving the amount.')
    if body.amount is None:
        conn.execute('DELETE FROM bidder_payment_amounts WHERE bidder_id=? AND week_start=?',(bidder_id,start.isoformat()))
    else:
        conn.execute('INSERT INTO bidder_payment_amounts VALUES(?,?,?,?) ON CONFLICT(bidder_id,week_start) DO UPDATE SET amount_cents=excluded.amount_cents,application_count=excluded.application_count',(bidder_id,start.isoformat(),int(body.amount*100),row['payroll_application_count']))


class WalletBody(BaseModel):
    wallet_network: str = Field(default='USDT.BEP20',max_length=40)
    wallet_address: str = Field(default='',max_length=128)

    @model_validator(mode='after')
    def clean_wallet(self):
        self.wallet_address=self.wallet_address.strip()
        self.wallet_network=self.wallet_network.strip().upper()
        if not self.wallet_address:
            self.wallet_network=''
            return self
        if not re.fullmatch(r'[A-Z0-9][A-Z0-9._-]{0,39}',self.wallet_network):
            raise ValueError('Enter a payment network such as USDT.BEP20')
        if not re.fullmatch(r'[A-Za-z0-9]{16,128}',self.wallet_address):
            raise ValueError('Enter a wallet address without spaces or separators')
        if self.wallet_network in ('USDT.BEP20','USDT.ERC20') and not re.fullmatch(r'0x[0-9a-fA-F]{40}',self.wallet_address):
            raise ValueError('BEP20 and ERC20 addresses must start with 0x followed by 40 hexadecimal characters')
        return self


def save_wallet(conn,bidder_id,body):
    bidder(conn,bidder_id)
    conn.execute('UPDATE bidders SET wallet_network=?,wallet_address=? WHERE id=?',(body.wallet_network,body.wallet_address,bidder_id))


class AssignmentBody(BaseModel):
    account_id: int
    start_date: date = Field(ge=date(1971, 1, 1), le=date(2100, 12, 31))
    end_date: date | None = Field(default=None, ge=date(1971, 1, 1), le=date(2100, 12, 31))


class EndAssignmentBody(BaseModel):
    end_date: date = Field(ge=date(1971, 1, 1), le=date(2100, 12, 31))


class PayBody(BaseModel):
    week: date = Field(ge=date(1971, 1, 1), le=date(2100, 12, 31))
    expected_count: int = Field(ge=0)
    expected_calculated_amount_cents: int | None = Field(default=None, ge=0)
    expected_rule: DeductionRuleSnapshot | None = None
    amount: Decimal = Field(ge=0, le=1000000, decimal_places=2)
    note: str = Field(default="", max_length=500)


class EditPayBody(PayBody):
    expected_revision: int = Field(ge=0)


def edit_payment(conn,bidder_id,body):
    ensure_deduction_rule_unchanged(conn, body.expected_rule)
    bidder(conn,bidder_id)
    start=monday(body.week)
    if start+timedelta(days=6)>=today():raise ValueError('Edit recorded payments after the week has ended')
    current=next(b for b in report(conn,start,bidder_id=bidder_id)['bidders'] if b['id']==bidder_id)
    ensure_calculated_amount_unchanged(body, current)
    if current['payroll_application_count']!=body.expected_count:raise ValueError('Counts changed. Refresh and review before editing payment.')
    previous=current['payment']
    if not previous:raise ValueError('No recorded payment exists for this bidder and week')
    if previous['revision']!=body.expected_revision:raise ValueError('This payment was edited elsewhere. Refresh and review before saving.')
    updated={**previous,'application_count':current['payroll_application_count'],'amount_cents':int(body.amount*100),'note':body.note.strip(),'revision':previous['revision']+1}
    changed=conn.execute('UPDATE bidder_payments SET amount_cents=?,application_count=?,note=?,revision=revision+1 WHERE id=? AND revision=?',(updated['amount_cents'],updated['application_count'],updated['note'],previous['id'],body.expected_revision))
    if changed.rowcount!=1:raise ValueError('This payment changed. Refresh and review before saving.')
    conn.execute('INSERT INTO bidder_payment_edits(payment_id,edited_at,before_json,after_json) VALUES(?,?,?,?)',(previous['id'],datetime.now(timezone.utc).isoformat(),json.dumps(previous),json.dumps(updated)))


# Kept permanently (metadata only) so statistics survive the message retention
# window. Payments and matching only ever read 'application_ack' rows.
RECEIPT_CATEGORIES = ('application_ack', 'interview_invite', 'rejection')


def sync_receipts(conn: sqlite3.Connection, message_pk: int | None = None, *, since: date | None = None,
                  until: date | None = None, account_id: int | None = None, stage_changes: bool = False) -> None:
    """Upsert receipt metadata, including company and role; never store email bodies."""
    from .db import LATEST_CLASSIFICATION
    from .confirmation_counts import job_references
    conn.create_function('receipt_job_references',3,job_references,deterministic=True)
    scope = ""
    prefix = ""
    parameters = [message_pk] if message_pk is not None else []
    if since is not None and until is not None:
        lower = datetime.combine(since, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
        upper = datetime.combine(until + timedelta(days=1), datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
        if message_pk is None:
            # Bound candidates before joining classifications. Both source and
            # previous receipt timestamps matter when correcting a moved date.
            message_account = " AND m.account_id=?" if account_id is not None else ""
            receipt_account = " AND old.account_id=?" if account_id is not None else ""
            prefix = """WITH receipt_candidates AS MATERIALIZED (
                SELECT m.id FROM messages m
                WHERE julianday(COALESCE(m.date_utc,m.fetched_at))>=julianday(?)
                  AND julianday(COALESCE(m.date_utc,m.fetched_at))<julianday(?)""" + message_account + """
                UNION SELECT m.id FROM application_receipts old
                JOIN messages m ON m.account_id=old.account_id AND m.message_id=old.message_id
                WHERE old.category IN (SELECT DISTINCT category FROM application_receipts)
                  AND julianday(old.received_at)>=julianday(?) AND julianday(old.received_at)<julianday(?)""" + receipt_account + ") "
            scope = " AND m.id IN (SELECT id FROM receipt_candidates)"
            account = [] if account_id is None else [account_id]
            parameters = [lower, upper, *account, lower, upper, *account]
            account_id = None  # Both branches already apply the mailbox scope.
        else:
            scope = """ AND ((julianday(COALESCE(m.date_utc,m.fetched_at))>=julianday(?) AND julianday(COALESCE(m.date_utc,m.fetched_at))<julianday(?))
                OR EXISTS (SELECT 1 FROM application_receipts old WHERE old.account_id=m.account_id AND old.message_id=m.message_id
                  AND julianday(old.received_at)>=julianday(?) AND julianday(old.received_at)<julianday(?)))"""
            parameters.extend((lower, upper, lower, upper))
    if account_id is not None:
        scope += " AND m.account_id=?"
        parameters.append(account_id)
    candidates = """SELECT m.account_id, m.message_id, COALESCE(m.date_utc, m.fetched_at) AS received_at,
        c.category, COALESCE(c.company,'') AS company, COALESCE(c.role,'') AS role,
        receipt_job_references(substr(m.subject,1,2000),substr(m.body_text,1,16000),substr(m.original_html,1,64000)) AS job_refs
        FROM messages m """ + LATEST_CLASSIFICATION + """
        WHERE (c.category IN ('application_ack','interview_invite','rejection') OR EXISTS (
          SELECT 1 FROM application_receipts r WHERE r.account_id=m.account_id AND r.message_id=m.message_id))
        """ + (" AND m.id=? " if message_pk is not None else "") + scope
    insert = "INSERT INTO application_receipts(account_id, message_id, received_at, category, company, role, job_refs) "
    upsert = """
        ON CONFLICT(account_id, message_id) DO UPDATE SET
          received_at=excluded.received_at, category=excluded.category, company=excluded.company, role=excluded.role,job_refs=excluded.job_refs
        WHERE application_receipts.received_at IS NOT excluded.received_at
           OR application_receipts.category IS NOT excluded.category
           OR application_receipts.company IS NOT excluded.company
           OR application_receipts.role IS NOT excluded.role
           OR application_receipts.job_refs IS NOT excluded.job_refs"""
    if not stage_changes:
        # The optional date-scope CTE belongs before the INSERT.
        conn.execute(prefix + insert + candidates + upsert, parameters)
        return

    if not conn.in_transaction:
        raise ValueError('Staged receipt synchronization requires a transaction.')
    # Read and parse against a deferred snapshot. SQLite refuses the upgrade
    # if a concurrent commit makes that snapshot stale.
    rows = conn.execute("""SELECT fresh.*, old.received_at,old.category,old.company,old.role,old.job_refs
        FROM (""" + prefix + candidates + """) fresh LEFT JOIN application_receipts old
        ON old.account_id=fresh.account_id AND old.message_id=fresh.message_id""", parameters)
    changes = [row[:7] for row in rows if row[2:7] != row[7:]]
    if changes:
        conn.executemany(insert + 'VALUES(?,?,?,?,?,?,?)' + upsert, changes)


def monday(value: date) -> date:
    return value - timedelta(days=value.weekday())


def today() -> date:
    return datetime.now(ZONE).date()


def received_today(conn: sqlite3.Connection) -> int:
    """Count each confirmation once on its Chicago receipt date, across accounts."""
    day=today()
    lower=datetime.combine(day,datetime.min.time(),ZONE).astimezone(timezone.utc).isoformat()
    upper=datetime.combine(day+timedelta(days=1),datetime.min.time(),ZONE).astimezone(timezone.utc).isoformat()
    return conn.execute("""SELECT COUNT(*) FROM application_receipts
        WHERE category='application_ack' AND julianday(received_at)>=julianday(?)
        AND julianday(received_at)<julianday(?)""",(lower,upper)).fetchone()[0]


def checked_today(conn: sqlite3.Connection, *, bidder_id: int | None = None) -> int:
    """Use the same Chicago-day checked counts as Weekly Work Progress."""
    from .sourcing_verification import completed_account_counts
    day = today().isoformat()
    return sum(count for (who, _account, _day), count in completed_account_counts(conn, day, day, dated_manual_checks=True).items()
               if bidder_id is None or who == bidder_id)


def accounting_day_case(column, start, end):
    """SQL calendar buckets with explicit UTC boundaries, including DST weeks."""
    parts, params = [], []
    day = start
    while day < end:
        following = datetime.combine(day+timedelta(days=1), datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
        parts.append(f"WHEN julianday({column})<julianday(?) THEN ?")
        params.extend((following, day.isoformat()))
        day += timedelta(days=1)
    if not parts:
        return "?", [end.isoformat()]
    return "CASE " + " ".join(parts) + " ELSE ? END", params+[end.isoformat()]


def allocate_shares(total: int, owners: list[int], weights: dict[int, int]) -> dict[int, int]:
    """Split `total` among `owners`: evenly by `weights`, largest remainders first.

    A single owner takes the whole total regardless of weight. With more than
    one owner and no weight at all, nothing can be attributed and {} is returned.
    """
    if len(owners) == 1:
        return {owners[0]: total}
    weight_sum = sum(weights.values())
    if not weight_sum:
        return {}
    shares = {who: total * weights[who] // weight_sum for who in owners}
    remainder_order = sorted(owners, key=lambda who: (-(total * weights[who] % weight_sum), who))
    for who in remainder_order[:total - sum(shares.values())]:
        shares[who] += 1
    return shares


def confirmed_events(conn: sqlite3.Connection, start: date, end: date, bidder_id: int | None = None) -> list[dict]:
    """Confirmed applications allocated to specific bidders, with real receipt
    timestamps, for historical email activity series.
    """
    # Read-only, like report(..., read_only=True): relies on receipts already
    # having been synced by an admin payments read elsewhere.
    dates = [(start + timedelta(days=i)).isoformat() for i in range((end - start).days + 1)]
    assignments = [dict(row) for row in conn.execute(
        "SELECT * FROM bidder_assignments WHERE bidder_id IN (SELECT id FROM bidders WHERE removed_at IS NULL)")]
    owners_by_day = {}
    for assignment in assignments:
        who, account_id = assignment["bidder_id"], assignment["account_id"]
        for day in dates:
            if assignment["start_date"] <= day and (not assignment["end_date"] or assignment["end_date"] >= day):
                owners_by_day.setdefault((account_id, day), set()).add(who)
    from .sourcing_verification import completed_account_counts
    account_checks = completed_account_counts(conn, dates[0], dates[-1])
    from .confirmation_counts import groups as confirmation_groups
    buckets = {}
    for group in confirmation_groups(conn, start, end):
        buckets.setdefault((group["account_id"], group["day"]), []).append(group)
    events = []
    for (account_id, day), items in buckets.items():
        owners = sorted(owners_by_day.get((account_id, day), ()))
        if not owners:
            continue
        weights = {who: account_checks.get((who, account_id, day), 0) for who in owners}
        shares = allocate_shares(len(items), owners, weights)
        if not shares:
            continue
        items = sorted(items, key=lambda group: group["stamp"])
        # Round-robin by share size so each bidder's events spread across the day
        # rather than clumping at its start; exact per-event ownership on a shared
        # account is inherently approximate, same as the aggregate pay allocation.
        order = sorted(owners, key=lambda who: (-shares.get(who, 0), who))
        remaining = dict(shares)
        index = 0
        while index < len(items) and sum(remaining.values()) > 0:
            for who in order:
                if index >= len(items):
                    break
                if remaining.get(who, 0) > 0:
                    events.append({"bidder_id": who, "account_id": account_id,
                        "confirmed_at": items[index]["stamp"].isoformat(), "activity_at": items[index]["stamp"].isoformat()})
                    remaining[who] -= 1
                    index += 1
    if bidder_id is not None:
        events = [event for event in events if event["bidder_id"] == bidder_id]
    events.sort(key=lambda event: event["confirmed_at"])
    return events


def report(conn: sqlite3.Connection, week: date | None = None, *, admin: bool = False, bidder_id: int | None = None,
           read_only: bool = False, include_workload: bool = False) -> dict:
    current_day = today()
    rule = deduction_rule(conn)
    start = monday(week or current_day)
    end = start + timedelta(days=6)
    show_todo = include_workload and start <= current_day <= end
    today_key = current_day.isoformat()
    if not read_only:
        sync_receipts(conn, since=start, until=end)
    dates = [(start + timedelta(days=i)).isoformat() for i in range(7)]
    # Bound in UTC, then bucket in the accounting timezone, including DST days.
    lower = datetime.combine(start, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
    upper = datetime.combine(end + timedelta(days=1), datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
    from .confirmation_counts import counts as confirmation_counts
    counts=confirmation_counts(conn,start,end)
    unique_emails = confirmation_counts(conn, start, end, across_days=True)
    assignments = [dict(row) for row in conn.execute("SELECT * FROM bidder_assignments WHERE bidder_id IN (SELECT id FROM bidders WHERE removed_at IS NULL) ORDER BY start_date,id")]
    payments = {r["bidder_id"]: dict(r) for r in conn.execute("SELECT * FROM bidder_payments WHERE week_start=? AND (? IS NULL OR bidder_id=?)", (start.isoformat(),bidder_id,bidder_id))}
    from .sourcing_verification import completed_account_counts, verified_link_counts
    account_checks = completed_account_counts(conn, start.isoformat(), end.isoformat())
    email_checks, verified_checks = verified_link_counts(conn, start, end)
    chart_checks = completed_account_counts(conn, start.isoformat(), end.isoformat(),
                                            dated_manual_checks=True) if include_workload else account_checks
    checked = {}
    checked_accounts = {}
    for (who, account_id, day), count in account_checks.items():
        checked[who, day] = checked.get((who, day), 0) + count
        if count and day in dates:
            checked_accounts.setdefault(who, set()).add(account_id)
    chart_daily = {}
    if include_workload:
        for (who, account_id, day), count in chart_checks.items():
            chart_daily[who, day] = chart_daily.get((who, day), 0) + count
            if count:
                checked_accounts.setdefault(who, set()).add(account_id)
    assigned_by_bidder, active_accounts, assignment_labels, owners_by_day = {}, {}, {}, {}
    current_accounts = {}
    for assignment in assignments:
        who, account_id = assignment["bidder_id"], assignment["account_id"]
        assigned_by_bidder.setdefault(who, []).append(assignment)
        assignment_labels.setdefault(who, {})[account_id] = assignment["account_label"]
        if show_todo and assignment["start_date"] <= today_key <= (assignment["end_date"] or "9999-12-31"):
            current_accounts.setdefault(who, set()).add(account_id)
        for day in dates:
            if assignment["start_date"] <= day and (not assignment["end_date"] or assignment["end_date"] >= day):
                owners_by_day.setdefault((account_id, day), set()).add(who)
                active_accounts.setdefault(who, set()).add(account_id)
    workload_by_account = {}
    if current_accounts:
        from .native_sourcing import workload
        sheets = {
            (row["bidder_id"], row["account_id"]): row["id"]
            for row in conn.execute("""SELECT t.id,b.bidder_id,t.account_id FROM native_tabs t
                JOIN native_books b ON b.id=t.book_id WHERE t.archived=0 AND (? IS NULL OR b.bidder_id=?)""",
                (bidder_id, bidder_id))
            if row["account_id"] in current_accounts.get(row["bidder_id"], ())
        }
        counts_by_sheet = workload(conn, list(sheets.values()))
        workload_by_account = {key: counts_by_sheet[tab]["todo"] for key, tab in sheets.items()}
    overrides = {row["bidder_id"]: row for row in conn.execute(
        "SELECT bidder_id,amount_cents,application_count FROM bidder_payment_amounts WHERE week_start=?",
        (start.isoformat(),))}
    allocations = {}
    account_allocations = {}
    email_allocations = {}
    unallocated = {day: 0 for day in dates}
    unallocated_email = dict(unallocated)
    for (account_id, day), total in unique_emails.items():
        owners = sorted(owners_by_day.get((account_id, day), ()))
        if not owners:
            continue
        email_weights = {who: email_checks.get((who, account_id, day), 0) for who in owners}
        email_shares = allocate_shares(total, owners, email_weights)
        for who, count in email_shares.items():
            email_allocations[who, account_id, day] = count
        if not email_shares:
            unallocated_email[day] += total
    for (account_id, day), total in counts.items():
        owners = sorted(owners_by_day.get((account_id, day), ()))
        if not owners:
            continue
        weights = {who: account_checks.get((who, account_id, day), 0) for who in owners}
        shares = allocate_shares(total, owners, weights)
        if not shares:
            unallocated[day] += total
            continue
        for who, count in shares.items():
            account_allocations[who, account_id, day] = count
            allocations[who, day] = allocations.get((who, day), 0) + count
    account_labels = {a["id"]: a["label"] for a in conn.execute("SELECT id,label FROM accounts ORDER BY label")}
    bidders = []
    for row in conn.execute("SELECT * FROM bidders WHERE removed_at IS NULL AND (? IS NULL OR id=?) ORDER BY name", (bidder_id,bidder_id)):
        assigned = assigned_by_bidder.get(row["id"], [])
        daily = [allocations.get((row["id"], day), 0) for day in dates]
        checked_daily = [checked.get((row["id"], day), 0) for day in dates]
        total = sum(daily)
        account_ids = active_accounts.get(row["id"], set()) | checked_accounts.get(row["id"], set()) | {
            account_id for who, account_id, _ in verified_checks if who == row['id']}
        labels = assignment_labels.get(row["id"], {})
        breakdown = []
        current = current_accounts.get(row["id"], ())
        remaining = [workload_by_account.get((row["id"], account_id)) for account_id in current]
        for account_id in sorted(account_ids, key=lambda identity: (account_labels.get(identity, labels.get(identity, "")).casefold(), identity or 0)):
            account_daily = [account_allocations.get((row["id"], account_id, day), 0) for day in dates]
            breakdown.append({"account_id": account_id,
                "account_label": account_labels.get(account_id, labels.get(account_id, "Removed account")),
                "daily": account_daily,
                "verified_daily": [verified_checks.get((row['id'], account_id, day), 0) for day in dates],
                "allocated_email_daily": [email_allocations.get((row['id'], account_id, day), 0) for day in dates],
                "checked_daily": [account_checks.get((row["id"], account_id, day), 0) for day in dates],
                **({"workload_checked_daily": [chart_checks.get((row["id"], account_id, day), 0) for day in dates]} if include_workload else {}),
                **({"workload_todo": workload_by_account.get((row["id"], account_id))} if show_todo else {}),
                "total": sum(account_daily),
                "received_reply_total": sum(account_daily)})
        override=overrides.get(row['id'])
        verified_daily = [sum(account['verified_daily'][i] for account in breakdown) for i in range(7)]
        payroll_count = sum(verified_daily)
        gross = calculate_amount(row['pay_per_bid'],payroll_count,row['adjustment_percent'])
        below_minimum = [bool(rule['minimum_daily'] > 0
            and date.fromisoformat(day) < current_day
            and date.fromisoformat(day).weekday() < 5
            and verified_daily[i] < rule['minimum_daily']
            and not (row['disabled_at'] and day >= row['disabled_at'])
            and any(a['start_date'] <= day and (not a['end_date'] or a['end_date'] >= day) for a in assigned))
            for i, day in enumerate(dates)]
        deduction_daily = [rule['amount_cents'] if missed else 0 for missed in below_minimum]
        deduction_total = sum(deduction_daily)
        calculated = max(0, gross - deduction_total) if gross is not None else None
        paid=payments.get(row['id'])
        payable=paid['amount_cents'] if paid else override['amount_cents'] if override else calculated
        bidders.append({"id": row["id"], "name": row["name"],
            **({"wallet_network":row["wallet_network"],"wallet_address":row["wallet_address"]} if admin else {}),
            "pay_per_bid":row['pay_per_bid'],"adjustment_percent":row['adjustment_percent'],
            "gross_amount_cents":gross,"below_minimum_daily":below_minimum,
            "deduction_daily":deduction_daily,"deduction_total_cents":deduction_total,
            "calculated_amount_cents":calculated,"payable_amount_cents":payable,
            "amount_override_cents":override['amount_cents'] if override else None,
            "override_application_count":override['application_count'] if override else None,
            "assignments": assigned, "daily": daily, "total": total,
            "account_breakdown": breakdown,
            "application_total": total,
            "verified_daily": verified_daily,
            "payroll_application_count": payroll_count,
            "allocated_email_daily": [sum(account['allocated_email_daily'][i] for account in breakdown) for i in range(7)],
            "checked_daily": checked_daily,
            **({"workload_checked_daily": [chart_daily.get((row["id"], day), 0) for day in dates]} if include_workload else {}),
            **({"workload_todo": None if None in remaining else sum(remaining)} if show_todo else {}),
            "received_reply_total": sum(daily),
            "payment": payments.get(row["id"])})
    # Shared assignments expose the same receipts in multiple bidder rows.
    # Count each account/day once for the report overview and footer.
    unique_daily = [0] * 7
    day_indices = {day: index for index, day in enumerate(dates)}
    for (account_id, day), count in counts.items():
        if owners_by_day.get((account_id, day)):
            unique_daily[day_indices[day]] += count
    return {"week_start": start.isoformat(), "week_end": end.isoformat(), "today": today_key,
        "timezone": ZONE.key, "currency": "USD", "dates": dates, "bidders": bidders, "deduction_rule": rule,
        "daily": unique_daily if bidder_id is None else [sum(b["daily"][i] for b in bidders) for i in range(7)],
        "unallocated_daily": [unallocated[day] for day in dates] if admin and bidder_id is None else [0] * 7,
        "unallocated_email_daily": [unallocated_email[day] for day in dates] if admin and bidder_id is None else [0] * 7,
        "checked_daily": [sum(b["checked_daily"][i] for b in bidders) for i in range(7)],
        "unassigned": sum(count for (account_id, day), count in unique_emails.items()
                          if not owners_by_day.get((account_id, day))) if admin else 0,
        "accounts": [{"id": identity, "label": label} for identity, label in account_labels.items()] if admin else []}


def bidder(conn, bidder_id):
    if not conn.execute("SELECT 1 FROM bidders WHERE id=? AND removed_at IS NULL", (bidder_id,)).fetchone():
        raise LookupError("Bidder not found")


def remove_bidder(conn, bidder_id: int):
    bidder(conn, bidder_id)
    conn.execute("UPDATE bidders SET removed_at=?,login_enabled=0 WHERE id=?",
                 (datetime.now(timezone.utc).isoformat(), bidder_id))
    conn.execute("UPDATE native_tabs SET archived=1 WHERE book_id IN (SELECT id FROM native_books WHERE bidder_id=?)", (bidder_id,))


def disable_bidder(conn, bidder_id: int):
    """Pause a seat: no sign-in and no daily-minimum deductions from today. Accounts, sheets,
    rate and payment history stay, so the seat can later be handed to another person."""
    bidder(conn, bidder_id)
    conn.execute("UPDATE bidders SET disabled_at=COALESCE(disabled_at,?),login_enabled=0 WHERE id=?",
                 (today().isoformat(), bidder_id))


def enable_bidder(conn, bidder_id: int):
    """Resume a paused seat. Web access stays off until a new password is set."""
    bidder(conn, bidder_id)
    conn.execute("UPDATE bidders SET disabled_at=NULL WHERE id=?", (bidder_id,))


def assign(conn, bidder_id: int, body: AssignmentBody):
    bidder(conn, bidder_id)
    if body.end_date and body.end_date < body.start_date:
        raise ValueError("End date must be on or after start date")
    account = conn.execute("SELECT label FROM accounts WHERE id=?", (body.account_id,)).fetchone()
    if not account:
        raise ValueError("Account not found")
    if conn.execute("""SELECT 1 FROM bidder_assignments WHERE account_id=? AND bidder_id=?
        AND start_date<=? AND COALESCE(end_date,'9999-12-31')>=?""",
        (body.account_id, bidder_id, (body.end_date or date.max).isoformat(), body.start_date.isoformat())).fetchone():
        raise ValueError("This bidder already has an assignment for this account during those dates.")
    # Accounting for a paid week cannot be reassigned after settlement.
    reject_paid_overlap(conn, body.start_date, body.end_date, bidder_id)
    conn.execute("INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date,end_date) VALUES(?,?,?,?,?)",
        (bidder_id, body.account_id, account["label"], body.start_date.isoformat(), body.end_date.isoformat() if body.end_date else None))
    # Assigning the account again asks for its sheet again, even if one was deleted before.
    conn.execute("DELETE FROM native_removed_sheets WHERE account_id=? AND book_id IN (SELECT id FROM native_books WHERE bidder_id=?)",
                 (body.account_id, bidder_id))


def reject_paid_overlap(conn, start: date, end: date | None, bidder_id: int):
    if conn.execute("SELECT 1 FROM bidder_payments WHERE bidder_id=? AND week_start<=? AND date(week_start,'+6 days')>=?",
        (bidder_id, (end or date.max).isoformat(), start.isoformat())).fetchone():
        raise ValueError("Assignments cannot change a week with a recorded payment")


def assignment_row(conn, assignment_id: int):
    row = conn.execute("SELECT * FROM bidder_assignments WHERE id=?", (assignment_id,)).fetchone()
    if not row:
        raise LookupError("Assignment not found")
    return row


def protect_assignment_payments(conn, old, new: AssignmentBody | None):
    """Allow edits outside settled weeks, while preserving their exact assignments."""
    old_start = date.fromisoformat(old["start_date"])
    old_end = date.fromisoformat(old["end_date"]) if old["end_date"] else date.max
    for payment in conn.execute("SELECT week_start FROM bidder_payments WHERE bidder_id=?", (old["bidder_id"],)):
        week = date.fromisoformat(payment["week_start"])
        end = week + timedelta(days=6)
        def portion(start, stop):
            lower, upper = max(start, week), min(stop, end)
            return (lower, upper) if lower <= upper else None
        before = portion(old_start, old_end)
        after = portion(new.start_date, new.end_date or date.max) if new else None
        if before != after or (before and new and old["account_id"] != new.account_id):
            raise ValueError("This change would affect a week with a recorded payment")


def edit_assignment(conn, assignment_id: int, body: AssignmentBody):
    old = assignment_row(conn, assignment_id)
    if body.end_date and body.end_date < body.start_date:
        raise ValueError("End date must be on or after start date")
    account = conn.execute("SELECT label FROM accounts WHERE id=?", (body.account_id,)).fetchone()
    if not account and body.account_id != old["account_id"]:
        raise ValueError("Account not found")
    if conn.execute("""SELECT 1 FROM bidder_assignments WHERE account_id=? AND bidder_id=? AND id!=?
        AND start_date<=? AND COALESCE(end_date,'9999-12-31')>=?""",
        (body.account_id, old["bidder_id"], assignment_id, (body.end_date or date.max).isoformat(), body.start_date.isoformat())).fetchone():
        raise ValueError("This bidder already has an assignment for this account during those dates")
    protect_assignment_payments(conn, old, body)
    conn.execute("UPDATE bidder_assignments SET account_id=?,account_label=?,start_date=?,end_date=? WHERE id=?",
        (body.account_id, account["label"] if account else old["account_label"], body.start_date.isoformat(),
         body.end_date.isoformat() if body.end_date else None, assignment_id))


def remove_assignment(conn, assignment_id: int):
    assignment_row(conn, assignment_id)
    # Settlements retain their own saved count and amount. Removing an
    # assignment changes live attribution, never the recorded payment.
    conn.execute("DELETE FROM bidder_assignments WHERE id=?", (assignment_id,))


def record_payment(conn, bidder_id: int, body: PayBody):
    ensure_deduction_rule_unchanged(conn, body.expected_rule)
    bidder(conn, bidder_id)
    start = monday(body.week)
    if start + timedelta(days=6) >= today():
        raise ValueError("Record payment after the week has ended")
    row = next(b for b in report(conn, start, bidder_id=bidder_id)["bidders"] if b["id"] == bidder_id)
    ensure_calculated_amount_unchanged(body, row)
    if row["payroll_application_count"] != body.expected_count:
        raise ValueError("Counts changed. Refresh and review before recording payment.")
    if row["payment"]:
        raise ValueError("Payment already recorded for this bidder and week")
    conn.execute("INSERT INTO bidder_payments(bidder_id,week_start,application_count,amount_cents,paid_at,note) VALUES(?,?,?,?,?,?)",
        (bidder_id,start.isoformat(),row["payroll_application_count"],int(body.amount * 100),datetime.now(timezone.utc).isoformat(),body.note.strip()))
