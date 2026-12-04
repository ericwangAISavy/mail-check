"""A passing connection test must not leave a stale "Sync failing" warning, nor hide a real one."""
from unittest.mock import patch

import pytest

from mailcheck import config, db, pipeline
from mailcheck.realtime import storage, sync_status
from mailcheck.sources.base import SourceError
from mailcheck.web import app as web
from tests.web_client import TestClient


class Source:
    def test(self):
        pass


@pytest.fixture
def client(tmp_path):
    path = tmp_path / "mail.db"
    conn = db.connect(path)
    aid = db.add_account(conn, label="tim", email="tim@example.test")
    storage.set_status(conn, aid, error="", last_sync=1_790_000_000.0)
    storage.set_status(conn, aid, error=sync_status.FAILURE_PREFIX + "The mail server returned an error.")
    conn.commit()
    conn.close()
    patches = [patch.object(config, "db_path", return_value=path), patch.object(config, "config_dir", return_value=tmp_path),
               patch.object(config, "config_path", return_value=tmp_path / "config.toml"),
               patch.object(web, "build_source", return_value=Source())]
    for item in patches:
        item.start()
    api = TestClient(web.create_app())
    yield api, path, aid
    api.close()
    for item in reversed(patches):
        item.stop()


def failure(path, aid):
    conn = db.connect(path)
    try:
        return sync_status.pending_failure(conn, aid)
    finally:
        conn.close()


def test_test_reports_why_collection_still_fails_and_keeps_the_warning(client):
    api, path, aid = client
    with patch.object(pipeline, "fetch_account", side_effect=SourceError("Microsoft Graph error 404: folder missing")):
        result = api.post("/api/accounts/tim/test")
    assert result.status_code == 400 and "reading new mail still fails" in result.text and "404" in result.text
    assert failure(path, aid) == 1_790_000_000.0


def test_test_clears_the_warning_once_mail_can_be_read(client):
    api, path, aid = client
    with patch.object(pipeline, "fetch_account", return_value=[]) as fetch:
        result = api.post("/api/accounts/tim/test")
    assert result.status_code == 200 and "warning was cleared" in result.json()["message"]
    assert fetch.call_args.args[1].timestamp() == 1_790_000_000.0 - 180  # the window the sync retries
    assert failure(path, aid) is False


def test_recorded_failures_name_the_http_status():
    assert sync_status.describe(SourceError("Microsoft Graph is unavailable (HTTP 503).")).endswith("(HTTP 503).")
    assert sync_status.describe(SourceError("odd")) == "The mail server returned an error."
