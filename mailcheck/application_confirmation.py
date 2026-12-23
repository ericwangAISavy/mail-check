"""Source-bound browser evidence for assigned Sourcing jobs."""

import base64
import binascii
import hashlib
import hmac
import os
import secrets
import struct
import time
import uuid
import zlib
from urllib.parse import urlsplit

from . import account_profiles, auto_bid_queue, db, native_sourcing, sourcing_postings
from .workspaces import current_workspace

SCHEMA = """
CREATE TABLE IF NOT EXISTS browser_applications (
 id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, generation TEXT NOT NULL,
 posting_key TEXT NOT NULL, UNIQUE(account_id,generation,posting_key)
);
CREATE TABLE IF NOT EXISTS browser_attempts (
 id TEXT PRIMARY KEY, application_id TEXT NOT NULL REFERENCES browser_applications(id),
 bidder_id INTEGER NOT NULL, tab_id INTEGER NOT NULL, row_id TEXT NOT NULL,
 link_version INTEGER NOT NULL, original_url TEXT NOT NULL,
 grant_hash TEXT NOT NULL, expires_at REAL NOT NULL, opened_at REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS browser_attempts_row ON browser_attempts(tab_id,row_id,link_version);
CREATE INDEX IF NOT EXISTS browser_attempts_application ON browser_attempts(application_id);
CREATE TABLE IF NOT EXISTS browser_evidence (
 id TEXT PRIMARY KEY, attempt_id TEXT NOT NULL REFERENCES browser_attempts(id),
 digest TEXT NOT NULL, image BLOB, received_at REAL NOT NULL, capture_page TEXT NOT NULL,
 decision TEXT NOT NULL DEFAULT 'pending' CHECK(decision IN ('pending','accepted','rejected')),
 reviewer TEXT, decided_at REAL, UNIQUE(attempt_id,digest)
);
CREATE TABLE IF NOT EXISTS browser_application_receipts (
 account_id INTEGER NOT NULL, generation TEXT NOT NULL, message_id TEXT NOT NULL,
 application_id TEXT NOT NULL REFERENCES browser_applications(id),
 PRIMARY KEY(account_id,generation,message_id)
);
CREATE INDEX IF NOT EXISTS browser_receipts_application ON browser_application_receipts(application_id);
CREATE TABLE IF NOT EXISTS browser_retained_approvals (
 evidence_id TEXT PRIMARY KEY REFERENCES browser_evidence(id) ON DELETE CASCADE,
 row_id TEXT NOT NULL REFERENCES sourcing_retained_completions(row_id) ON DELETE CASCADE,
 company TEXT, posting_reference TEXT
);
"""
IMAGE_TTL = 30 * 86400
IMAGE_LIMIT = 1024 * 1024


def enrolled(account_id):
    workspace = current_workspace()
    return bool(workspace and f"{workspace.workspace_id}:{account_id}" in {
        value.strip() for value in os.getenv("OFFERPATH_BROWSER_CONFIRMATION_PILOT", "").split(",")
    })


def source(conn, tab_id, row_id):
    return conn.execute("""SELECT r.created_at,l.version,l.value FROM native_rows r
        JOIN native_columns c ON c.tab_id=r.tab_id AND c.kind='link'
        JOIN native_cells l ON l.column_id=c.id AND l.row_id=r.id
        WHERE r.tab_id=? AND r.id=?""", (tab_id, row_id)).fetchone()


_ROW_CHECKED = """EXISTS(SELECT 1 FROM native_columns c JOIN native_cells v ON c.id=v.column_id
        WHERE c.tab_id={tab} AND v.row_id={row} AND c.kind='check' AND v.value='true')"""
_ATTEMPT_ROW_CHECKED = _ROW_CHECKED.format(tab="a.tab_id", row="a.row_id")


def row_checked(conn, tab_id, row_id):
    return bool(conn.execute("SELECT " + _ROW_CHECKED.format(tab="?", row="?"), (tab_id, row_id)).fetchone()[0])


def source_completed(conn, attempt):
    current = source(conn, attempt["tab_id"], attempt["row_id"])
    return bool(current and current["version"] == attempt["link_version"] and
                current["value"] == attempt["original_url"] and row_checked(conn, attempt["tab_id"], attempt["row_id"]))


def eligible_url(url):
    spec = sourcing_postings.specification(url)
    if not spec or spec[0] != "greenhouse":
        return None
    parsed = urlsplit(url)
    if parsed.path.rstrip("/") != f"/{spec[1]}/jobs/{spec[2]}":
        return None
    return sourcing_postings.posting_key(url), f"https://{parsed.hostname}/{spec[1]}/jobs/{spec[2]}"


def capture_matches_job(original_url, page):
    exact = eligible_url(original_url)
    return bool(exact and page.rstrip("/") in {
        exact[1] + suffix for suffix in ("", "/apply", "/application", "/confirmation", "/thank-you")
    })


def _digest(value):
    return hashlib.sha256(value).hexdigest()


def has_current_evidence(conn, application_id, now):
    return conn.execute("""SELECT 1 FROM browser_attempts a JOIN browser_evidence e ON e.attempt_id=a.id
        JOIN native_rows r ON r.id=a.row_id AND r.tab_id=a.tab_id
        WHERE a.application_id=? AND (e.decision='accepted' OR
        (e.decision='pending' AND e.received_at>? AND e.image IS NOT NULL))
        AND COALESCE(r.link_updated_at,r.created_at,?)>=? LIMIT 1""",
        (application_id, now - IMAGE_TTL, now, now - native_sourcing.LINK_RETENTION_SECONDS)).fetchone() is not None


def browser_url(value):
    if not value or len(value) > 2048 or any(ord(c) < 32 or c == "\\" for c in value):
        return None
    try:
        url = urlsplit(value)
        if url.scheme in ("http", "https") and url.hostname and not url.username and not url.password:
            return url
    except ValueError:
        pass
    return None


def candidates(conn, bidder_id):
    day = native_sourcing._chicago_today()
    return [dict(row) for row in conn.execute("""SELECT DISTINCT t.id AS tab_id,a.label
        FROM native_tabs t JOIN native_books b ON b.id=t.book_id
        JOIN accounts a ON a.id=t.account_id AND a.enabled=1
        JOIN bidder_assignments s ON s.account_id=t.account_id AND s.bidder_id=b.bidder_id
        WHERE b.bidder_id=? AND t.archived=0 AND s.start_date<=? AND (s.end_date IS NULL OR s.end_date>=?)
        ORDER BY a.label COLLATE NOCASE,t.id""", (bidder_id, day, day))]


def todo(conn, bidder_id, tab_id=None, before=None, position=None, limit=50):
    accounts = candidates(conn, bidder_id)
    if not accounts:
        return {"accounts": [], "jobs": [], "next": None}
    selected = tab_id if tab_id is not None else accounts[0]["tab_id"]
    if selected not in {account["tab_id"] for account in accounts}:
        raise PermissionError("This candidate assignment is unavailable.")
    tab = native_sourcing.owned(conn, selected, {"role": "bidder", "bidder_id": bidder_id})
    auto_bid_queue.credential_scope(conn, tab["account_id"], bidder_id)
    evidence = statuses(conn, selected)
    rows = conn.execute("""SELECT r.id AS row_id,r.created_at AS created,r.position,l.version,
            COALESCE(r.link_updated_at,r.created_at) AS sort_at,
            l.value AS url,COALESCE(company.value,'') AS company,COALESCE(role.value,'') AS title,
            o.row_id IS NOT NULL AS opened,q.status AS queue_status,q.category AS queue_category
        FROM native_rows r JOIN native_columns lc ON lc.tab_id=r.tab_id AND lc.kind='link'
        JOIN native_cells l ON l.row_id=r.id AND l.column_id=lc.id
        LEFT JOIN native_columns cc ON cc.tab_id=r.tab_id AND cc.kind='company'
        LEFT JOIN native_cells company ON company.row_id=r.id AND company.column_id=cc.id
        LEFT JOIN native_columns rc ON rc.tab_id=r.tab_id AND rc.kind='role'
        LEFT JOIN native_cells role ON role.row_id=r.id AND role.column_id=rc.id
        LEFT JOIN sourcing_opened_links o ON o.row_id=r.id AND o.job_created_at=r.created_at
            AND o.bidder_id=? AND o.account_id=?
        LEFT JOIN auto_bid_jobs q ON q.native_row=r.id
        WHERE r.tab_id=? AND r.created_at>? AND trim(l.value)!=''
        AND NOT EXISTS(SELECT 1 FROM native_columns c JOIN native_cells v ON v.column_id=c.id
            WHERE c.tab_id=r.tab_id AND c.kind='check' AND v.row_id=r.id AND v.value='true')
        AND (? IS NULL OR sort_at<? OR (sort_at=? AND r.position>?))
        ORDER BY sort_at DESC,r.position LIMIT ?""",
        (bidder_id, tab["account_id"], selected, time.time()-native_sourcing.LIFETIME_SECONDS,
         before, before, before, position, limit + 1)).fetchall()
    jobs = []
    for row in rows[:limit]:
        url = browser_url(row["url"])
        decision = evidence.get(row["row_id"], {}).get("decision")
        available = not row["queue_status"] or row["queue_category"] == "complex" or row["queue_status"] == "queued"
        jobs.append({"row_id": row["row_id"], "created": row["created"], "version": row["version"], "company": row["company"],
                     "title": row["title"], "host": url.hostname if url else "",
                     "display_link": ((url.hostname or "") + url.path.rstrip("/"))[:160] if url else "",
                     "opened": bool(row["opened"]),
                     "decision": decision, "can_open": bool(url and available and decision not in ("pending", "accepted"))})
    last = rows[limit - 1] if len(rows) > limit else None
    return {"accounts": accounts, "tab_id": selected, "jobs": jobs,
            "next": {"before": last["sort_at"], "position": last["position"]} if last else None}


def launch(conn, tab, row_id, created_at, bidder_id, operation=None, version=None):
    with db.atomic_write(conn):
        account_id, tab_id = tab["account_id"], tab["id"]
        if tab["bidder_id"] != bidder_id or tab["archived"]:
            raise PermissionError("This candidate assignment is unavailable.")
        account_profiles.require_confirmed(conn, bidder_id, account_id)
        generation = auto_bid_queue.credential_scope(conn, account_id, bidder_id)
        row = source(conn, tab_id, row_id)
        if (not row or row["created_at"] != created_at or version is not None and row["version"] != version
                or created_at <= time.time() - native_sourcing.LIFETIME_SECONDS):
            raise FileExistsError("The job link changed. Refresh the sheet.")
        if row_checked(conn, tab_id, row_id):
            raise FileExistsError("This job is already complete.")
        parsed = browser_url(row["value"])
        if not parsed:
            raise ValueError("This job link is unavailable.")
        queued = auto_bid_queue._manual_job(conn, tab, row_id)
        if queued and queued["category"] != "complex":
            if not operation:
                raise ValueError("A launch operation is required.")
            opened = auto_bid_queue.manual_open(conn, tab, row_id, operation_id=operation,
                                               job_created_at=created_at, operator=f"bidder:{bidder_id}")
            return {"url": opened["applyUrl"], "queue_attempt": opened["attemptId"]}
        if not native_sourcing.mark_link_opened(conn, tab, row_id, created_at):
            raise FileExistsError("The job link changed. Refresh the sheet.")
        if parsed.scheme != "https":
            return {"url": row["value"]}
        resolved = eligible_url(row["value"])
        key, url = resolved or (sourcing_postings.posting_key(row["value"]) or
                                "source:" + _digest(row["value"].encode()), row["value"])
        app_id = uuid.uuid4().hex
        conn.execute("INSERT OR IGNORE INTO browser_applications VALUES(?,?,?,?)", (app_id, account_id, generation, key))
        application = conn.execute("""SELECT id FROM browser_applications
            WHERE account_id=? AND generation=? AND posting_key=?""", (account_id, generation, key)).fetchone()[0]
        for receipt in (() if not resolved or not enrolled(account_id) else conn.execute("""SELECT r.message_id,m.subject,substr(m.body_text,1,16000) AS body,
            substr(m.original_html,1,64000) AS html FROM application_receipts r
            JOIN messages m ON m.account_id=r.account_id AND m.message_id=r.message_id
            WHERE r.account_id=? AND r.category='application_ack'
            AND EXISTS (SELECT 1 FROM json_each(r.job_refs) WHERE value=?)
            ORDER BY r.received_at DESC LIMIT 25""", (account_id, url.rsplit("/",1)[1])).fetchall()):
            match_email(conn, account_id, receipt["message_id"],
                        " ".join(receipt[field] or "" for field in ("subject", "body", "html")))
        now = time.time()
        if has_current_evidence(conn, application, now):
            raise FileExistsError("This application already has screenshot evidence.")
        attempt, grant = uuid.uuid4().hex, secrets.token_urlsafe(32)
        conn.execute("INSERT INTO browser_attempts VALUES(?,?,?,?,?,?,?,?,?,?)",
                     (attempt, application, bidder_id, tab_id, row_id, row["version"],
                      row["value"], _digest(grant.encode()), now + 7200, now))
        details = dict(conn.execute("""SELECT c.kind,v.value FROM native_columns c
            JOIN native_cells v ON v.column_id=c.id WHERE c.tab_id=? AND v.row_id=?
            AND c.kind IN ('company','role')""", (tab_id, row_id)))
        return {"attempt": attempt, "grant": grant, "url": url, "manual_match": not resolved,
                "candidate": tab["account_label"],
                "title": details.get("role", ""), "company": details.get("company", ""), "expires": now + 7200}


def scoped_attempt(conn, attempt_id, bidder_id, grant):
    row = conn.execute("""SELECT a.*,p.account_id,p.generation FROM browser_attempts a
        JOIN browser_applications p ON p.id=a.application_id WHERE a.id=? AND a.bidder_id=?""",
                       (attempt_id, bidder_id)).fetchone()
    if not row or not hmac.compare_digest(row["grant_hash"], _digest(grant.encode())):
        raise LookupError("Application attempt not found.")
    tab = native_sourcing.owned(conn, row["tab_id"], {"role": "bidder", "bidder_id": bidder_id})
    if (tab["account_id"] != row["account_id"] or
            auto_bid_queue.credential_scope(conn, row["account_id"], bidder_id) != row["generation"]):
        raise PermissionError("This candidate assignment is unavailable.")
    return row


def _clean_png(data):
    """Keep only validated, bounded raster data and strip auxiliary PNG chunks."""
    try:
        if data[:8] != b"\x89PNG\r\n\x1a\n":
            raise ValueError
        position, header, compressed, ended = 8, None, [], False
        while position + 12 <= len(data):
            length, kind = struct.unpack_from(">I4s", data, position)
            end = position + 12 + length
            if end > len(data):
                raise ValueError
            payload = data[position + 8:end - 4]
            if zlib.crc32(kind + payload) != struct.unpack_from(">I", data, end - 4)[0]:
                raise ValueError
            if kind == b"IHDR" and position == 8 and length == 13:
                header = payload
            elif kind == b"IDAT" and header:
                compressed.append(payload)
            elif kind == b"IEND" and not length and end == len(data):
                ended = True
                break
            elif kind[0] & 32 == 0 or kind in (b"acTL", b"fcTL", b"fdAT"):
                raise ValueError
            position = end
        if not header or not compressed or not ended:
            raise ValueError
        width, height, depth, color, compression, filtering, interlace = struct.unpack(">IIBBBBB", header)
        if (not width or not height or width * height > 3_000_000 or
                depth != 8 or color not in (2, 6) or compression or filtering or interlace):
            raise ValueError
        stride = width * (3 if color == 2 else 4) + 1
        decoded_size = height * stride
        decoder = zlib.decompressobj()
        pixels = decoder.decompress(b"".join(compressed), decoded_size + 1)
        if len(pixels) != decoded_size or not decoder.eof or decoder.unused_data or any(n > 4 for n in pixels[::stride]):
            raise ValueError
    except (ValueError, zlib.error, binascii.Error, struct.error, IndexError):
        raise ValueError("Use a valid PNG screenshot up to 1 MiB.") from None

    def chunk(kind, payload):
        return struct.pack(">I", len(payload)) + kind + payload + struct.pack(">I", zlib.crc32(kind + payload))

    return data[:8] + chunk(b"IHDR", header) + chunk(b"IDAT", b"".join(compressed)) + chunk(b"IEND", b"")


def image_media_type(data):
    return "image/webp" if data[:4] == b"RIFF" and data[8:12] == b"WEBP" else "image/png"


def _clean_webp(data):
    if int.from_bytes(data[4:8], "little") != len(data) - 8:
        return None
    position = 12
    canvas_size = None
    # Chromium adds an ICC profile to canvas WebP output. Keep the single
    # opaque frame and discard the profile and extended container.
    if data[12:16] == b"VP8X":
        if len(data) < 30 or data[16:24] != b"\x0a\x00\x00\x00\x20\x00\x00\x00":
            return None
        canvas_size = (int.from_bytes(data[24:27], "little") + 1,
                       int.from_bytes(data[27:30], "little") + 1)
        if data[30:34] != b"ICCP" or len(data) < 38:
            return None
        profile_size = int.from_bytes(data[34:38], "little")
        if not profile_size:
            return None
        position = 38 + profile_size + (profile_size % 2)
    if len(data) - position < 18 or data[position:position + 4] != b"VP8 ":
        return None
    payload = position + 8
    payload_size = int.from_bytes(data[position + 4:payload], "little")
    frame_tag = int.from_bytes(data[payload:payload + 3], "little")
    width, height = struct.unpack_from("<HH", data, payload + 6)
    width, height = width & 0x3fff, height & 0x3fff
    if (payload + payload_size + (payload_size % 2) != len(data) or
            data[payload + 3:payload + 6] != b"\x9d\x01\x2a" or (frame_tag & 0x11) != 0x10 or
            not 0 < frame_tag >> 5 <= payload_size - 10 or not 0 < width * height <= 3_000_000 or
            (canvas_size is not None and canvas_size != (width, height))):
        return None
    frame = data[position:]
    return b"RIFF" + struct.pack("<I", len(frame) + 4) + b"WEBP" + frame


def clean_image(encoded):
    try:
        data = base64.b64decode(encoded, validate=True)
    except (ValueError, binascii.Error):
        data = b""
    if not data or len(data) > IMAGE_LIMIT:
        raise ValueError("Use a valid PNG or WebP screenshot up to 1 MiB.")
    if image_media_type(data) == "image/png":
        return _clean_png(data)

    if cleaned := _clean_webp(data):
        return cleaned
    raise ValueError("Use a valid static WebP screenshot up to 1 MiB.")


def upload(conn, attempt_id, bidder_id, grant, operation, encoded, page):
    image = clean_image(encoded)
    digest = _digest(image)
    with db.atomic_write(conn):
        attempt = scoped_attempt(conn, attempt_id, bidder_id, grant)
        now = time.time()
        seen = browser_url(page)
        if not seen or seen.scheme != "https" or seen.query or seen.fragment:
            raise ValueError("The screenshot page does not match the application attempt.")
        original_posting = sourcing_postings.specification(attempt["original_url"])
        capture_posting = sourcing_postings.specification(page)
        if original_posting and capture_posting and original_posting != capture_posting:
            raise ValueError("The screenshot page belongs to a different job posting.")
        prior = conn.execute("""SELECT attempt_id,digest,capture_page,
            CASE WHEN decision='pending' AND (received_at<=? OR image IS NULL)
            THEN 'rejected' ELSE decision END AS decision FROM browser_evidence WHERE id=?""",
            (now - IMAGE_TTL, operation)).fetchone()
        if prior:
            if prior["attempt_id"] != attempt_id or prior["digest"] != digest or prior["capture_page"] != page:
                raise FileExistsError("This upload ID was already used.")
            return {"decision": prior["decision"]}
        current = source(conn, attempt["tab_id"], attempt["row_id"])
        if (attempt["expires_at"] <= now or not current or
                current["version"] != attempt["link_version"] or current["value"] != attempt["original_url"]):
            raise FileExistsError("The attempt expired or the job link changed.")
        if row_checked(conn, attempt["tab_id"], attempt["row_id"]):
            return {"decision": "ready", "completed": True}
        if has_current_evidence(conn, attempt["application_id"], now):
            raise FileExistsError("This application already has screenshot evidence.")
        if conn.execute("SELECT 1 FROM browser_evidence WHERE attempt_id=? AND digest=?", (attempt_id, digest)).fetchone():
            raise FileExistsError("This screenshot was already reviewed or expired. Capture a new screenshot.")
        conn.execute("UPDATE browser_evidence SET image=NULL WHERE image IS NOT NULL AND received_at<=?",
                     (now - IMAGE_TTL,))
        pending = conn.execute(f"""SELECT COUNT(*) FROM browser_evidence e JOIN browser_attempts a ON a.id=e.attempt_id
            JOIN native_rows r ON r.id=a.row_id AND r.tab_id=a.tab_id
            WHERE a.bidder_id=? AND e.decision='pending' AND e.image IS NOT NULL
            AND COALESCE(r.link_updated_at,r.created_at,?)>=? AND NOT {_ATTEMPT_ROW_CHECKED}""",
            (bidder_id, now, now - native_sourcing.LINK_RETENTION_SECONDS)).fetchone()[0]
        storage = conn.execute("SELECT COALESCE(SUM(length(image)),0) FROM browser_evidence").fetchone()[0]
        if pending >= 20 or storage + len(image) > 100 * IMAGE_LIMIT:
            raise FileExistsError("The screenshot review queue or storage is full.")
        conn.execute("""INSERT INTO browser_evidence(id,attempt_id,digest,image,received_at,capture_page)
                     VALUES(?,?,?,?,?,?)""", (operation, attempt_id, digest, image, now, page))
        return {"decision": "pending"}


_CURRENT_LINK_EVIDENCE = """FROM browser_attempts a
        JOIN browser_evidence e ON e.attempt_id=a.id
        JOIN native_columns c ON c.tab_id=a.tab_id AND c.kind='link'
        JOIN native_cells l ON l.row_id=a.row_id AND l.column_id=c.id
        AND a.link_version=l.version AND a.original_url=l.value"""


def statuses(conn, tab_id):
    rows = conn.execute(f"""SELECT a.row_id,e.id,
        CASE WHEN e.decision='pending' AND (e.received_at<=? OR e.image IS NULL)
        THEN 'rejected' WHEN e.decision='pending' AND {_ATTEMPT_ROW_CHECKED}
        THEN 'on_file' ELSE e.decision END AS decision {_CURRENT_LINK_EVIDENCE}
        WHERE a.tab_id=? ORDER BY e.received_at,e.id""",
        (time.time()-IMAGE_TTL, tab_id))
    return {r["row_id"]: {"id": r["id"], "decision": r["decision"]} for r in rows}


# The newest screenshot of each unfinished job; the counts and the review queue both read this.
_WAITING = f"""WITH latest AS (
        SELECT a.tab_id, a.row_id, a.application_id, a.original_url, t.book_id, t.account_id,
            e.id, e.decision, e.received_at, e.capture_page, e.image IS NOT NULL AS available,
            ROW_NUMBER() OVER (PARTITION BY a.tab_id,a.row_id ORDER BY e.received_at DESC,e.id DESC) AS rank
        {_CURRENT_LINK_EVIDENCE}
        JOIN native_tabs t ON t.id=a.tab_id
        JOIN native_books b ON b.id=t.book_id
        JOIN bidders p ON p.id=b.bidder_id
        WHERE (t.archived=0 OR p.removed_at IS NOT NULL) AND NOT {_ATTEMPT_ROW_CHECKED}
    ), waiting AS (
        SELECT * FROM latest WHERE rank=1 AND decision='pending' AND available AND received_at>?
    ) """


def review_queue(conn, *, details=True, limit=300):
    """Every screenshot waiting for a decision, across bidders and accounts, oldest first,
    with where each bidder stands today. Images are fetched one at a time, never here."""
    def cell(kind):
        return f"""(SELECT v.value FROM native_columns c JOIN native_cells v ON v.column_id=c.id
            WHERE c.tab_id=w.tab_id AND c.kind='{kind}' AND v.row_id=w.row_id LIMIT 1)"""
    cutoff = time.time() - IMAGE_TTL
    rows = conn.execute(_WAITING + f"""SELECT w.id,w.tab_id,w.row_id,w.received_at,w.original_url,w.capture_page,
            p.id AS bidder_id,COALESCE(ac.label,t.title) AS account,{cell('company')} AS company,{cell('role')} AS role,
            EXISTS(SELECT 1 FROM browser_application_receipts r WHERE r.application_id=w.application_id) AS email
        FROM waiting w JOIN native_tabs t ON t.id=w.tab_id JOIN native_books b ON b.id=w.book_id
        JOIN bidders p ON p.id=b.bidder_id LEFT JOIN accounts ac ON ac.id=w.account_id
        ORDER BY w.received_at,w.id""", (cutoff,)).fetchall()
    people = {}
    for index, row in enumerate(conn.execute("SELECT id,name,removed_at FROM bidders ORDER BY removed_at IS NOT NULL,name")):
        people[row["id"]] = {"id": row["id"], "name": row["name"], "color": index % 7, "removed": row["removed_at"] is not None,
                             "waiting": 0, "oldest": None, "approved_today": 0, "rejected_today": 0}
    for row in rows:
        person = people[row["bidder_id"]]
        person["waiting"] += 1
        person["oldest"] = person["oldest"] or row["received_at"]
    from datetime import datetime
    from . import payments
    midnight = datetime.combine(payments.today(), datetime.min.time(), payments.ZONE).timestamp()
    for row in conn.execute("""SELECT a.bidder_id,e.decision,COUNT(*) AS total FROM browser_evidence e
            JOIN browser_attempts a ON a.id=e.attempt_id WHERE e.decided_at>=? GROUP BY a.bidder_id,e.decision""", (midnight,)):
        if row["bidder_id"] in people and row["decision"] in ("accepted", "rejected"):
            people[row["bidder_id"]]["approved_today" if row["decision"] == "accepted" else "rejected_today"] = row["total"]
    items = []
    for row in rows[:limit]:
        item = {"id": row["id"], "tab_id": row["tab_id"], "bidder_id": row["bidder_id"], "received_at": row["received_at"]}
        if details:
            job, page = browser_url(row["original_url"]), browser_url(row["capture_page"])
            item.update(account=row["account"] or "", company=row["company"] or "", role=row["role"] or "",
                        row_id=row["row_id"], job_url=row["original_url"] if job else None, email=bool(row["email"]),
                        job_host=job.hostname if job else "", page_host=page.hostname if page else "")
        items.append(item)
    active = [person for person in people.values() if not person["removed"] or person["waiting"] or person["approved_today"] or person["rejected_today"]]
    if not details:
        for person in active:
            person["name"] = ""
    return {"total": len(rows), "items": items, "bidders": active}


def pending_review_counts(conn):
    rows = conn.execute(_WAITING + "SELECT tab_id,book_id,COUNT(*) AS pending FROM waiting GROUP BY tab_id,book_id",
                        (time.time()-IMAGE_TTL,))
    tabs, books = {}, {}
    for row in rows:
        tab, book, count = row["tab_id"], row["book_id"], row["pending"]
        tabs[tab] = count
        books[book] = books.get(book, 0) + count
    return {"total": sum(tabs.values()), "books": books, "tabs": tabs}


def shadow_totals(conn, tab_id):
    row = conn.execute("""WITH jobs AS (
        SELECT DISTINCT application_id FROM browser_attempts WHERE tab_id=?
    ), channels AS (
        SELECT j.application_id,
          EXISTS(SELECT 1 FROM browser_application_receipts r
                 JOIN application_receipts source ON source.account_id=r.account_id AND source.message_id=r.message_id
                 WHERE r.application_id=j.application_id AND source.category='application_ack') AS email,
          EXISTS(SELECT 1 FROM browser_attempts a JOIN browser_evidence e ON e.attempt_id=a.id
                 WHERE a.application_id=j.application_id AND e.decision='accepted') AS screenshot
        FROM jobs j
    )
    SELECT COALESCE(SUM(email),0) AS email, COALESCE(SUM(screenshot AND NOT email),0) AS screenshot_only,
           COALESCE(SUM(email OR screenshot),0) AS confirmed FROM channels""", (tab_id,)).fetchone()
    return dict(row)


def approved_checked_applications(conn, tab_id=None):
    """Approved proof on live and retained checked rows."""
    live = f"""SELECT app.id, app.account_id, a.original_url, e.decided_at, a.row_id, e.id AS evidence_id, a.bidder_id,
               NULL AS posting_reference,
               company.value AS company, receipt.message_id, receipt.received_at
        {_CURRENT_LINK_EVIDENCE}
        JOIN browser_applications app ON app.id=a.application_id
        JOIN accounts ac ON ac.id=app.account_id AND ac.created_at=app.generation
        JOIN native_tabs t ON t.id=a.tab_id AND t.account_id=app.account_id
        JOIN native_columns cc ON cc.tab_id=t.id AND cc.kind='check'
        JOIN native_cells checked ON checked.column_id=cc.id AND checked.row_id=a.row_id AND checked.value='true'
        LEFT JOIN native_columns company_col ON company_col.tab_id=t.id AND company_col.kind='company'
        LEFT JOIN native_cells company ON company.column_id=company_col.id AND company.row_id=a.row_id
        LEFT JOIN sourcing_check_activity proof ON proof.row_id=a.row_id AND proof.account_id=app.account_id
        LEFT JOIN application_receipts receipt ON receipt.account_id=app.account_id
             AND receipt.message_id=proof.message_id AND receipt.category='application_ack'
        WHERE e.decision='accepted' AND e.decided_at IS NOT NULL"""
    if tab_id is not None:
        return conn.execute(live + " AND a.tab_id=?", (tab_id,))
    return conn.execute(live + """ UNION ALL
        SELECT app.id, app.account_id, NULL, e.decided_at, saved.row_id, e.id, a.bidder_id,
               saved.posting_reference, saved.company, receipt.message_id, receipt.received_at
        FROM browser_retained_approvals saved
        JOIN sourcing_retained_completions kept ON kept.row_id=saved.row_id
        JOIN browser_evidence e ON e.id=saved.evidence_id
        JOIN browser_attempts a ON a.id=e.attempt_id
        JOIN browser_applications app ON app.id=a.application_id
        JOIN accounts ac ON ac.id=app.account_id AND ac.created_at=app.generation
        JOIN native_tabs t ON t.id=kept.tab_id AND t.account_id=app.account_id
        LEFT JOIN sourcing_check_activity proof ON proof.row_id=saved.row_id AND proof.account_id=app.account_id
        LEFT JOIN application_receipts receipt ON receipt.account_id=app.account_id
             AND receipt.message_id=proof.message_id AND receipt.category='application_ack'
        ORDER BY decided_at,evidence_id""")


def review_record(conn, tab_id, evidence_id):
    return conn.execute("""SELECT e.*,a.row_id,a.link_version,a.original_url,b.name AS bidder
        FROM browser_evidence e JOIN browser_attempts a ON a.id=e.attempt_id
        JOIN bidders b ON b.id=a.bidder_id WHERE a.tab_id=? AND e.id=?""", (tab_id, evidence_id)).fetchone()


def pending_row(conn, tab_id, row_id):
    return conn.execute(f"""SELECT 1 {_CURRENT_LINK_EVIDENCE}
        WHERE a.tab_id=? AND a.row_id=? AND NOT {_ATTEMPT_ROW_CHECKED}
        AND e.decision='pending' AND e.received_at>? AND e.image IS NOT NULL LIMIT 1""",
        (tab_id, row_id, time.time()-IMAGE_TTL)).fetchone() is not None


def accept(conn, tab_id, row_id, evidence_id, reviewer):
    row = review_record(conn, tab_id, evidence_id)
    current = source(conn, tab_id, row_id)
    if (not row or row["row_id"] != row_id or row["decision"] != "pending" or not current
            or current["version"] != row["link_version"] or current["value"] != row["original_url"]
            or row["received_at"] <= time.time() - IMAGE_TTL or row["image"] is None):
        raise FileExistsError("The screenshot or job changed. Refresh before reviewing.")
    conn.execute("UPDATE browser_evidence SET decision='accepted',reviewer=?,decided_at=? WHERE id=?",
                 (reviewer, time.time(), evidence_id))


def match_email(conn, account_id, message_id, text):
    if not enrolled(account_id):
        return
    import re
    keys = {posting[0] for url in re.findall(r'https://[^\s<>"\']+', text)
            if (posting := eligible_url(url.rstrip(".,);")))}
    if len(keys) != 1:
        return
    conn.execute("""INSERT INTO browser_application_receipts
        SELECT p.account_id,p.generation,?,p.id FROM browser_applications p
        JOIN accounts a ON a.id=p.account_id AND a.created_at=p.generation
        WHERE p.account_id=? AND p.posting_key=? ON CONFLICT DO NOTHING""", (message_id, account_id, keys.pop()))
