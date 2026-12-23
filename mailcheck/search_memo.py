"""Remember results of repeated text searches over saved emails.

Every full check searches each saved confirmation for job links and job IDs. The
answer depends only on the email's text, so it is kept under a fingerprint of that
exact text: an edited email has a new fingerprint and is searched again. Nothing is
written to disk; a restart simply starts empty.
"""
from __future__ import annotations

import hashlib
import os
import threading

ENV = 'OFFERPATH_EMAIL_SEARCH_MEMO'
_MISSING = object()


def enabled(environ=None) -> bool:
    """On unless OFFERPATH_EMAIL_SEARCH_MEMO is set to 0, off, false or no."""
    value = (os.environ if environ is None else environ).get(ENV, '')
    return value.strip().casefold() not in {'0', 'off', 'false', 'no'}


def fingerprint(*texts: str) -> bytes:
    digest = hashlib.blake2b(digest_size=16)
    for text in texts:
        data = text.encode('utf-8', 'surrogatepass')
        # The length keeps ("ab", "c") apart from ("a", "bc").
        digest.update(len(data).to_bytes(8, 'little'))
        digest.update(data)
    return digest.digest()


class Memo:
    """A bounded, thread-safe map. Values must be immutable.

    Entries not used while half the limit is filled with others are dropped, so
    deleted emails do not stay forever.
    """

    def __init__(self, limit: int):
        self.half = max(1, limit // 2)
        self.lock = threading.Lock()
        self.recent, self.older = {}, {}

    def get(self, key, compute):
        with self.lock:
            value = self.recent.get(key, _MISSING)
            if value is _MISSING:
                value = self.older.pop(key, _MISSING)
                if value is not _MISSING:
                    self._store(key, value)
        if value is _MISSING:
            value = compute()  # outside the lock: two threads may both search once
            with self.lock:
                self._store(key, value)
        return value

    def _store(self, key, value):
        if len(self.recent) >= self.half:
            self.older, self.recent = self.recent, {}
        self.recent[key] = value

    def __len__(self):
        return len(self.recent) + len(self.older)

    def clear(self):
        with self.lock:
            self.recent, self.older = {}, {}
