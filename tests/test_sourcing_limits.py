"""New links stop while a profile interviews with a company, or once it completed enough there."""
import time
import unittest
from datetime import datetime, timedelta, timezone

from mailcheck import db, sourcing_csv
from mailcheck.sourcing_limits import Companies
from tests import test_native_sourcing as fixtures
from tests.test_payments import mark_checked

DAY = 24 * 3600


class LinkLimitTests(unittest.TestCase):
    setUp = fixtures.NativeSheetTests.setUp
    tab = fixtures.NativeSheetTests.tab
    snapshot = fixtures.NativeSheetTests.snapshot

    def add(self, *companies, tab=None, op=None):
        tab = tab or self.tab()
        self.n = getattr(self, 'n', 0)
        rows = []
        for company in companies:
            self.n += 1
            rows.append([company, 'Engineer', f'https://jobs.test/{self.n}'])
        return self.native.append(self.conn, tab, op or f'add-{self.n}', self.native.snapshot(self.conn, tab)['revision'], rows)

    def complete(self, *companies, tab=None, days_ago=0):
        for company in companies:
            self.add(company, tab=tab)
            mark_checked(self.conn, (tab or self.tab())['id'], f'https://jobs.test/{self.n}')
            self.conn.execute("""UPDATE native_rows SET created_at=:at,link_updated_at=NULL WHERE id=(SELECT row_id FROM native_cells
                WHERE value=:url)""", {'at': time.time() - days_ago * DAY, 'url': f'https://jobs.test/{self.n}'})
            self.conn.commit()

    def interview(self, company, days, *, status='Scheduled', account=None, rank=3):
        start = datetime.now(timezone.utc) + timedelta(days=days)
        event = self.conn.execute("""INSERT INTO interview_events(company,status,start_at,extraction_rank,created_at,updated_at)
            VALUES(?,?,?,?,?,?)""", (company, status, start.isoformat(), rank, start.isoformat(), start.isoformat())).lastrowid
        self.conn.execute("INSERT INTO interview_sources(event_id,account_id,external_message_id) VALUES(?,?,?)",
                          (event, account or self.account_id, f'graph-event:{event}'))
        self.conn.commit()
        return event

    def companies(self, tab=None):
        return [r[0]['value'] for r in self.native.snapshot(self.conn, tab or self.tab())['rows'][1:] if r[0]['value']]

    def test_an_upcoming_or_recent_interview_stops_new_links_for_that_company_only(self):
        for days in (20, 0, -29):
            with self.subTest(days=days):
                name = f'Company{days + 100}x'
                self.interview(name, days)
                result = self.add(f'{name}, Inc.', 'Elsewhere')
                self.assertEqual(result['filtered']['interviewing'], 1)
                detail, = result['filtered']['companies']
                self.assertEqual((detail['company'], detail['reason'], detail['links']), (f'{name}, Inc.', 'interviewing', 1))
                self.assertGreater(detail['until'], datetime.now(timezone.utc).date().isoformat())
        self.assertEqual(set(self.companies()), {'Elsewhere'})

    def test_links_are_accepted_again_a_month_after_the_last_interview(self):
        self.interview('Acme', -31)
        self.assertEqual(self.add('Acme')['filtered']['interviewing'], 0)
        self.interview('Acme', -5)
        self.assertEqual(self.add('Acme')['filtered']['interviewing'], 1)

    def test_cancelled_removed_unconfirmed_and_other_profiles_interviews_do_not_count(self):
        other = db.add_account(self.conn, label='other-limit', email='other@example.test')
        self.interview('Acme', 1, status='Cancelled')
        self.interview('Acme', 1, account=other)
        self.interview('Acme', 1, rank=1)
        removed = self.interview('Acme', 1)
        self.conn.execute("INSERT INTO interview_event_removals VALUES(?,'2026-11-25')", (removed,))
        self.conn.commit()
        self.assertEqual(self.add('Acme')['filtered']['interviewing'], 0)

    def test_a_company_corrected_on_the_pipeline_is_used(self):
        from mailcheck.pipeline_engine import event_alias
        event = self.interview('Interview with Dana', 2)
        self.conn.execute("INSERT INTO pipeline_engine_corrections VALUES(?,'company','Acme','2026-12-01')",
                          (event_alias(self.account_id, f'event:{self.account_id}:{event}'),))
        self.conn.commit()
        self.assertEqual(self.add('Acme')['filtered']['interviewing'], 1)

    def test_a_fourth_link_is_refused_only_after_more_than_two_are_completed(self):
        self.complete('Acme', 'Acme Inc.')
        self.assertEqual(self.add('Acme')['filtered']['completed'], 0)
        mark_checked(self.conn, self.tab_id, f'https://jobs.test/{self.n}')
        self.conn.commit()
        result = self.add('ACME', 'Acme Corp', 'Beta')
        self.assertEqual(result['filtered']['completed'], 2)
        self.assertEqual([(c['company'], c['completed'], c['links']) for c in result['filtered']['companies']],
                         [('ACME', 3, 1), ('Acme Corp', 3, 1)])
        # Everything that was already on the sheet stays.
        self.assertEqual(len(self.companies()), 4)

    def test_completed_links_count_across_bidders_but_never_across_profiles(self):
        book = self.native.create_book(self.conn, 2)
        second = self.native.owned(self.conn, self.native.create_tab(self.conn, book, self.account_id, 'Second'), self.principal)
        self.complete('Acme', 'Acme')
        self.complete('Acme', tab=second)
        self.assertEqual(self.add('Acme', tab=second)['filtered']['completed'], 1)
        account = db.add_account(self.conn, label='other-limit', email='other@example.test')
        self.conn.commit()
        third = self.native.owned(self.conn, self.native.create_tab(self.conn, book, account, 'Third'), self.principal)
        self.assertEqual(self.add('Acme', tab=third)['filtered']['completed'], 0)

    def test_completed_links_stop_counting_after_30_days(self):
        self.complete('Acme', 'Acme')
        self.complete('Acme', days_ago=31)
        self.assertEqual(self.add('Acme')['filtered']['completed'], 0)

    def test_permanent_counts_links_of_any_age_even_after_their_rows_are_cleaned_up(self):
        from mailcheck.link_history import expire_links
        from mailcheck.sourcing_limits import completed_period, set_completed_period
        self.complete('Acme', days_ago=31)
        self.complete('Acme Inc.', days_ago=90)
        self.assertEqual(completed_period(self.conn), '30_days')
        set_completed_period(self.conn, 'permanent')
        self.conn.commit()
        self.complete('Acme')
        self.conn.commit()
        self.assertEqual(self.add('Acme')['filtered']['completed'], 1)
        self.assertEqual(expire_links(self.conn), 2)
        result = self.add('Acme', 'Beta')['filtered']
        self.assertEqual(result['completed'], 1)
        self.assertEqual([(c['company'], c['completed'], c['until']) for c in result['companies']], [('Acme', 3, None)])
        # Back to 30 days: only the one recent link counts.
        set_completed_period(self.conn, '30_days')
        self.conn.commit()
        self.assertEqual(self.add('Acme')['filtered']['completed'], 0)

    def test_links_never_completed_are_not_remembered_when_they_age_out(self):
        from mailcheck.link_history import expire_links
        self.add('Acme')
        self.conn.execute('UPDATE native_rows SET created_at=1,link_updated_at=NULL')
        self.conn.commit()
        self.assertEqual(expire_links(self.conn), 1)
        self.assertEqual(self.conn.execute('SELECT COUNT(*) FROM sourcing_retained_companies').fetchone()[0], 0)

    def test_csv_and_grid_entry_follow_the_rules_and_a_retry_repeats_the_answer(self):
        self.interview('Acme', 3)
        csv = sourcing_csv.import_rows(self.conn, self.tab(), 'csv', self.snapshot()['revision'],
                                       text='Company,Role,Job link\nAcme,Engineer,https://jobs.test/a\nBeta,Engineer,https://jobs.test/b')
        self.assertEqual(csv['filtered']['interviewing'], 1)
        base = self.snapshot()
        changes = [{'row_id': base['row_ids'][-1], 'column_id': base['columns'][i]['id'], 'expected_version': 0, 'value': value}
                   for i, value in enumerate(['Acme', 'Engineer', 'https://jobs.test/c'])]
        first = self.native.save(self.conn, self.tab(), 'paste', changes, compact_rows=True)
        again = self.native.save(self.conn, self.tab(), 'paste', changes, compact_rows=True)
        self.assertEqual(first['filtered']['interviewing'], 1)
        self.assertEqual(again['filtered'], first['filtered'])
        self.assertEqual(self.companies(), ['Beta'])

    def test_a_row_without_a_company_is_checked_once_the_company_is_entered(self):
        self.interview('Acme', 3)
        self.assertEqual(self.add('')['filtered']['interviewing'], 0)
        base = self.snapshot()
        row = next(i for i, r in enumerate(base['rows']) if r[2]['value'].startswith('https'))
        result = self.native.save(self.conn, self.tab(), 'name', [{'row_id': base['row_ids'][row], 'column_id': base['columns'][0]['id'],
                                  'expected_version': base['rows'][row][0]['version'], 'value': 'Acme'}])
        self.assertEqual(result['filtered']['interviewing'], 1)

    def test_names_join_like_the_pipeline_and_never_guess(self):
        known = Companies()
        known.add('plaud ai', 1)
        self.assertEqual(known.find('plaud'), [1])
        self.assertEqual(known.find('plaudit'), [])
        known.add('united airlines', 2)
        known.add('united health', 3)
        self.assertEqual(known.find('united'), [])
        self.assertEqual(known.find('united airlines'), [2])
        self.assertEqual(known.find(''), [])


if __name__ == '__main__':
    unittest.main()
