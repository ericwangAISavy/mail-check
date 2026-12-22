"""Files attached to a reply are staged, sent exactly once and never lost on a retry."""
import base64
import tempfile
from pathlib import Path
from unittest.mock import MagicMock, patch
import httpx
from unittest import TestCase
from mailcheck import db, outgoing, replies, reply_attachments
from mailcheck.models import NormalizedMessage
from tests import test_replies

OPERATION = 'b7313a76-5bb1-4d34-8c14-05f544047401'


class ReplyAttachmentTests(TestCase):
    def setUp(self):
        test_replies.ReplyTests.setUp(self)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        patcher = patch.object(reply_attachments, 'root', return_value=Path(folder.name))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.drafts = []

        def handle(request):
            self.calls.append(request)
            url = str(request.url)
            if request.method == 'GET':
                return httpx.Response(200, json={'id': 'id/with+chars', 'internetMessageId': '<original@test>', 'subject': 'Interview',
                    'from': {'emailAddress': {'address': 'hr@example.test'}},
                    'replyTo': [{'emailAddress': {'address': 'reply@example.test'}}],
                    'toRecipients': [{'emailAddress': {'address': 'me@example.test'}}]})
            if request.method == 'DELETE':
                self.drafts.append('deleted')
                return httpx.Response(204)
            if url.endswith('/createReply'):
                return httpx.Response(201, json={'id': 'draft-1'})
            if url.endswith('/createUploadSession'):
                return httpx.Response(200, json={'uploadUrl': 'https://upload.example.test/session'})
            if '/attachments' in url:
                return httpx.Response(201, json={'id': 'a1'})
            return httpx.Response(202)

        self.transport.handler = handle
        self.url = f'/api/messages/{self.pk}/reply'

    def stage(self, name='cv.pdf', data=b'%PDF-1.4 resume', kind='application/pdf'):
        return self.client.post(f'{self.url}/attachments', params={'name': name}, content=data, headers={'content-type': kind})

    def payload(self, *ids):
        return {'operation': OPERATION, 'body': 'Resume attached.', 'mode': 'reply', 'mark_done': False, 'attachments': list(ids)}

    def test_staged_file_is_sent_as_a_draft_attachment_and_then_removed(self):
        staged = self.stage()
        self.assertEqual(staged.status_code, 200, staged.text)
        info = staged.json()
        self.assertEqual((info['name'], info['size'], info['content_type']), ('cv.pdf', 15, 'application/pdf'))
        sent = self.client.post(self.url, json=self.payload(info['id']))
        self.assertEqual(sent.status_code, 200, sent.text)
        posts = [r for r in self.calls if r.method == 'POST']
        self.assertEqual([str(r.url).rsplit('/', 1)[-1] for r in posts], ['createReply', 'attachments', 'send'])
        self.assertIn(base64.b64encode(b'%PDF-1.4 resume'), posts[1].content)
        self.assertIn('draft-1', str(posts[2].url))
        self.assertEqual(list(reply_attachments.root().glob('*')), [])
        self.assertIn('cv.pdf', self.client.get(f'/api/messages/{self.pk}').json()['replies'][0]['recipients'])
        # Replaying the same request is a receipt, never a second send.
        self.assertEqual(self.client.post(self.url, json=self.payload(info['id'])).status_code, 200)
        self.assertEqual(len([r for r in self.calls if r.method == 'POST']), 3)

    def test_large_file_uses_an_upload_session_without_the_graph_token(self):
        info = self.stage('deck.pptx', b'x' * 3_100_000, 'application/vnd.ms-powerpoint').json()
        puts = []
        with patch.object(replies.httpx, 'put', side_effect=lambda url, **kw: puts.append((url, kw)) or httpx.Response(201)):
            sent = self.client.post(self.url, json=self.payload(info['id']))
        self.assertEqual(sent.status_code, 200, sent.text)
        self.assertEqual(len(puts), 1)
        self.assertEqual(puts[0][0], 'https://upload.example.test/session')
        self.assertNotIn('Authorization', puts[0][1]['headers'])
        self.assertEqual(puts[0][1]['headers']['Content-Range'], 'bytes 0-3099999/3100000')

    def test_failure_before_sending_cleans_up_the_draft_and_allows_a_retry(self):
        info = self.stage().json()
        failing = self.transport.handler

        def reject(request):
            if '/attachments' in str(request.url) and request.method == 'POST':
                self.calls.append(request)
                return httpx.Response(400)
            return failing(request)

        self.transport.handler = reject
        first = self.client.post(self.url, json=self.payload(info['id']))
        self.assertEqual(first.status_code, 502, first.text)
        self.assertEqual(self.drafts, ['deleted'])
        self.assertEqual(self.client.get(f'/api/messages/{self.pk}').json()['replies'][0]['status'], 'failed')
        self.transport.handler = failing
        retry = self.client.post(self.url, json=self.payload(info['id']))
        self.assertEqual(retry.status_code, 200, retry.text)

    def test_unconfirmed_send_keeps_files_for_the_safe_retry(self):
        info = self.stage().json()
        base = self.transport.handler
        self.transport.handler = lambda r: httpx.Response(500) if str(r.url).endswith('/send') else base(r)
        self.assertEqual(self.client.post(self.url, json=self.payload(info['id'])).status_code, 409)
        self.assertEqual(len(list(reply_attachments.root().glob('*.bin'))), 1)

    def test_dangerous_empty_and_oversized_files_are_refused(self):
        self.assertEqual(self.stage('setup.exe', b'MZ').status_code, 400)
        self.assertEqual(self.stage('empty.txt', b'').status_code, 400)
        with patch.object(reply_attachments, 'MAX_TOTAL_BYTES', 10):
            self.assertEqual(self.stage('big.txt', b'x' * 11).status_code, 413)
        self.assertEqual(list(reply_attachments.root().glob('*')), [])

    def test_file_names_cannot_escape_or_inject_headers(self):
        info = self.stage('..\\..\\evil\r\nBcc: x@y.test.txt').json()
        self.assertNotIn('/', info['name'])
        self.assertNotIn('\\', info['name'])
        self.assertNotIn('\n', info['name'])
        self.assertTrue(all(p.parent == reply_attachments.root() for p in reply_attachments.root().glob('*')))

    def test_a_file_cannot_be_used_on_another_message_or_removed_by_it(self):
        info = self.stage().json()
        other = db.upsert_message(self.conn, NormalizedMessage(account_id=self.account_id, account_label='personal',
            message_id='<other@test>', uid='other', folder='Inbox', from_addr='hr@example.test', from_name='HR',
            subject='Other', body='Hi', date_utc=None))
        self.conn.commit()
        refused = self.client.post(f'/api/messages/{other}/reply', json=self.payload(info['id']))
        self.assertEqual(refused.status_code, 409)
        self.client.delete(f'/api/messages/{other}/reply/attachments/{info["id"]}')
        self.assertEqual(len(list(reply_attachments.root().glob('*.bin'))), 1)
        self.client.delete(f'/api/messages/{self.pk}/reply/attachments/{info["id"]}')
        self.assertEqual(list(reply_attachments.root().glob('*')), [])

    def test_smtp_reply_carries_the_files_as_mime_attachments(self):
        self.conn.execute("UPDATE accounts SET provider='imap'")
        self.conn.execute("INSERT INTO mail_outgoing VALUES(?, 'smtp.test',587,'starttls','me@example.test')", (self.account_id,))
        self.conn.execute("UPDATE messages SET uid='123' WHERE id=?", (self.pk,))
        self.conn.commit()
        info = self.stage().json()
        box, item, smtp = MagicMock(), MagicMock(), MagicMock()
        item.headers = {'message-id': ['<original@test>'], 'reply-to': ['reply@example.test']}
        box.fetch.return_value = [item]
        smtp.send_message.return_value = {}
        with patch.object(outgoing.secrets, 'get_account_password', return_value='password'), \
                patch.object(outgoing.IMAPSource, '_open', return_value=box), patch.object(outgoing, 'open_smtp', return_value=smtp):
            response = self.client.post(self.url, json=self.payload(info['id']))
        self.assertEqual(response.status_code, 200, response.text)
        parts = list(smtp.send_message.call_args.args[0].iter_attachments())
        self.assertEqual([(p.get_filename(), p.get_content_type(), p.get_content()) for p in parts],
                         [('cv.pdf', 'application/pdf', b'%PDF-1.4 resume')])

    def test_a_reply_may_be_only_files_but_never_empty(self):
        info = self.stage().json()
        empty = {**self.payload(), 'body': '  '}
        self.assertEqual(self.client.post(self.url, json=empty).status_code, 422)
        only_file = {**self.payload(info['id']), 'body': ''}
        self.assertEqual(self.client.post(self.url, json=only_file).status_code, 200)

    def test_read_only_bidders_cannot_stage_or_remove_files(self):
        from tests.web_client import sign_in_bidder
        info = self.stage().json()
        self.conn.execute("INSERT INTO bidders(name,created_at) VALUES('Bidder','2026-01-01')")
        self.conn.commit()
        sign_in_bidder(self.client, 1)
        self.assertEqual(self.stage('x.pdf').status_code, 403)
        self.assertEqual(self.client.delete(f'{self.url}/attachments/{info["id"]}').status_code, 403)
        self.assertEqual(len(list(reply_attachments.root().glob('*.bin'))), 1)
