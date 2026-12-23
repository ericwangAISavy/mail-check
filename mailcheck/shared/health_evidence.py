"""Safe diagnostic categories and process-local progress evidence."""
import errno
import logging
import math
import os
import re
import sqlite3
import threading
import time


def failure(exc):
    """Keep error identity and OS/SQLite codes, never exception messages or URLs."""
    code = getattr(exc, 'sqlite_errorcode', None)
    reason = ('sqlite_busy' if isinstance(code, int) and code & 255 in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED)
              else 'sqlite_error' if isinstance(exc, sqlite3.Error)
              else 'permission_denied' if isinstance(exc, PermissionError)
              else 'connection_refused' if isinstance(exc, ConnectionRefusedError)
              else 'timeout' if isinstance(exc, TimeoutError)
              else 'dns_error' if type(exc).__name__ == 'gaierror'
              else 'connection_error' if isinstance(exc, ConnectionError)
              else 'os_error' if isinstance(exc, OSError) else 'runtime_error')
    result = dict(reason=reason, error_type=type(exc).__name__[:80])
    for key in ('errno', 'winerror', 'sqlite_errorcode'):
        value = getattr(exc, key, None)
        if type(value) is int:
            result[key] = value
    if isinstance(exc, OSError) and exc.errno in (errno.EACCES, errno.EPERM):
        result['reason'] = 'permission_denied'
    result.update(safe_evidence(getattr(exc,'health_evidence',None)))
    return result


def safe_evidence(value):
    """Validate evidence read from worker-owned files before displaying it."""
    if not isinstance(value, dict):
        return {}
    result = {}
    for key in ('reason','error_type','scope','probe_stage','first_failure_reason','first_failure_stage','job_id','workspace','kind','operation','source_location','worker','telemetry_status','telemetry_reason'):
        item = value.get(key)
        if isinstance(item, str) and re.fullmatch(r'[a-zA-Z0-9_.:/ -]{1,180}', item):
            result[key] = item
    for key in ('pid','attempt','attempts','account_id','failure_count','errno','winerror','sqlite_errorcode','http_status','shell_http_status','asset_http_status','checked_at','duration_ms',
                'operation_age_seconds','poll_age_seconds','telemetry_checked_at','telemetry_dropped_events','telemetry_publication_errors'):
        item = value.get(key)
        if type(item) in (int,float) and math.isfinite(item):
            result[key] = item
    return result


HANG_ENV = 'OFFERPATH_JOB_HANG_SECONDS'
MIN_HANG_SECONDS = 60


def hang_ceiling(environ=None):
    """Seconds after which a job worker counts as hung, or None (report only, the default).

    Opt-in: a worker past the ceiling fails readiness and the pool replaces it.
    The interrupted delivery is redelivered, so the ceiling has to exceed the
    longest legitimate operation.
    """
    raw = (os.environ if environ is None else environ).get(HANG_ENV, '').strip()
    if raw in ('', '0'):
        return None
    try:
        value = float(raw)
    except ValueError:
        value = math.nan
    if not math.isfinite(value) or value < MIN_HANG_SECONDS:
        logging.getLogger(__name__).warning('%s must be 0 (off) or at least %s seconds; hung-job recovery stays off.',
                                            HANG_ENV, MIN_HANG_SECONDS)
        return None
    return value


class WorkerProgress:
    def __init__(self, *, clock=time.monotonic, slow_seconds=900, poll_timeout=30):
        self.clock, self.slow_seconds, self.poll_timeout = clock, slow_seconds, poll_timeout
        self.lock = threading.Lock()
        self.last_poll = None
        self.operations = {}  # job id -> evidence; the oldest one is reported
        self.error = None

    def poll(self):
        with self.lock:
            self.last_poll, self.error = self.clock(), None

    def start(self, fields):
        with self.lock:
            self.operations[fields['id']] = dict(job_id=fields['id'], workspace=fields['workspace_id'],
                                  kind=fields['kind'], attempt=fields['attempt']+1, began=self.clock())

    def finish(self, job_id=None):
        with self.lock:
            if job_id is None:
                self.operations.clear()
            else:
                self.operations.pop(job_id, None)

    def _oldest(self):
        return min(self.operations.values(), key=lambda item: item['began'], default=None)

    def failed(self, exc):
        with self.lock:
            self.error = failure(exc)

    def hung(self, ceiling):
        """Return why this worker is past the hard ceiling, or None."""
        if not ceiling:
            return None
        with self.lock:
            now = self.clock()
            if self.last_poll is not None and now-self.last_poll > ceiling:
                return 'consumer_hung'
            operation = self._oldest()
            if operation and now-operation['began'] > ceiling:
                return 'operation_hung'
        return None

    def snapshot(self):
        with self.lock:
            now = self.clock()
            result = dict(status='healthy', reason='consumer_polling', scope='consumer_progress')
            if self.last_poll is not None:
                result['poll_age_seconds'] = round(max(0, now-self.last_poll), 1)
            operation = self._oldest()
            if operation:
                result.update({key:value for key,value in operation.items() if key != 'began'})
                result['operation_age_seconds'] = round(max(0, now-operation['began']), 1)
            if self.error:
                result.update(status='degraded', **self.error)
            elif self.last_poll is None:
                result.update(status='unknown', reason='consumer_starting')
            elif now-self.last_poll > self.poll_timeout:
                result.update(status='degraded', reason='consumer_stalled')
            elif operation and now-operation['began'] > self.slow_seconds:
                result.update(status='degraded', reason='operation_slow')
            return result
