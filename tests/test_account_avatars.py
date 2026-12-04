import base64
from contextlib import closing

from fastapi.testclient import TestClient

from mailcheck.avatars import PIXEL_BYTES
from mailcheck.bidder_access import BidderAccess
from tests.test_workspace_gateway import system


def sign_in(browser, name, password):
    response = browser.post("/api/auth/login", json={"username": name, "password": password})
    assert response.status_code == 200, response.text
    browser.headers["x-offerpath-workspace"] = response.json()["workspace_id"]


def test_profile_photos_are_private_to_account_and_workspace(system):
    app, store, _ = system
    access = BidderAccess(store)
    access.configure(store.owner_token, "legacy", 1, "Alex", password="bidder-password-123")
    access.configure(store.owner_token, "legacy", 2, "Blair", password="bidder-password-456")
    pixels = base64.b64encode(bytes(PIXEL_BYTES)).decode()
    path = "/api/auth/avatars"
    image = path + "/bidder/1?workspace=legacy"

    with TestClient(app) as owner, closing(TestClient(app)) as bidder, closing(TestClient(app)) as colleague:
        assert owner.get(path).status_code == 401
        sign_in(owner, "owner", "owner-password-123")
        sign_in(bidder, "Alex", "bidder-password-123")
        sign_in(colleague, "Blair", "bidder-password-456")
        assert bidder.post(path, json={"pixels": "bad"}).status_code == 422
        assert bidder.post(path, json={"pixels": pixels + "x" * 1024}).status_code == 413
        uploaded = bidder.post(path, json={"pixels": pixels})
        assert uploaded.status_code == 200, uploaded.text
        assert bidder.get(path).json() == {"admin": {}, "bidder": {"1": uploaded.json()["revision"]}}
        assert owner.get(path).json()["bidder"] == bidder.get(path).json()["bidder"]
        assert colleague.get(path).json()["bidder"] == {}
        assert colleague.get(image).status_code == 404
        assert owner.get(image.replace("legacy", "other")).status_code == 409
        photo = owner.get(image)
        assert photo.content.startswith(b"\x89PNG\r\n\x1a\n")
        assert photo.headers["content-type"] == "image/png"
        assert "no-store" in photo.headers["cache-control"]
        replacement = base64.b64encode(bytes([255]) * PIXEL_BYTES).decode()
        replaced = bidder.post(path, json={"pixels": replacement})
        assert replaced.status_code == 200
        assert replaced.json()["revision"] != uploaded.json()["revision"]
        assert owner.get(image).content != photo.content

        assert owner.post(path, json={"pixels": pixels}).status_code == 200
        assert owner.get(path + "/admin/1?workspace=legacy").status_code == 200
        assert bidder.get(path + "/admin/1?workspace=legacy").status_code == 403
        assert bidder.post(path, json={"pixels": None}).status_code == 200
        assert owner.get(image).status_code == 404
