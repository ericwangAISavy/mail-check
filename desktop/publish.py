"""Publish the built desktop installer as a GitHub release that auto-update can see.

Usage (after `npm run dist`, with the version's commit pushed):
    python publish.py --note "What changed" [--note "..."]

Creates release desktop-v<version> at the pushed HEAD, marks it "Latest", and
uploads the installer, its blockmap and latest.yml. Installed apps read
latest.yml from the Latest release, so all three files are required.
Uses the GitHub sign-in already stored for git (git credential helper).
The release stays a draft until every file is uploaded and verified. If an upload
fails, run the same command again: it continues that draft and skips finished files.
"""
import argparse
import hashlib
import json
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent
REPO = "lunahaze-ai/mail-check"
API = f"https://api.github.com/repos/{REPO}"
STALL_SECONDS = 120  # no progress for this long means the connection is gone


class Progress:
    """A file sent in small blocks, so the timeout covers a stalled connection, not a slow upload."""

    def __init__(self, path):
        self.file, self.size, self.sent, self.shown = path.open("rb"), path.stat().st_size, 0, time.monotonic()
        self.name = path.name

    def read(self, _size=-1):
        block = self.file.read(65536)
        self.sent += len(block)
        if time.monotonic() - self.shown > 15:
            self.shown = time.monotonic()
            print(f"  {self.name}: {100 * self.sent // self.size}%", flush=True)
        return block


def digest(path):
    with path.open("rb") as file:
        return "sha256:" + hashlib.file_digest(file, "sha256").hexdigest()


def git(*args):
    return subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, check=True).stdout.strip()


def token():
    out = subprocess.run(["git", "credential", "fill"], input="protocol=https\nhost=github.com\n\n",
                         capture_output=True, text=True, check=True).stdout
    return dict(line.split("=", 1) for line in out.splitlines() if "=" in line)["password"]


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--note", action="append", required=True, help="User-facing change (repeatable)")
    args = parser.parse_args()

    version = json.loads((ROOT / "package.json").read_text(encoding="utf-8"))["version"]
    tag = f"desktop-v{version}"
    files = [ROOT / "dist" / name for name in
             (f"OfferPath-Setup-{version}.exe", f"OfferPath-Setup-{version}.exe.blockmap", "latest.yml")]
    missing = [f.name for f in files if not f.is_file()]
    if missing:
        sys.exit(f"Missing build output {missing}; run `npm run dist` first.")
    if f"version: {version}" not in (ROOT / "dist" / "latest.yml").read_text(encoding="utf-8"):
        sys.exit("dist/latest.yml is from another version; run `npm run dist` again.")
    if git("status", "--porcelain", "--", "."):
        sys.exit("desktop/ has uncommitted changes; commit and push them first.")
    head = git("rev-parse", "HEAD")
    git("fetch", "-q", "origin")
    if not git("branch", "-r", "--contains", head):
        sys.exit("HEAD is not pushed; push it first so the release tag points at published code.")

    headers = {"Authorization": f"Bearer {token()}", "Accept": "application/vnd.github+json",
               "User-Agent": "offerpath-desktop-release", "X-GitHub-Api-Version": "2022-11-28"}

    def call(method, url, body=None):
        extra = {"Content-Type": "application/json"}
        data = json.dumps(body).encode() if isinstance(body, dict) else body
        if isinstance(body, Progress):
            extra = {"Content-Type": "application/octet-stream", "Content-Length": str(body.size)}
        request = urllib.request.Request(url, data=data, method=method, headers={**headers, **extra})
        try:
            with urllib.request.urlopen(request, timeout=STALL_SECONDS) as response:
                return json.loads(response.read() or b"{}")
        except urllib.error.HTTPError as error:
            if method == "GET" and error.code == 404:
                return None
            sys.exit(f"{method} {url} -> {error.code}: {error.read().decode()[:400]}")
        except (urllib.error.URLError, OSError) as error:
            sys.exit(f"{method} {url} failed: {error}. Nothing was published; run the same command to continue.")

    if call("GET", f"{API}/releases/tags/{tag}"):
        sys.exit(f"Release {tag} already exists; raise the version in package.json first.")
    notes = "\n".join(f"- {note}" for note in args.note) + f"""

**Install:** download `OfferPath-Setup-{version}.exe` and run it. Installed copies update automatically. \
The installer is not code-signed yet, so Windows SmartScreen may warn: choose **More info → Run anyway**."""
    body = {"tag_name": tag, "target_commitish": head, "name": f"OfferPath Desktop {version}",
            "body": notes, "draft": True, "prerelease": False}
    # A draft left by a failed run has no tag yet, so it only shows in the list.
    drafts = [r for r in call("GET", f"{API}/releases?per_page=30") or [] if r["draft"] and r["tag_name"] == tag]
    release = call("PATCH", f"{API}/releases/{drafts[0]['id']}", body) if drafts else call("POST", f"{API}/releases", body)
    upload = release["upload_url"].split("{")[0]
    uploaded = {asset["name"]: asset for asset in release.get("assets", [])}
    for file in files:
        wanted, asset = digest(file), uploaded.get(file.name)
        if asset and asset["state"] == "uploaded" and asset.get("digest") == wanted:
            print("already uploaded", file.name)
            continue
        if asset:  # a partial or older file in our own draft
            call("DELETE", f"{API}/releases/assets/{asset['id']}")
        asset = call("POST", f"{upload}?name={urllib.parse.quote(file.name)}", Progress(file))
        if asset["state"] != "uploaded" or asset.get("digest", wanted) != wanted:
            sys.exit(f"{file.name} did not arrive intact; nothing was published. Run the same command again.")
        print("uploaded", asset["name"], asset["size"])
    # Publish only once every file is attached, so no app sees a half-uploaded update.
    release = call("PATCH", f"{API}/releases/{release['id']}", {"draft": False, "make_latest": "true"})
    print(release["html_url"])


if __name__ == "__main__":
    main()
