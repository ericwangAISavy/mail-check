"""Per-account applicant profile info and resume, stored with the account."""
import base64
import binascii
from datetime import datetime, timezone
from hashlib import sha256

from pydantic import BaseModel, Field

SCHEMA = """
CREATE TABLE IF NOT EXISTS account_profiles (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    text TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_resumes (
    account_id INTEGER PRIMARY KEY REFERENCES accounts(id) ON DELETE CASCADE,
    filename TEXT NOT NULL, content_type TEXT NOT NULL,
    size INTEGER NOT NULL, revision TEXT NOT NULL,
    data BLOB NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS account_profile_reads (
    account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    bidder_id INTEGER NOT NULL REFERENCES bidders(id) ON DELETE CASCADE,
    text TEXT, resume_revision TEXT, read_at TEXT,
    downloaded_revision TEXT,
    PRIMARY KEY(account_id,bidder_id)
);
"""
# account_profile_reads: what each bidder last confirmed. read_at NULL means never confirmed;
# text is the version they confirmed, so the next update can show exactly what changed.

MAX_PROFILE_TEXT_LENGTH = 8000
MAX_RESUME_BYTES = 8 * 1024 * 1024
ENCODED_RESUME_SIZE = (MAX_RESUME_BYTES + 2) // 3 * 4
ACCEPTED_RESUME_TYPES = {
    "application/pdf",
    "application/msword",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
}


class ProfileText(BaseModel):
    text: str | None = Field(default=None, max_length=MAX_PROFILE_TEXT_LENGTH)


class ResumeUpload(BaseModel):
    filename: str = Field(min_length=1, max_length=255)
    content_type: str = Field(min_length=1, max_length=255)
    data: str = Field(max_length=ENCODED_RESUME_SIZE)


class ProfileConfirm(BaseModel):
    version: str = Field(min_length=1, max_length=64)


class ProfileError(Exception):
    pass


def _now():
    return datetime.now(timezone.utc).isoformat()


def profile(conn, account_id):
    row = conn.execute("SELECT * FROM account_profiles WHERE account_id=?", (account_id,)).fetchone()
    return dict(row) if row else None


def save_profile(conn, account_id, fields: ProfileText):
    text = (fields.text or "").strip() or None
    conn.execute(
        """INSERT INTO account_profiles(account_id,text,updated_at) VALUES(?,?,?)
        ON CONFLICT(account_id) DO UPDATE SET text=excluded.text,updated_at=excluded.updated_at
        WHERE account_profiles.text IS NOT excluded.text""",
        (account_id, text, _now()),
    )


def resume_meta(conn, account_id):
    row = conn.execute(
        "SELECT filename,content_type,size,revision,updated_at FROM account_resumes WHERE account_id=?",
        (account_id,),
    ).fetchone()
    return dict(row) if row else None


def resume_bytes(conn, account_id):
    row = conn.execute(
        "SELECT filename,content_type,data FROM account_resumes WHERE account_id=?", (account_id,)
    ).fetchone()
    return dict(row) if row else None


def save_resume(conn, account_id, upload: ResumeUpload):
    if upload.content_type not in ACCEPTED_RESUME_TYPES:
        raise ProfileError("Choose a PDF, DOC, or DOCX file.")
    try:
        data = base64.b64decode(upload.data, validate=True)
    except (ValueError, binascii.Error):
        raise ProfileError("Choose a valid resume file.") from None
    if not data or len(data) > MAX_RESUME_BYTES:
        raise ProfileError("Choose a resume file up to 8 MB.")
    revision = sha256(data).hexdigest()[:24]
    filename = "".join(ch for ch in upload.filename.strip() if ch not in '"\r\n') or "resume"
    conn.execute(
        """INSERT INTO account_resumes(account_id,filename,content_type,size,revision,data,updated_at)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(account_id) DO UPDATE SET
        filename=excluded.filename,content_type=excluded.content_type,size=excluded.size,
        revision=excluded.revision,data=excluded.data,updated_at=excluded.updated_at""",
        (account_id, filename, upload.content_type, len(data), revision, data, _now()),
    )
    return revision


def remove_resume(conn, account_id):
    conn.execute("DELETE FROM account_resumes WHERE account_id=?", (account_id,))


# ---- Updates a bidder has to see before working on an account ----

_ASSIGNED = """SELECT a.id AS account_id,a.label,b.id AS bidder_id,b.name AS bidder,
        p.text,p.updated_at AS text_at,r.revision,r.updated_at AS resume_at,
        d.read_at,d.text AS read_text,d.resume_revision AS read_revision,d.downloaded_revision
    FROM accounts a JOIN bidders b ON b.removed_at IS NULL
    LEFT JOIN account_profiles p ON p.account_id=a.id
    LEFT JOIN account_resumes r ON r.account_id=a.id
    LEFT JOIN account_profile_reads d ON d.account_id=a.id AND d.bidder_id=b.id
    WHERE a.enabled=1 AND EXISTS(SELECT 1 FROM bidder_assignments s
        WHERE s.account_id=a.id AND s.bidder_id=b.id
        AND s.start_date<=:day AND (s.end_date IS NULL OR s.end_date>=:day))"""


def _today():
    from . import payments
    return payments.today().isoformat()


def _version(row):
    """Names exactly one profile text and resume, so nobody confirms a version they did not see."""
    return sha256(f"{row['text'] or ''}\0{row['revision'] or ''}".encode()).hexdigest()[:24]


def _update(row):
    """What this bidder still has to look at for this account, or None."""
    if row["read_at"] is None:
        text, resume = bool(row["text"]), "new" if row["revision"] else None
    else:
        text = (row["text"] or "") != (row["read_text"] or "")
        resume = None if (row["revision"] or "") == (row["read_revision"] or "") else "new" if row["revision"] else "removed"
    if not text and not resume:
        return None
    stamps = [stamp for stamp, changed in ((row["text_at"], text), (row["resume_at"], resume)) if changed and stamp]
    return {"account_id": row["account_id"], "label": row["label"], "version": _version(row),
            "first": row["read_at"] is None, "text": text, "resume": resume,
            "downloaded": resume != "new" or row["downloaded_revision"] == row["revision"],
            "updated_at": max(stamps, default=None)}


def _assigned(conn, bidder_id, account_id):
    return conn.execute(_ASSIGNED + " AND a.id=:account AND b.id=:bidder",
                        {"day": _today(), "account": account_id, "bidder": bidder_id}).fetchone()


def pending_update(conn, bidder_id, account_id):
    row = _assigned(conn, bidder_id, account_id)
    return _update(row) if row else None


def pending_updates(conn, bidder_id):
    """Every assigned account whose resume or info changed since this bidder confirmed it."""
    rows = conn.execute(_ASSIGNED + " AND b.id=:bidder ORDER BY a.label,a.id", {"day": _today(), "bidder": bidder_id})
    return [update for row in rows if (update := _update(row))]


def confirmed_text(conn, bidder_id, account_id):
    row = conn.execute("SELECT text FROM account_profile_reads WHERE account_id=? AND bidder_id=? AND read_at IS NOT NULL",
                       (account_id, bidder_id)).fetchone()
    return row["text"] if row else None


def readers(conn, account_id):
    """Who works on the account today and whether they confirmed the current version."""
    return [{"bidder_id": row["bidder_id"], "name": row["bidder"], "confirmed": _update(row) is None, "read_at": row["read_at"]}
            for row in conn.execute(_ASSIGNED + " AND a.id=:account ORDER BY b.name COLLATE NOCASE,b.id",
                                    {"day": _today(), "account": account_id})]


def record_download(conn, bidder_id, account_id):
    conn.execute("""INSERT INTO account_profile_reads(account_id,bidder_id,downloaded_revision)
        SELECT account_id,?,revision FROM account_resumes WHERE account_id=?
        ON CONFLICT(account_id,bidder_id) DO UPDATE SET downloaded_revision=excluded.downloaded_revision
        WHERE account_profile_reads.downloaded_revision IS NOT excluded.downloaded_revision""", (bidder_id, account_id))


def confirm(conn, bidder_id, account_id, version):
    """Record that the bidder has the current version. Call inside a write transaction."""
    row = _assigned(conn, bidder_id, account_id)
    if row is None:
        raise LookupError("No such account.")
    if _version(row) != version:
        raise FileExistsError("This profile changed again. Check the newest version.")
    update = _update(row)
    if update is None:
        return
    if not update["downloaded"]:
        raise ProfileError("Download the new resume first.")
    conn.execute("""INSERT INTO account_profile_reads(account_id,bidder_id,text,resume_revision,read_at)
        VALUES(?,?,?,?,?) ON CONFLICT(account_id,bidder_id) DO UPDATE SET
        text=excluded.text,resume_revision=excluded.resume_revision,read_at=excluded.read_at""",
        (account_id, bidder_id, row["text"], row["revision"], _now()))


def require_confirmed(conn, bidder_id, account_id):
    """Refuse to open a job while the bidder may still be holding an old resume."""
    update = pending_update(conn, bidder_id, account_id) if account_id is not None else None
    if update:
        raise FileExistsError(f"{update['label']} has a new resume or new personal info. "
                              "Open Job Sourcing in OfferPath and confirm it before applying.")


def seed_reads(conn):
    """First install: people already at work start from today's version, so only real changes alert them."""
    conn.execute("""INSERT OR IGNORE INTO account_profile_reads(account_id,bidder_id,text,resume_revision,read_at,downloaded_revision)
        SELECT DISTINCT a.id,b.id,p.text,r.revision,?,r.revision
        FROM bidder_assignments s JOIN accounts a ON a.id=s.account_id JOIN bidders b ON b.id=s.bidder_id
        LEFT JOIN account_profiles p ON p.account_id=a.id LEFT JOIN account_resumes r ON r.account_id=a.id
        WHERE (p.text IS NOT NULL OR r.revision IS NOT NULL) AND s.start_date<=? AND (s.end_date IS NULL OR s.end_date>=?)""",
        (_now(), _today(), _today()))
