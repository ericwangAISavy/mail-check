"""Files attached to a reply while it is being written.

A file is staged on disk when the user picks it (the way Outlook keeps it with
the draft), is tied to one message of one account, and is deleted once the
reply is sent or the user removes it. Nothing here touches the database, so a
staged file never changes the stored schema.
"""
from __future__ import annotations
import json
import mimetypes
import os
import re
import time
from pathlib import Path
from uuid import uuid4
from . import config

MAX_FILE_BYTES = 20 * 1024 * 1024
MAX_TOTAL_BYTES = 20 * 1024 * 1024
MAX_FILES = 25
HOLD_SECONDS = 3 * 24 * 3600
# Outlook refuses to send these because they can run code when opened.
BLOCKED_EXTENSIONS = frozenset((
    '.ade .adp .app .asp .bas .bat .cer .chm .cmd .cnt .com .cpl .crt .csh .der .diagcab .exe .fxp .gadget '
    '.grp .hlp .hpj .hta .inf .ins .isp .its .jar .jnlp .js .jse .ksh .lnk .mad .maf .mag .mam .maq .mar '
    '.mas .mat .mau .mav .maw .mcf .mda .mdb .mde .mdt .mdw .mdz .msc .msh .msh1 .msh2 .mshxml .msi .msp '
    '.mst .ops .osd .pcd .pif .pl .plg .prf .prg .ps1 .ps1xml .ps2 .ps2xml .psc1 .psc2 .psd1 .psdm1 .pst '
    '.py .pyc .pyo .pyw .reg .scf .scr .sct .shb .shs .theme .tmp .url .vb .vbe .vbp .vbs .vsmacros .vss '
    '.vst .vsw .webpnp .website .ws .wsc .wsf .wsh .xbap .xll .xnk').split())
_ID = re.compile(r'[0-9a-f]{32}')
_TYPE = re.compile(r'[A-Za-z0-9][\w.+-]*/[A-Za-z0-9][\w.+-]*')


class AttachmentError(Exception):
    def __init__(self, message, status=400):
        super().__init__(message)
        self.status = status


def is_id(value) -> bool:
    return isinstance(value, str) and bool(_ID.fullmatch(value))


def root() -> Path:
    return config.data_dir() / 'reply-attachments'


def clean_name(name: str) -> str:
    name = re.sub(r'[\x00-\x1f\x7f"<>|:*?\\/]+', ' ', name or '')
    name = ' '.join(name.split()).strip(' .')
    if len(name) > 180:
        stem, dot, ext = name.rpartition('.')
        name = (stem[:170] + dot + ext[:9]) if dot and len(ext) <= 9 else name[:180]
    return name or 'attachment'


def content_type(name: str, declared: str | None) -> str:
    declared = (declared or '').split(';')[0].strip().lower()
    if _TYPE.fullmatch(declared) and declared != 'application/octet-stream':
        return declared
    return mimetypes.guess_type(name)[0] or 'application/octet-stream'


def _meta_path(attachment_id: str) -> Path:
    return root() / f'{attachment_id}.json'


def _data_path(attachment_id: str) -> Path:
    return root() / f'{attachment_id}.bin'


def _load(attachment_id: str) -> dict | None:
    if not is_id(attachment_id):
        return None
    try:
        return json.loads(_meta_path(attachment_id).read_text('utf-8'))
    except (OSError, ValueError):
        return None


def _save(meta: dict) -> None:
    path = _meta_path(meta['id'])
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(meta), 'utf-8')
    os.replace(temporary, path)


def public(meta: dict) -> dict:
    return {'id': meta['id'], 'name': meta['name'], 'size': meta['size'], 'content_type': meta['content_type']}


def purge_old() -> None:
    cutoff = time.time() - HOLD_SECONDS
    try:
        entries = list(root().glob('*.json'))
    except OSError:
        return
    for path in entries:
        try:
            if path.stat().st_mtime < cutoff:
                remove(path.stem)
        except OSError:
            pass


def staged_for(pk: int, account_id: int) -> list[dict]:
    found = []
    try:
        entries = list(root().glob('*.json'))
    except OSError:
        return found
    for path in entries:
        meta = _load(path.stem)
        if meta and meta.get('pk') == pk and meta.get('account_id') == account_id:
            found.append(meta)
    return found


def stage(pk: int, account_id: int, name: str, declared_type: str | None, data: bytes) -> dict:
    name = clean_name(name)
    if Path(name).suffix.lower() in BLOCKED_EXTENSIONS:
        raise AttachmentError(f'"{name}" was blocked because this file type can contain a virus. Put it in a .zip file to send it.', 400)
    if not data:
        raise AttachmentError(f'"{name}" is empty and cannot be attached.', 400)
    if len(data) > MAX_FILE_BYTES:
        raise AttachmentError(f'"{name}" is larger than the {MAX_FILE_BYTES // 1048576} MB limit for one message.', 413)
    current = staged_for(pk, account_id)
    if len(current) >= MAX_FILES:
        raise AttachmentError(f'A message can have at most {MAX_FILES} attachments.', 400)
    if sum(item['size'] for item in current) + len(data) > MAX_TOTAL_BYTES:
        raise AttachmentError(f'Adding "{name}" would make the message larger than {MAX_TOTAL_BYTES // 1048576} MB.', 413)
    purge_old()
    root().mkdir(parents=True, exist_ok=True)
    attachment_id = uuid4().hex
    _data_path(attachment_id).write_bytes(data)
    meta = {'id': attachment_id, 'pk': pk, 'account_id': account_id, 'name': name, 'size': len(data),
            'content_type': content_type(name, declared_type), 'created': time.time(), 'operation': None}
    _save(meta)
    return public(meta)


def remove(attachment_id: str) -> None:
    if not is_id(attachment_id):
        return
    for path in (_data_path(attachment_id), _meta_path(attachment_id)):
        try:
            path.unlink()
        except OSError:
            pass


def discard(attachment_id: str, pk: int, account_id: int) -> None:
    meta = _load(attachment_id)
    if meta and meta.get('pk') == pk and meta.get('account_id') == account_id:
        remove(attachment_id)


def bound_to(operation: str, pk: int, account_id: int) -> set[str]:
    return {m['id'] for m in staged_for(pk, account_id) if m.get('operation') == operation}


def claim(ids: list[str], operation: str, pk: int, account_id: int, is_open) -> list[dict]:
    """Return the staged files for a send and tie them to ``operation``.

    A file already tied to another operation may be reused only when that send
    never started (``is_open(operation)`` is true), so a delivered or unconfirmed
    reply can never be sent a second time with the same file.
    """
    files = []
    for attachment_id in ids:
        meta = _load(attachment_id)
        if not meta or meta.get('pk') != pk or meta.get('account_id') != account_id or not _data_path(attachment_id).is_file():
            raise AttachmentError('An attached file is no longer available. Remove it and attach it again.', 409)
        owner = meta.get('operation')
        if owner and owner != operation and not is_open(owner):
            raise AttachmentError('An attached file already belongs to another send. Attach it again.', 409)
        files.append(meta)
    if len(files) > MAX_FILES or sum(m['size'] for m in files) > MAX_TOTAL_BYTES:
        raise AttachmentError(f'Attachments are larger than the {MAX_TOTAL_BYTES // 1048576} MB limit for one message.', 413)
    for meta in files:
        if meta.get('operation') != operation:
            meta['operation'] = operation
            _save(meta)
    return files


def read(meta: dict) -> bytes:
    try:
        return _data_path(meta['id']).read_bytes()
    except OSError as exc:
        raise AttachmentError(f'"{meta["name"]}" could not be read. Remove it and attach it again.', 409) from exc


def release(ids) -> None:
    for attachment_id in ids:
        remove(attachment_id)
