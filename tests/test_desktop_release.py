"""Admins download the same desktop installer that installed apps update to."""
from unittest import TestCase
from unittest.mock import patch

from tests import test_frontend_api as fixtures
from tests.web_client import sign_in_bidder
from mailcheck import desktop_release as dr

SHA = "A" * 86 + "=="
FEED = f"""version: 1.4.0
files:
  - url: OfferPath-Setup-1.4.0.exe
    sha512: {SHA}
    size: 115665026
path: OfferPath-Setup-1.4.0.exe
sha512: {SHA}
releaseDate: '2026-12-21T03:10:00.123Z'
"""


class FeedTests(TestCase):
    def setUp(self):
        dr.clear_cache()

    def test_reads_the_installer_from_the_update_feed(self):
        info = dr.parse_feed(FEED)
        self.assertEqual(info["version"], "1.4.0")
        self.assertEqual(info["file"], "OfferPath-Setup-1.4.0.exe")
        self.assertEqual(info["size"], 115665026)
        self.assertEqual(info["sha512"], SHA)
        self.assertEqual(info["released"], "2026-12-21T03:10:00.123Z")
        self.assertEqual(info["url"], "https://github.com/ericwangAISavy/mail-check/releases/download/desktop-v1.4.0/OfferPath-Setup-1.4.0.exe")

    def test_crlf_feeds_parse_too(self):
        self.assertEqual(dr.parse_feed(FEED.replace("\n", "\r\n"))["size"], 115665026)

    def test_rejects_anything_that_is_not_an_offerpath_installer(self):
        for bad in (FEED.replace("path: OfferPath-Setup-1.4.0.exe", "path: ../../evil.exe"),
                    FEED.replace("path: OfferPath-Setup-1.4.0.exe", "path: https://evil.test/x.exe"),
                    FEED.replace("version: 1.4.0", "version: 1.4.0<script>"),
                    FEED.replace("path: OfferPath-Setup-1.4.0.exe", "path: OfferPath-Setup-1.3.0.exe"),
                    "<html>not found</html>", ""):
            with self.assertRaises(dr.FeedError):
                dr.parse_feed(bad)

    def test_answers_are_cached_and_a_failed_refresh_keeps_the_last_good_one(self):
        calls, clock = [], [0.0]

        def fetch():
            calls.append(1)
            if len(calls) > 1:
                raise OSError("offline")
            return FEED

        self.assertEqual(dr.latest(fetch, lambda: clock[0])["version"], "1.4.0")
        clock[0] += 60
        dr.latest(fetch, lambda: clock[0])
        self.assertEqual(len(calls), 1)  # cached
        clock[0] += dr.CACHE_SECONDS + 1
        self.assertEqual(dr.latest(fetch, lambda: clock[0])["version"], "1.4.0")  # refresh failed, last good kept
        self.assertEqual(len(calls), 2)

    def test_no_answer_at_all_is_a_clear_error(self):
        def fetch():
            raise OSError("offline")
        with self.assertRaises(dr.FeedError):
            dr.latest(fetch)


class RouteTests(TestCase):
    def setUp(self):
        fixtures.FrontendApiTests.setUp(self)
        dr.clear_cache()

    def tearDown(self):
        dr.clear_cache()

    def test_admins_get_the_latest_installer(self):
        with patch.object(dr, "_fetch", return_value=FEED):
            reply = self.client.get("/api/desktop/latest")
        self.assertEqual(reply.status_code, 200, reply.text)
        self.assertEqual(reply.json()["version"], "1.4.0")
        self.assertTrue(reply.json()["url"].startswith("https://github.com/ericwangAISavy/mail-check/releases/download/desktop-v1.4.0/"))

    def test_an_unreachable_feed_says_so(self):
        with patch.object(dr, "_fetch", side_effect=OSError("offline")):
            reply = self.client.get("/api/desktop/latest")
        self.assertEqual(reply.status_code, 502)
        self.assertIn("release server", reply.json()["error"])

    def test_bidders_cannot_use_it(self):
        sign_in_bidder(self.client)
        with patch.object(dr, "_fetch", return_value=FEED):
            self.assertGreaterEqual(self.client.get("/api/desktop/latest").status_code, 401)
