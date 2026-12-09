"""Admin-entered applicant profile info and resume, scoped per account."""
import base64
from unittest import TestCase

from tests import test_frontend_api as fixtures
from tests.web_client import sign_in_bidder

PDF_BYTES = b"%PDF-1.4 fake resume content"


class AccountProfileTests(TestCase):
    def setUp(self):
        fixtures.FrontendApiTests.setUp(self)
        self.profile_url = f"/api/accounts/{self.account_id}/profile"
        self.resume_url = f"/api/accounts/{self.account_id}/resume"

    def test_admin_can_save_profile_text_and_re_fetch_it(self):
        text = "Jamie Rivera\njamie@example.test\n555-0100\nUS Citizen"
        saved = self.client.post(self.profile_url, json={"text": text})
        self.assertEqual(saved.status_code, 200, saved.text)
        fetched = self.client.get(self.profile_url).json()
        self.assertEqual(fetched["text"], text)
        self.assertIsNone(fetched["resume"])

    def test_blank_profile_text_is_stored_as_none(self):
        self.client.post(self.profile_url, json={"text": "Jamie Rivera"})
        self.client.post(self.profile_url, json={"text": "   "})
        self.assertIsNone(self.client.get(self.profile_url).json()["text"])

    def test_admin_can_upload_download_and_remove_a_resume(self):
        data = base64.b64encode(PDF_BYTES).decode()
        uploaded = self.client.post(self.resume_url, json={"filename": "resume.pdf", "content_type": "application/pdf", "data": data})
        self.assertEqual(uploaded.status_code, 200, uploaded.text)
        revision = uploaded.json()["revision"]

        meta = self.client.get(self.profile_url).json()["resume"]
        self.assertEqual(meta["filename"], "resume.pdf")
        self.assertEqual(meta["size"], len(PDF_BYTES))
        self.assertEqual(meta["revision"], revision)

        downloaded = self.client.get(self.resume_url)
        self.assertEqual(downloaded.status_code, 200)
        self.assertEqual(downloaded.content, PDF_BYTES)
        self.assertEqual(downloaded.headers["content-type"], "application/pdf")
        self.assertIn("resume.pdf", downloaded.headers["content-disposition"])
        self.assertIn("no-store", downloaded.headers["cache-control"])

        removed = self.client.post(self.resume_url + "/remove")
        self.assertEqual(removed.status_code, 200, removed.text)
        self.assertIsNone(self.client.get(self.profile_url).json()["resume"])
        self.assertEqual(self.client.get(self.resume_url).status_code, 404)

    def test_oversized_resume_is_rejected(self):
        # +3 bytes adds one more base64 group, so the encoded field strictly
        # exceeds Field(max_length=...) without tripping the larger body-size guard.
        oversized = base64.b64encode(b"x" * (8 * 1024 * 1024 + 3)).decode()
        response = self.client.post(self.resume_url, json={"filename": "big.pdf", "content_type": "application/pdf", "data": oversized})
        self.assertEqual(response.status_code, 422)

    def test_resume_far_past_the_cap_is_rejected_by_the_body_size_guard(self):
        oversized = base64.b64encode(b"x" * (16 * 1024 * 1024)).decode()
        response = self.client.post(self.resume_url, json={"filename": "big.pdf", "content_type": "application/pdf", "data": oversized})
        self.assertEqual(response.status_code, 413)

    def test_disallowed_resume_type_is_rejected(self):
        data = base64.b64encode(b"not a real image").decode()
        response = self.client.post(self.resume_url, json={"filename": "photo.png", "content_type": "image/png", "data": data})
        self.assertEqual(response.status_code, 400)

    def test_unknown_account_is_not_found(self):
        self.assertEqual(self.client.get("/api/accounts/999999/profile").status_code, 404)
        self.assertEqual(self.client.post("/api/accounts/999999/profile", json={}).status_code, 404)

    def test_assigned_bidder_can_read_profile_and_resume_but_not_write(self):
        self.conn.execute("INSERT INTO bidders(id,name,created_at,login_enabled) VALUES(1,'Bidder 1','2020-01-01',1)")
        self.conn.execute(
            "INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date) VALUES(1,?,'personal','2020-01-01')",
            (self.account_id,),
        )
        self.conn.commit()
        self.client.post(self.profile_url, json={"text": "Jamie Rivera"})
        data = base64.b64encode(PDF_BYTES).decode()
        self.client.post(self.resume_url, json={"filename": "resume.pdf", "content_type": "application/pdf", "data": data})

        sign_in_bidder(self.client, bidder_id=1)
        read = self.client.get(self.profile_url)
        self.assertEqual(read.status_code, 200, read.text)
        self.assertEqual(read.json()["text"], "Jamie Rivera")
        download = self.client.get(self.resume_url)
        self.assertEqual(download.status_code, 200)
        self.assertEqual(download.content, PDF_BYTES)

        self.assertEqual(self.client.post(self.profile_url, json={"text": "Someone else"}).status_code, 403)

    def test_unassigned_bidder_gets_not_found_not_forbidden(self):
        sign_in_bidder(self.client, bidder_id=2)
        self.assertEqual(self.client.get(self.profile_url).status_code, 404)
        self.assertEqual(self.client.get(self.resume_url).status_code, 404)

    def test_bidder_outside_assignment_window_gets_not_found(self):
        self.conn.execute("INSERT INTO bidders(id,name,created_at,login_enabled) VALUES(3,'Bidder 3','2020-01-01',1)")
        self.conn.execute(
            "INSERT INTO bidder_assignments(bidder_id,account_id,account_label,start_date,end_date) VALUES(3,?,'personal','2020-01-01','2020-01-02')",
            (self.account_id,),
        )
        self.conn.commit()
        sign_in_bidder(self.client, bidder_id=3)
        self.assertEqual(self.client.get(self.profile_url).status_code, 404)
