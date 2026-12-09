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
"""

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
        ON CONFLICT(account_id) DO UPDATE SET text=excluded.text,updated_at=excluded.updated_at""",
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
