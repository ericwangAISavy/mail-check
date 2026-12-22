"""Compare dated sourcing rows with saved application confirmations."""
from datetime import date, datetime, timedelta, timezone
import re
import sqlite3
import unicodedata
import time
from bisect import bisect_left, bisect_right
from . import payments
from . import native_sourcing as sheets
from .confirmation_counts import receipt_stamp
from .payments import ZONE, sync_receipts
from .sourcing_structure import check_revision

MATCHING_WINDOW_DAYS = 10


def company_key(value):
    name = unicodedata.normalize("NFKC", value or "").casefold().strip()
    # Dotted initialisms are harmless aliases; meaningful company words are not.
    name = re.sub(r"\b(?:[^\W\d_]\.){2,}", lambda m: m[0].replace(".", ""), name)
    words = re.findall(r"[^\W_]+", name)
    while words and words[-1] in {"inc", "incorporated", "llc", "ltd", "limited", "corp", "corporation", "plc"}:
        words.pop()
    return " ".join(words)


def role_key(value):
    name = unicodedata.normalize("NFKC", value or "").casefold()
    name = re.sub(r"\s*[|,]\s*(?:remote|hybrid|onsite|on-site)(?:\s*[,(/].*)?\s*$", "", name)
    name = re.sub(r"[^\w+#]+", " ", name).replace("_", " ")
    words = name.split()
    return " ".join({"sr": "senior", "jr": "junior"}.get(word, word) for word in words)


def _contains_name(left, right):
    """Accept either whole normalized phrase inside the other, never word fragments."""
    return bool(left and right and (f" {left} " in f" {right} " or f" {right} " in f" {left} "))


def _matching_plan(conn, rows, receipts, *, early_since, explanations=None):
    """Bind confirmations to every eligible row in the winning matching tier.

    Index candidates by account/company/role/date instead of comparing each
    receipt with every job. Without a role or job reference, match by company.
    Saved proof can be shared only while its original row remains a candidate.
    """
    groups, company_words, company_roles = {}, {}, {}
    rows_by_id = {row['id']: row for row in rows}
    for row in rows:
        if not row['work_date'] or not (row['link'] or '').strip():
            continue
        company, role = company_key(row['company']), role_key(row['role'])
        if not company:
            continue
        account = row['account_id']
        company_roles.setdefault((account, company), set()).add(role)
        for word in set(company.split()):
            company_words.setdefault((account, word), set()).add(company)
        for key in ((row['account_id'], company, role), (row['account_id'], company, None)):
            groups.setdefault(key, {}).setdefault(row['work_date'], []).append(row['id'])
    indexed = {key: (sorted(days), days) for key, days in groups.items()}
    matching_groups, company_aliases = {}, {}
    from .sourcing_fallbacks import _content, _references, _identity
    # Batch-load only role-less receipts for companies present in this account's
    # candidate index. Job references must not be discarded with a missing role.
    company_receipts = {(r['account_id'],r['message_id']):r for r in _content(conn,[
        dict(r) for r in receipts if not (r['role'] or '').strip()
        and any((r['account_id'],word) in company_words for word in company_key(r['company']).split())])}

    def compatible_groups(account, company, role, partial, aliases):
        key = (account, company, role, partial, aliases)
        if key in matching_groups:
            return matching_groups[key]
        alias_key = (account, company)
        if aliases and alias_key not in company_aliases:
            words = company.split()
            variants = set()
            # Shorter saved names are complete phrases inside the receipt.
            # For longer names, intersect word postings before testing order.
            for start in range(len(words)):
                for end in range(start + 1, len(words) + 1):
                    name = ' '.join(words[start:end])
                    if (account, name) in company_roles:
                        variants.add(name)
            postings = [company_words.get((account, word), set()) for word in set(words)]
            if postings and all(postings):
                postings.sort(key=len)
                longer = postings[0].intersection(*postings[1:])
                variants.update(name for name in longer if _contains_name(company, name))
            company_aliases[alias_key] = variants
        keys = []
        for name in company_aliases[alias_key] if aliases else (company,):
            if not partial:
                value = (account, name, role)
                if value in indexed:
                    keys.append(value)
            else:
                keys.extend((account, name, saved_role) for saved_role in company_roles.get((account, name), ())
                    if saved_role != role and _contains_name(role, saved_role))
        matching_groups[key] = [indexed[value] for value in keys]
        return matching_groups[key]

    reservations = {}
    receipt_keys = {(r['account_id'],r['message_id']) for r in receipts}
    message_ids = sorted({key[1] for key in receipt_keys})
    # Only inspect reservations for this batch of receipts, not all history.
    for offset in range(0,len(message_ids),800):
        batch = message_ids[offset:offset+800]
        placeholders = ','.join('?' for _ in batch)
        for row in conn.execute("""SELECT e.message_id,r.id,t.account_id FROM sourcing_check_activity e
            JOIN native_rows r ON r.id=e.row_id JOIN native_tabs t ON t.id=r.tab_id
            JOIN native_books b ON b.id=t.book_id JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL
            JOIN native_columns cc ON cc.tab_id=t.id AND cc.kind='check'
            JOIN native_cells c ON c.row_id=r.id AND c.column_id=cc.id AND c.value='true'
            JOIN native_columns lc ON lc.tab_id=t.id AND lc.kind='link'
            JOIN native_cells l ON l.row_id=r.id AND l.column_id=lc.id AND trim(l.value)!=''
            WHERE e.message_id IN (""" + placeholders + ")", batch):
            key = (row['account_id'],row['message_id'])
            if key in receipt_keys:
                reservations.setdefault(key, set()).add(row['id'])
    today = payments.today().isoformat()
    plan = {}
    for receipt in receipts:
        company = company_key(receipt['company'])
        role = role_key(receipt['role']) if (receipt['role'] or '').strip() else None
        if role == '':
            continue
        stamp = receipt_stamp(receipt['received_at'])
        if stamp is None:
            continue
        day = stamp.astimezone(ZONE).date()
        candidates = set()
        # Preserve the original exact match before broadening either name.
        tiers = ((False, False), (False, True)) if role is None else ((False, False), (False, True), (True, True))
        for partial, aliases in tiers:
            for dates, by_date in compatible_groups(receipt['account_id'], company, role, partial, aliases):
                for source_day in dates[bisect_left(dates, (day-timedelta(days=MATCHING_WINDOW_DAYS - 1)).isoformat()):bisect_right(dates, day.isoformat())]:
                    candidates.update(by_date[source_day])
                if day >= early_since:
                    for source_day in dates[bisect_right(dates, max(today, day.isoformat())):]:
                        candidates.update(by_date[source_day])
            if role is None:
                content = company_receipts.get((receipt['account_id'],receipt['message_id']))
                if content and _references(content):
                    # A missing classification role does not erase an explicit
                    # job identity present in the original confirmation.
                    candidates = {rid for rid in candidates if _identity(content,dict(rows_by_id[rid]))}
            if candidates:
                break
        reserved = reservations.get((receipt['account_id'], receipt['message_id']), set())
        if reserved:
            share = bool(candidates & reserved)
            if explanations is not None:
                if not share:
                    for row_id in candidates - reserved:
                        explanations[row_id] = 'A matching confirmation is already linked to a checked job.'
            # Keep saved proof. Share it only with compatible candidates,
            # never move a reclassified receipt to an unrelated company or role.
            if not share:
                candidates &= reserved
        if not candidates:
            continue
        match = (stamp, receipt['message_id'])
        for row_id in candidates:
            if row_id not in plan or match < plan[row_id]:
                plan[row_id] = match
    return plan


def _combined_matching_plan(conn, rows, receipts, *, early_since, explanations=None, evidence=None, include_history=False, postings=None):
    """Preserve the legacy plan, then OR in independently supported bindings."""
    legacy = _matching_plan(conn, rows, receipts, early_since=early_since, explanations=explanations)
    from .sourcing_fallbacks import historical_rows, extend_plan
    originals = {row['id'] for row in rows}
    extra = historical_rows(conn, receipts, early_since=early_since) if include_history else []
    combined_rows = [*rows, *[row for row in extra if row['id'] not in originals]]
    plan = extend_plan(conn, combined_rows, receipts, legacy, early_since=early_since,
        postings=postings, evidence=evidence, explanations=explanations)
    # Only a positively identified historical application can enter a scoped
    # write pass. The original matcher never sees this expanded candidate set.
    rows.extend(row for row in extra if row['id'] in plan and row['id'] not in originals)
    return plan


def verify(conn, tab, operation, revision, work_date):
    day = sheets.date_scope(work_date)
    if day in (None, "all"):
        raise ValueError("Choose a job date before checking applications.")
    if not tab["account_id"]:
        raise ValueError("This sheet needs a connected account before checking applications.")
    selected = date.fromisoformat(day)
    current = payments.today()
    early_since = current - timedelta(days=MATCHING_WINDOW_DAYS - 1)
    selected_until = selected + timedelta(days=MATCHING_WINDOW_DAYS - 1)
    early_lower = datetime.combine(early_since, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
    early_upper = datetime.combine(current + timedelta(days=1), datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
    lower = datetime.combine(selected, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
    upper = datetime.combine(selected + timedelta(days=MATCHING_WINDOW_DAYS), datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
    payload = {"action": "verify", "revision": revision, "work_date": day}
    explanations = {}
    evidence = {}
    saved_evidence = {}
    from .sourcing_fallbacks import prepare_postings, save_evidence
    prepare_postings(conn, since=min(selected,current-timedelta(days=MATCHING_WINDOW_DAYS-1)),
        until=max(selected+timedelta(days=MATCHING_WINDOW_DAYS-1),current), accounts={tab['account_id']})
    with sheets.atomic(conn):
        if not sheets.check_operation(conn, tab["id"], operation, payload):
            check_revision(conn, tab["id"], revision)
            first, second = sorted(((selected, selected_until), (early_since, current)))
            if second[0] <= first[1] + timedelta(days=1):
                sync_receipts(conn, since=first[0], until=max(first[1], second[1]), account_id=tab['account_id'])
            else:
                for start, end in (first, second):
                    sync_receipts(conn, since=start, until=end, account_id=tab['account_id'])
            receipts = list(conn.execute("""SELECT account_id,company,role,received_at,message_id
                FROM application_receipts WHERE account_id=? AND category='application_ack'
                AND ((julianday(received_at)>=julianday(?) AND julianday(received_at)<julianday(?))
                  OR (julianday(received_at)>=julianday(?) AND julianday(received_at)<julianday(?)))""",
                (tab['account_id'], lower, upper, early_lower, early_upper)))
            candidates = conn.execute("""SELECT r.id,r.tab_id,r.work_date,t.account_id,
                company.value AS company,role.value AS role,link.value AS link,checked.value AS checked
                FROM native_rows r JOIN native_tabs t ON t.id=r.tab_id
                JOIN native_books b ON b.id=t.book_id JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL
                JOIN native_columns cc ON cc.tab_id=t.id AND cc.kind='company'
                JOIN native_columns rc ON rc.tab_id=t.id AND rc.kind='role'
                JOIN native_columns lc ON lc.tab_id=t.id AND lc.kind='link'
                JOIN native_columns hc ON hc.tab_id=t.id AND hc.kind='check'
                LEFT JOIN native_cells checked ON checked.row_id=r.id AND checked.column_id=hc.id
                LEFT JOIN native_cells company ON company.row_id=r.id AND company.column_id=cc.id
                LEFT JOIN native_cells role ON role.row_id=r.id AND role.column_id=rc.id
                JOIN native_cells link ON link.row_id=r.id AND link.column_id=lc.id AND trim(link.value)!=''
                WHERE t.account_id=? AND (t.archived=0 OR t.id=?) AND r.work_date IS NOT NULL""", (tab['account_id'],tab['id'])).fetchall()
            plan = _combined_matching_plan(conn, candidates, receipts, early_since=early_since, explanations=explanations, evidence=evidence)
            columns = {row["kind"]: row["id"] for row in conn.execute("SELECT id,kind FROM native_columns WHERE tab_id=?", (tab["id"],))}
            if not all(kind in columns for kind in ("company", "role", "link", "check")):
                raise ValueError("The sheet needs Company, Role, Job link and Check columns.")
            for row in conn.execute("""SELECT r.id,r.work_date,company.value AS company,role.value AS role,link.value AS link,
                (SELECT c.value FROM native_cells c WHERE c.row_id=r.id AND c.column_id=?) AS checked
                FROM native_rows r LEFT JOIN native_cells company ON company.row_id=r.id AND company.column_id=?
                LEFT JOIN native_cells link ON link.row_id=r.id AND link.column_id=?
                LEFT JOIN native_cells role ON role.row_id=r.id AND role.column_id=?
                WHERE r.tab_id=? AND (r.work_date=? OR r.work_date>?)""", (columns["check"], columns["company"], columns["link"], columns["role"], tab["id"], day, current.isoformat())).fetchall():
                if not (row["company"] or "").strip() and not (row["link"] or "").strip():
                    continue
                if row['checked'] == 'true':
                    continue
                match = plan.get(row['id'])
                checked = bool(match)
                if match:
                    from .sourcing_activity import confirm
                    confirm(conn,row['id'],*match)
                    save_evidence(conn,row['id'],evidence.get(row['id']))
                    if row['id'] in evidence:
                        saved_evidence[row['id']] = evidence[row['id']]
                conn.execute("""INSERT INTO native_cells(row_id,column_id,value) VALUES(?,?,?)
                    ON CONFLICT(row_id,column_id) DO UPDATE SET value=excluded.value,version=native_cells.version+1 WHERE native_cells.value!='true' AND native_cells.value IS NOT excluded.value""",
                    (row["id"], columns["check"], str(checked).lower()))
            from .sourcing_activity import record
            record(conn, "tab-check", sample=True)
            sheets.record_operation(conn, tab["id"], operation, payload)
        result = sheets.snapshot(conn, tab)
        check = next(i for i, col in enumerate(result["columns"]) if col["kind"] == "check")
        result["verification"] = {"day": day, "timezone": ZONE.key,
            "fallback_matches": [{"row_id":rid,**detail} for rid,detail in saved_evidence.items()],
            "checked": sum(row[check]["value"] == "true" for i,row in enumerate(result["rows"][1:],1) if result["row_dates"][i] == day),
            "future_checked": sum(row[check]["value"] == "true" for i,row in enumerate(result["rows"][1:],1)
                if result["row_dates"][i] and result["row_dates"][i] > current.isoformat() and result["row_dates"][i] != day)}
        company_col = next(i for i, col in enumerate(result['columns']) if col['kind']=='company')
        link_col = next(i for i, col in enumerate(result['columns']) if col['kind']=='link')
        unmatched = []
        for i, row in enumerate(result['rows'][1:],1):
            source_day = result['row_dates'][i]
            if not source_day or (source_day != day and source_day <= current.isoformat()):
                continue
            if row[check]['value']=='true' or not str(row[link_col]['value'] or '').strip():
                continue
            row_id = result['row_ids'][i]
            unmatched.append({'row_id':row_id,'sheet_row':i,'work_date':source_day,
                'company':str(row[company_col]['value'] or ''),
                'reason':explanations.get(row_id,'No eligible confirmation for this mailbox, company, role and date window.')})
        account = conn.execute('SELECT email FROM accounts WHERE id=?',(tab['account_id'],)).fetchone()
        result['verification']['account_email'] = account['email'] if account else None
        result['verification']['unmatched_count'] = len(unmatched)
        result['verification']['unmatched'] = unmatched[:50]
        return result


def verify_all(conn, *, refresh_since=None, refresh_until=None, sample=True, week_only=False, rebuild=False):
    """Refresh active account sheets against receipts in each row’s ten-day window.

    A bounded refresh includes links from nine days before its receipt window and all later pre-registered dates. Recent receipts can match early work on future rows.
    Keep earlier receipts too so reconciliation never shifts an existing match
    to a later duplicate email. Passive report reads do not create check runs.

    Compute each phase in a consistent WAL snapshot. If a concurrent edit
    invalidates a pending write, retry the phase against a fresh snapshot.
    """
    if (week_only or rebuild) and (not refresh_since or not refresh_until):
        raise ValueError("A week is required for a scoped refresh.")
    from .sourcing_fallbacks import prepare_postings
    prepare_postings(conn, since=refresh_since or payments.today()-timedelta(days=MATCHING_WINDOW_DAYS-1),
        until=refresh_until or payments.today(), network=sample)
    def refresh_receipts():
        with sheets.atomic(conn, deferred=True):
            sync_receipts(conn, since=refresh_since if week_only else None,
                          until=refresh_until if week_only else None, stage_changes=True)

    _retry_snapshot(conn, refresh_receipts)
    return _retry_snapshot(conn, lambda: _verify_all_rows(conn, refresh_since, refresh_until, sample, week_only))


def _retry_snapshot(conn, operation):
    try:
        return operation()
    except sqlite3.OperationalError as exc:
        code = getattr(exc, 'sqlite_errorcode', None)
        if code == sqlite3.SQLITE_BUSY:
            # Use the connection's busy timeout to wait for an active writer
            # before taking a fresh snapshot. Release the writer slot immediately.
            conn.execute('BEGIN IMMEDIATE')
            conn.rollback()
        elif code != sqlite3.SQLITE_BUSY_SNAPSHOT:
            raise
    return operation()


def verify_live_account(conn, account_id, generation):
    """Use already-saved receipts and cached evidence for a recent mailbox check."""
    today = payments.today()
    since = today - timedelta(days=MATCHING_WINDOW_DAYS - 1)
    return _retry_snapshot(conn, lambda: _verify_all_rows(
        conn, since, today, False, False, account_id=account_id, generation=generation))


def _verify_all_rows(conn, refresh_since, refresh_until, sample, week_only, *, account_id=None, generation=None):
    def in_week(stamp):
        if not stamp:
            return False
        try:
            received = datetime.fromisoformat(str(stamp).replace('Z', '+00:00'))
        except (ValueError, TypeError):
            return False
        day = received.replace(tzinfo=received.tzinfo or timezone.utc).astimezone(ZONE).date()
        return refresh_since <= day <= refresh_until
    source_since = refresh_since - timedelta(days=MATCHING_WINDOW_DAYS - 1) if refresh_since else None
    from .sourcing_fallbacks import save_evidence
    evidence = {}
    with sheets.atomic(conn, deferred=True):
        tabs = {row["id"] for row in conn.execute("""SELECT t.id FROM native_tabs t
            JOIN accounts a ON a.id=t.account_id JOIN native_books b ON b.id=t.book_id
            JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL WHERE t.archived=0 OR ?""", (week_only,))}
        row_prefix = ""
        row_source = "native_rows"
        row_parameters = []
        receipt_scope = ""
        receipt_parameters = []
        if refresh_since:
            lower = datetime.combine(source_since, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
            upper = datetime.combine(refresh_until + timedelta(days=1), datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
            row_scope = "(r.work_date>=?"
            row_parameters.append(source_since.isoformat())
            if week_only:
                event_lower = datetime.combine(refresh_since, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat()
                row_scope += " OR (julianday(e.confirmed_at)>=julianday(?) AND julianday(e.confirmed_at)<julianday(?)) OR (e.confirmed_at IS NOT NULL AND julianday(e.confirmed_at) IS NULL)"
                row_parameters.extend((event_lower, upper))
            row_scope += ")"
            if account_id is not None:
                row_scope += " AND r.tab_id IN (SELECT id FROM native_tabs WHERE account_id=?)"
                row_parameters.append(account_id)
            # Materialize the small date candidate set before touching the four
            # cell columns. Otherwise SQLite can join every historical cell
            # before applying the OR on a stale confirmation's timestamp.
            row_prefix = "WITH candidate_rows AS MATERIALIZED (SELECT r.* FROM native_rows r LEFT JOIN sourcing_check_activity e ON e.row_id=r.id WHERE " + row_scope + ") "
            row_source = "candidate_rows"
            # Keep Python's existing parser authoritative for unusual legacy
            # timestamps that SQLite cannot parse. Standard receipts use the
            # existing category/date index; no new index or schema is needed.
            receipt_scope = " AND ((julianday(received_at)>=julianday(?) AND julianday(received_at)<julianday(?)) OR julianday(received_at) IS NULL)"
            receipt_parameters.extend((lower, upper))
        row_parameters.extend((week_only, week_only))
        mailbox_scope = ""
        if account_id is not None:
            mailbox_scope = " AND t.account_id=?"
            row_parameters.append(account_id)
            receipt_scope += " AND account_id=?"
            receipt_parameters.append(account_id)
        rows = conn.execute(row_prefix + """SELECT r.id,r.tab_id,r.work_date,t.account_id,check_col.id AS check_column,
            company.value AS company,role.value AS role,link.value AS link,checked.value AS checked,
            e.confirmed_at,e.source AS check_source
            FROM """ + row_source + """ r JOIN native_tabs t ON t.id=r.tab_id
            JOIN accounts a ON a.id=t.account_id
            JOIN native_books b ON b.id=t.book_id JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL
            JOIN native_columns company_col ON company_col.tab_id=t.id AND company_col.kind='company'
            JOIN native_columns role_col ON role_col.tab_id=t.id AND role_col.kind='role'
            JOIN native_columns link_col ON link_col.tab_id=t.id AND link_col.kind='link'
            JOIN native_columns check_col ON check_col.tab_id=t.id AND check_col.kind='check'
            LEFT JOIN native_cells company ON company.row_id=r.id AND company.column_id=company_col.id
            LEFT JOIN native_cells role ON role.row_id=r.id AND role.column_id=role_col.id
            LEFT JOIN native_cells link ON link.row_id=r.id AND link.column_id=link_col.id
            LEFT JOIN native_cells checked ON checked.row_id=r.id AND checked.column_id=check_col.id
            LEFT JOIN sourcing_check_activity e ON e.row_id=r.id
            WHERE (t.archived=0 OR ?) AND (r.work_date IS NOT NULL OR (? AND e.confirmed_at IS NOT NULL))
            AND (trim(COALESCE(company.value,''))!='' OR trim(COALESCE(link.value,''))!='' OR e.confirmed_at IS NOT NULL)""" + mailbox_scope, row_parameters).fetchall()
        if refresh_since:
            rows = [r for r in rows if (r["work_date"] and source_since.isoformat() <= r["work_date"])
                    or (week_only and in_week(r["confirmed_at"]))]
        receipts = list(conn.execute("SELECT account_id,received_at,company,role,message_id FROM application_receipts WHERE category='application_ack'" + receipt_scope, receipt_parameters))
        plan = _combined_matching_plan(conn, rows, receipts, early_since=refresh_since or (payments.today()-timedelta(days=MATCHING_WINDOW_DAYS - 1)), evidence=evidence, include_history=bool(refresh_since))
        changed_tabs = set()
        checked_count = changed_count = fallback_count = 0
        for row in rows:
            # Every checking path fills unchecked rows only. Saved proof/date
            # metadata is accounting history and must never be refreshed here.
            if row['checked'] == 'true':
                checked_count += 1
                continue
            match = plan.get(row['id'])
            if week_only:
                # Source dates can precede the receipt week. Never rewrite a
                # completion already attributed to another accounting week.
                if row['confirmed_at'] and not in_week(row['confirmed_at']):
                    continue
                sourced_in_week = bool(row['work_date'] and
                    refresh_since.isoformat() <= row['work_date'] <= refresh_until.isoformat())
                if row['checked'] == 'true' and not row['confirmed_at'] and not sourced_in_week:
                    continue
                if match and not in_week(match[0]):
                    match = None
                if not match and not in_week(row['confirmed_at']) and not sourced_in_week:
                    continue
            checked = row['checked'] == 'true' or bool(match)
            if match:
                from .sourcing_activity import confirm
                confirm(conn,row['id'],*match)
                save_evidence(conn,row['id'],evidence.get(row['id']))
                fallback_count += int(row['id'] in evidence)
                if row['confirmed_at'] != match[0].isoformat():
                    changed_tabs.add(row['tab_id'])
            checked_count += int(checked)
            value = str(checked).lower()
            # Blank and "false" both mean unchecked. Rewriting one as the other
            # would bump the sheet revision and make an open editor's next save
            # fail with "the sheet changed" though nothing visible did.
            if row["checked"] == value or (not checked and (row["checked"] or "") in ("", "false")):
                continue
            conn.execute("""INSERT INTO native_cells(row_id,column_id,value) VALUES(?,?,?)
                ON CONFLICT(row_id,column_id) DO UPDATE SET value=excluded.value,version=native_cells.version+1""",
                (row["id"], row["check_column"], value))
            changed_tabs.add(row["tab_id"])
            changed_count += 1
        if changed_tabs:
            conn.executemany("UPDATE native_tabs SET revision=revision+1,updated_at=? WHERE id=?",
                [(time.time(), tab_id) for tab_id in changed_tabs])
        from .sourcing_activity import record
        if sample:
            record(conn, "global-check", sample=True)
        if generation is not None:
            conn.execute("DELETE FROM sourcing_pending_verification WHERE account_id=? AND generation=?", (account_id, generation))
        return {"tabs": len(tabs), "rows": len(rows), "checked": checked_count, "changed": changed_count, "fallback_checked":fallback_count}


def checked_account_counts(conn, start, end):
    """Count job links once per saved row, attributed to its dated account assignment."""
    return {(row["bidder_id"], row["account_id"], row["work_date"]): row["count"] for row in conn.execute(f"""WITH {_CHECKED_LINKS}
        SELECT b.bidder_id,t.account_id,r.work_date,COUNT(*) AS count FROM checked_links r
        JOIN native_tabs t ON t.id=r.tab_id JOIN native_books b ON b.id=t.book_id
        WHERE r.work_date>=? AND r.work_date<=? AND EXISTS (
            SELECT 1 FROM bidder_assignments a WHERE a.bidder_id=b.bidder_id AND a.account_id=t.account_id
            AND a.start_date<=r.work_date AND (a.end_date IS NULL OR a.end_date>=r.work_date))
        GROUP BY b.bidder_id,t.account_id,r.work_date""", (start, end))}


def checked_counts(conn, start, end):
    counts = {}
    for (bidder_id, _account_id, day), count in checked_account_counts(conn, start, end).items():
        counts[bidder_id, day] = counts.get((bidder_id, day), 0) + count
    return counts


def completed_account_counts(conn, start, end, *, dated_manual_checks=False, intervals=None, through=None):
    """Count completed links by Chicago day. Use start=None for all history.

    Workload reports opt into recorded manual check dates. Undated checks use
    their sourcing day. An optional through instant cuts off timed checks.
    """
    counts = {}
    for row in _completed_account_rows(conn, start, end, dated_manual_checks=dated_manual_checks,
                                       timed=intervals is not None, through=through):
        key = (row['bidder_id'], row['account_id'], row['day'])
        counts[key] = counts.get(key, 0) + row['n']
        if intervals is not None and row['interval'] is not None:
            intervals[(*key, row['interval'])] = row['n']
    return counts


_CHECKED_LINKS = """checked_links AS NOT MATERIALIZED (
    SELECT r.id AS row_id,r.tab_id,r.work_date FROM native_rows r
    JOIN native_columns cc ON cc.tab_id=r.tab_id AND cc.kind='check'
    JOIN native_cells c ON c.row_id=r.id AND c.column_id=cc.id AND c.value='true'
    JOIN native_columns lc ON lc.tab_id=r.tab_id AND lc.kind='link'
    JOIN native_cells l ON l.row_id=r.id AND l.column_id=lc.id AND trim(l.value)!=''
    UNION ALL SELECT row_id,tab_id,work_date FROM sourcing_retained_completions
)"""


def verified_link_counts(conn, start, end, *, intervals=None):
    """Return email-matched counts and combined verified counts by bidder, account and day."""
    from .application_confirmation import approved_checked_applications

    lower = datetime.combine(start, datetime.min.time(), ZONE).isoformat()
    upper = datetime.combine(end + timedelta(days=1), datetime.min.time(), ZONE).isoformat()
    approvals = {row['row_id']: row for row in approved_checked_applications(conn)}
    matched, screenshots = {}, {}

    def record(counts, row, stamp):
        key = (row['bidder_id'], row['account_id'], stamp.astimezone(ZONE).date().isoformat())
        counts[key] = counts.get(key, 0) + 1
        if intervals is not None:
            bucket = int(stamp.timestamp()) // 900 * 900
            interval = (*key, bucket)
            intervals[interval] = intervals.get(interval, 0) + 1

    for row in conn.execute(f"""WITH {_CHECKED_LINKS}
        SELECT e.row_id,e.bidder_id,e.account_id,e.confirmed_at FROM sourcing_check_activity e
        JOIN checked_links l ON l.row_id=e.row_id
        WHERE e.message_id IS NOT NULL AND julianday(e.confirmed_at)>=julianday(?)
          AND julianday(e.confirmed_at)<julianday(?)""", (lower, upper)):
        if row['row_id'] not in approvals and (stamp := receipt_stamp(row['confirmed_at'])):
            record(matched, row, stamp)
    for row in approvals.values():
        stamp = datetime.fromtimestamp(row['decided_at'], ZONE)
        if start <= stamp.date() <= end:
            record(screenshots, row, stamp)
    verified = dict(matched)
    for key, count in screenshots.items():
        verified[key] = verified.get(key, 0) + count
    return matched, verified


def _completed_account_rows(conn, start, end, *, dated_manual_checks, timed=False, through=None):
    last = date.fromisoformat(end)
    if through is not None:
        last = min(last, through.astimezone(ZONE).date())
    if start is not None and date.fromisoformat(start) > last:
        return
    upper = datetime.combine(last+timedelta(days=1),datetime.min.time(),ZONE).astimezone(timezone.utc).isoformat()
    # The workload chart can date a manual check when the action was recorded.
    # Accounting keeps its existing attribution for manual and baseline rows.
    completion = ("CASE WHEN julianday(e.confirmed_at) IS NOT NULL THEN e.confirmed_at "
                  "WHEN e.source='manual-edit' THEN e.detected_at END"
                  if dated_manual_checks else "e.confirmed_at")
    time_filters = [f"julianday({completion})<julianday(?)"]
    time_params = [upper]
    if start is None:
        def chicago_day(value):
            stamp = receipt_stamp(value)
            return stamp.astimezone(ZONE).date().isoformat() if stamp else None

        conn.create_function("check_chicago_day", 1, chicago_day, deterministic=True)
        day_sql, day_params = f"check_chicago_day({completion})", []
    else:
        first = date.fromisoformat(start)
        day_sql, day_params = payments.accounting_day_case(completion, first, last)
        time_filters.append(f"julianday({completion})>=julianday(?)")
        time_params.append(datetime.combine(first, datetime.min.time(), ZONE).astimezone(timezone.utc).isoformat())
    if through is not None:
        time_filters.append(f"julianday({completion})<=julianday(?)")
        time_params.append(through.isoformat())
    # Aggregate inside SQLite rather than allocating one Python event object per
    # checked row, then scanning assignments for each object a second time.
    interval_sql = "CAST(strftime('%s', " + completion + ") AS INTEGER) / 900 * 900" if timed else "NULL"
    matched_sql = f"""WITH {_CHECKED_LINKS}, completions AS MATERIALIZED (
        SELECT row_id,{day_sql} AS day,{interval_sql} AS interval FROM sourcing_check_activity e
        WHERE {" AND ".join(time_filters)})
        SELECT b.bidder_id,t.account_id,e.day,e.interval,COUNT(*) AS n FROM completions e
        JOIN checked_links r ON r.row_id=e.row_id JOIN native_tabs t ON t.id=r.tab_id
        JOIN native_books b ON b.id=t.book_id JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL
        WHERE e.day IS NOT NULL AND EXISTS (SELECT 1 FROM bidder_assignments a WHERE a.bidder_id=b.bidder_id AND a.account_id=t.account_id
          AND a.start_date<=e.day AND (a.end_date IS NULL OR a.end_date>=e.day))
        GROUP BY b.bidder_id,t.account_id,e.day,e.interval"""
    yield from conn.execute(matched_sql, (*day_params, *time_params))
    source_filter = "r.work_date<=?" if start is None else "r.work_date BETWEEN ? AND ?"
    source_params = [last.isoformat()] if start is None else [start, last.isoformat()]
    manual_sql = f"""WITH {_CHECKED_LINKS}
        SELECT b.bidder_id,t.account_id,r.work_date AS day,NULL AS interval,COUNT(*) AS n
        FROM checked_links r JOIN native_tabs t ON t.id=r.tab_id JOIN native_books b ON b.id=t.book_id
        JOIN bidders p ON p.id=b.bidder_id AND p.removed_at IS NULL
        LEFT JOIN sourcing_check_activity e ON e.row_id=r.row_id
        WHERE julianday({completion}) IS NULL AND {source_filter}
        AND EXISTS (SELECT 1 FROM bidder_assignments a WHERE a.bidder_id=b.bidder_id AND a.account_id=t.account_id
          AND a.start_date<=r.work_date AND (a.end_date IS NULL OR a.end_date>=r.work_date))
        GROUP BY b.bidder_id,t.account_id,r.work_date"""
    yield from conn.execute(manual_sql, source_params)
