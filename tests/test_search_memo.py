"""Remembered email searches must be faster and otherwise unobservable."""
import json
import random
import shutil
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta

import pytest

from mailcheck import db, native_sourcing as sheets, payments, search_memo, sourcing_fallbacks as fallbacks
from mailcheck import sourcing_verification as verification
from mailcheck.confirmation_counts import job_references


@pytest.fixture(autouse=True)
def empty_memos():
    fallbacks._found_links.clear(); fallbacks._found_ids.clear()
    yield
    fallbacks._found_links.clear(); fallbacks._found_ids.clear()


UUIDS = [f'{n:08x}-1111-4222-8333-444455556666' for n in range(40)]


def _workspace(path, seed):
    """Applications and confirmations covering every kind of evidence the matcher reads."""
    rng = random.Random(seed)
    today = payments.today()
    conn = db.connect(path)
    conn.execute("INSERT INTO bidders(id,name,created_at) VALUES(1,'B','2026-01-01')")
    conn.commit()
    book = sheets.create_book(conn, 1, 'Applications')
    companies = ['Acme', 'Acme Labs', 'Orbit & Sons', 'Nova Data', 'Pixel']
    roles = ['Software Engineer', 'Senior Software Engineer', 'Data Engineer', 'Platform Lead']
    n = 0
    for label in ('one', 'two'):
        account = db.add_account(conn, label=label, email=f'{label}@example.test')
        tab = sheets.create_tab(conn, book, account, label)
        conn.execute("INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date) VALUES(1,?,?,'2026-01-01')", (account, label))
        columns = {row['kind']: row['id'] for row in conn.execute('SELECT id,kind FROM native_columns WHERE tab_id=?', (tab,))}
        for _ in range(40):
            n += 1
            company, role, day = rng.choice(companies), rng.choice(roles), today - timedelta(days=rng.randrange(14))
            slug = company.split()[0].lower()
            jid, uid = str(70000 + n), UUIDS[n % 40]
            link = rng.choice([f'https://boards.greenhouse.io/{slug}/jobs/{jid}', f'https://jobs.lever.co/{slug}/{uid}',
                               f'https://{slug}.wd1.myworkdayjobs.com/x/job/y_R-{jid}', f'https://careers.{slug}.test/jobs/{jid}'])
            conn.execute('INSERT INTO native_rows(id,tab_id,position,work_date) VALUES(?,?,?,?)', (f'row{n}', tab, 1000 + n, day.isoformat()))
            for kind, value in (('company', company), ('role', role), ('link', link), ('check', 'false')):
                conn.execute('INSERT INTO native_cells(row_id,column_id,value) VALUES(?,?,?)', (f'row{n}', columns[kind], value))
            if rng.random() < .8:
                stamp = f'{day.isoformat()}T18:00:00+00:00'
                body = f'Thank you for applying to {company}. We received your application.' + rng.choice(
                    ['', f' Job ID: {jid}', f' requisition R-{jid}', f' posting id {uid}', f' for the {role} role'])
                html = rng.choice([None, f'<a href="{link}?utm=1&amp;x=2">job</a>', f'<p>{uid}</p>', '<a href="https://x.test/jobs/other">x</a>'])
                pk = conn.execute("""INSERT INTO messages(account_id,message_id,uid,folder,from_addr,from_name,subject,date_utc,body_text,original_html,snippet,fetched_at)
                    VALUES(?,?,?,'INBOX','x','x',?,?,?,?,'',?)""", (account, f'mail{n}', str(n), 'Your application', stamp, body, html, stamp)).lastrowid
                conn.execute("""INSERT INTO classifications(message_pk,category,confidence,summary,company,role,model,prompt_version,created_at)
                    VALUES(?,'application_ack',1,'',?,?,'m','1',?)""", (pk, rng.choice([company, company, slug, '']), rng.choice([role, role, '']), stamp))
    conn.commit()
    return conn


def _outcome(conn):
    """Everything a check saves or pays from, except when each row was written."""
    today = payments.today()
    verification.verify_all(conn, sample=False)
    verification.verify_live_account(conn, 1, 1)
    first = today - timedelta(days=20)
    return dict(
        cells=[tuple(r) for r in conn.execute('SELECT row_id,column_id,value FROM native_cells ORDER BY 1,2')],
        receipts=[tuple(r) for r in conn.execute('SELECT * FROM application_receipts ORDER BY 1,2')],
        proof=[tuple(r) for r in conn.execute('SELECT row_id,bidder_id,account_id,work_date,source,confirmed_at,message_id FROM sourcing_check_activity ORDER BY 1')],
        evidence=[tuple(r) for r in conn.execute('SELECT row_id,account_id,message_id,rule,detail,posting_key,posting_title FROM sourcing_match_evidence ORDER BY 1')],
        paid=verification.completed_account_counts(conn, first.isoformat(), today.isoformat(), dated_manual_checks=True))


@pytest.mark.parametrize('seed', range(6))
def test_matches_proof_and_payment_counts_are_identical_with_and_without_it(tmp_path, monkeypatch, seed):
    # Both runs start from the same file: column ids are random per workspace.
    original = _workspace(tmp_path/'original.db', seed)
    original.execute('PRAGMA wal_checkpoint(TRUNCATE)')
    original.close()
    results = {}
    for setting in ('0', '1'):
        monkeypatch.setenv(search_memo.ENV, setting)
        conn = db.connect(shutil.copy(tmp_path/'original.db', tmp_path/f'{setting}.db'))
        steps = [_outcome(conn), _outcome(conn)]
        # Edited emails must be read again, and new links in them must count.
        conn.execute("UPDATE messages SET body_text=body_text||' Job ID: '||(70000+uid) WHERE uid%3=0")
        conn.execute("UPDATE messages SET original_html=NULL WHERE uid%5=0")
        conn.execute("UPDATE native_cells SET value='false' WHERE value='true'")
        conn.execute('DELETE FROM sourcing_check_activity')
        conn.commit()
        steps += [_outcome(conn)]
        conn.close()
        results[setting] = steps
        if setting == '0':
            assert not len(fallbacks._found_links) and not len(fallbacks._found_ids)
    assert results['0'] == results['1']
    # The data must exercise every part, or equality would prove nothing.
    assert len(fallbacks._found_links) and len(fallbacks._found_ids) and all(results['1'][0].values())


def test_unchanged_email_is_searched_once(monkeypatch):
    searches = []
    real = fallbacks._find_references
    monkeypatch.setattr(fallbacks, '_find_references', lambda receipt: searches.append(1) or real(receipt))
    first = job_references('Hi', 'Job ID: 12345', None)
    assert json.loads(first) == ['12345'] and job_references('Hi', 'Job ID: 12345', None) == first
    assert len(searches) == 1
    assert json.loads(job_references('Hi', 'Job ID: 67890', None)) == ['67890'] and len(searches) == 2


def test_refilled_receipt_never_uses_the_earlier_text():
    empty = {'subject': 'Hi'}
    assert fallbacks._reference_text(empty) == 'Hi  ' and fallbacks._found_ids.get(('x',), lambda: 1) == 1
    fallbacks._remembered(fallbacks._found_ids, empty, ('greenhouse', '12345'), lambda: False)
    refilled = {**empty, 'body_text': 'Job ID: 12345'}
    assert '12345' in fallbacks._reference_text(refilled)
    assert fallbacks._remembered(fallbacks._found_ids, refilled, ('greenhouse', '12345'),
        lambda: fallbacks._mentions_id(fallbacks._reference_text(refilled), 'greenhouse', '12345')) is True
    # The answer for the email without that text is untouched.
    assert fallbacks._remembered(fallbacks._found_ids, {'subject': 'Hi'}, ('greenhouse', '12345'), lambda: None) is False


def test_callers_cannot_change_a_remembered_result():
    receipt = {'body_text': 'Job ID: 12345'}
    fallbacks._references(receipt).add('added by a caller')
    assert fallbacks._references({'body_text': 'Job ID: 12345'}) == {'12345'}


def test_memo_is_bounded_and_drops_what_is_no_longer_used():
    memo = search_memo.Memo(10)
    memo.get('kept', lambda: 0)
    for n in range(100):
        memo.get(n, lambda: n)
        assert memo.get('kept', lambda: pytest.fail('dropped while in use')) == 0
        assert len(memo) <= 10
    assert memo.get(1, lambda: 'again') == 'again'


def test_memo_is_safe_across_threads():
    memo = search_memo.Memo(50)
    with ThreadPoolExecutor(8) as pool:
        assert all(pool.map(lambda n: memo.get(n % 70, lambda: n % 70) == n % 70, range(20000)))


def test_fingerprint_separates_texts_and_setting_turns_it_off():
    assert search_memo.fingerprint('ab', 'c') != search_memo.fingerprint('a', 'bc')
    assert search_memo.fingerprint('\ud800')  # damaged characters in an email must not stop a check
    assert search_memo.enabled({}) and search_memo.enabled({search_memo.ENV: '1'})
    assert not any(search_memo.enabled({search_memo.ENV: value}) for value in ('0', 'off', 'FALSE', ' no '))
