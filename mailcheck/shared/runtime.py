"""Bounded RabbitMQ consumers and one same-host reconciliation coordinator.

No application schema changes. All additional coordination lives under
control_root/shared-runtime; normal business operations use existing tables.
"""
from contextlib import ExitStack, contextmanager, suppress
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from mailcheck import read_marking
import json
import logging
import os
from pathlib import Path
import sqlite3
import threading
import time
import uuid

from .. import config, db, interviews, mail_checkpoints, pipeline, prefilter
from ..llm import PROMPT_VERSION
from ..models import Classification
from ..realtime import storage
from ..realtime.runtime import Runtime, AccountDisabled, WorkDeferred
from ..realtime.graph import GraphSubscriptions
from ..sources.base import collection_scope
from ..workspaces import WorkspaceContext, bind_workspace, bind_commit_guard, copy_context
from .broker import RabbitBroker, PendingCapacityError, touch_pending, superseded
from .state import JobState, OperationLock, RuntimeStateUnavailable, account_lease, atomic_json, runtime_root

log = logging.getLogger(__name__)
_SEEN_READ_WARNINGS: set = set()
_SEEN_READ_WARNINGS_LIMIT = 4096


_NETWORK_ERRORS = {'gaierror','ConnectionError','ConnectionResetError','ConnectionRefusedError','ConnectionAbortedError',
                   'ConnectError','ConnectTimeout','NameResolutionError','NewConnectionError','NetworkError'}
_last_network_note = [0.0]


def _network_unreachable(exc):
    """True when the failure's cause chain is a DNS or connection failure (not a timeout or a rejected login)."""
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if any(cls.__name__ in _NETWORK_ERRORS for cls in type(exc).__mro__):
            return True
        exc = exc.__cause__ or exc.__context__
    return False


_RECONNECT_ERRORS = {'ReconnectRequired', 'NeedsReconnect'}
_reconnect_notes = {}


def _needs_reconnect(exc):
    """True when the failure is an expired or revoked sign-in: only the user can fix it, so retrying is wasted."""
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        if any(cls.__name__ in _RECONNECT_ERRORS for cls in type(exc).__mro__):
            return True
        exc = exc.__cause__ or exc.__context__
    return False


def _note_needs_reconnect(workspace_id, account_id, kind):
    """Log a sign-in that needs reconnecting once an hour per account and kind, not on every job."""
    key, now = (workspace_id, account_id, kind), time.monotonic()
    if now - _reconnect_notes.get(key, -3600.0) >= 3600:
        _reconnect_notes[key] = now
        log.warning('Account needs reconnecting; %s work stops until it is reconnected. workspace=%s account=%s', kind, workspace_id, account_id)


def _note_network_down(kind):
    now = time.monotonic()
    if now - _last_network_note[0] >= 60:
        _last_network_note[0] = now
        log.warning('Network unreachable (DNS or connection failed); %s work stays queued and will be retried without using its attempts.', kind)


def _raised_at(exc):
    """'file.py:123 in function' for the innermost frame of an exception (no message text)."""
    import traceback
    frames = traceback.extract_tb(exc.__traceback__)
    if not frames:
        return 'unknown'
    last = frames[-1]
    return f'{os.path.basename(last.filename)}:{last.lineno} in {last.name}'


class ExistingRegistry(storage.Registry):
    def __init__(self, path):
        self.path = Path(path)

    @contextmanager
    def _connect(self):
        # mode=rw prevents accidentally creating an empty subscription database.
        conn = sqlite3.connect(self.path.resolve().as_uri()+'?mode=rw', uri=True, timeout=5)
        conn.row_factory = sqlite3.Row
        try:
            with conn:
                yield conn
        finally:
            conn.close()


def prepare_registry(root):
    path=root/'realtime.db'
    with OperationLock(root/'shared-runtime'/'registry-init.lock'):
        if not path.exists():
            # Fresh file only, using the existing registry schema. Never run
            # Registry's additive migration against an existing installation.
            storage.Registry(path)
    return ExistingRegistry(path)


class AccountBroker:
    def __init__(self, context, url):
        self.context, self.url = context, url

    def lease(self, account_id, *, lane='collection'):
        return account_lease(self.context, account_id, lane)

    def enqueue(self, kind, account_id, reason='reconcile'):
        broker = RabbitBroker(self.url, self.context.workspace_id)
        try:
            return broker.enqueue_unique(kind, account_id, reason,
                coordination_root=self.context.control_root/'shared-runtime')
        finally:
            broker.close()


def mail_collection_since(path, mailbox, started, lookback_days):
    """Reject invalid/future runtime stamps without losing valid catch-up bounds."""
    fallback = started-timedelta(days=max(1, lookback_days))
    try:
        previous = json.loads(path.read_text())
    except (FileNotFoundError, ValueError):
        return fallback
    if not isinstance(previous, dict) or previous.get('mailbox') != mailbox:
        return fallback
    for field in ('pending', 'checked'):
        value = previous.get(field)
        if not isinstance(value, str):
            continue
        try:
            instant = datetime.fromisoformat(value)
            if instant.tzinfo is None or instant.utcoffset() is None or instant > started:
                continue
            instant = instant.astimezone(timezone.utc)
            return instant if field == 'pending' else instant-timedelta(minutes=3)
        except (ValueError, OverflowError):
            continue
    return fallback


class WorkspaceOperations(Runtime):
    def __init__(self, context, url):
        # Deliberately do not call Runtime.__init__: it initializes legacy
        # realtime checkpoint tables. Shared checkpoints are runtime files.
        self.context = context
        self.workspace_id = context.workspace_id
        self.db_path = config.db_path()
        self.config_loader = config.load
        self.broker = AccountBroker(context, url)
        self.job_lock = OperationLock(runtime_root(context)/'job.lock')
        self._stop = threading.Event()

    def _collect_mail(self, account_id, processing=None):
        # Runtime.collect_mail wraps this and records failures on the account.
        with self.broker.lease(account_id) as lease:
            if not lease:
                raise WorkDeferred('Collection is busy')
            with db.session() as conn:
                account = self._account(conn, account_id)
                if account is None:
                    return
                check = self._guard(conn, account_id, lease, processing)
                check()
                cfg = config.load()
                started = datetime.now(timezone.utc)
                mailbox = mail_checkpoints.mailbox_key(account)
                checkpoint = runtime_root(self.context)/f'mail-{account_id}.json'
                since = mail_collection_since(checkpoint, mailbox, started, cfg.check.lookback_days)
                # A first import brings in old mail; its age says nothing about delay.
                caught_up = started-since < timedelta(hours=1)
                # Preserve catch-up lower bound across provider outages/crashes.
                atomic_json(checkpoint, {'mailbox':mailbox,'pending':since.isoformat()})
                with collection_scope(lambda _: check()):
                    messages = pipeline.fetch_account(account, since, cfg)
                arrived = []
                for message in messages:
                    check()
                    if caught_up and message.date_utc and not conn.execute(
                            'SELECT 1 FROM messages WHERE account_id=? AND message_id=?',(message.account_id,message.message_id)).fetchone():
                        arrived.append(message.date_utc.replace(tzinfo=message.date_utc.tzinfo or timezone.utc))
                    pk = db.upsert_message(conn,message)
                    read_marking.enqueue(conn, account, message.uid, is_read=message.is_read)
                    if db.get_cached(conn,pk,None) is not None:
                        continue
                    rule = prefilter.apply(message,cfg.prefilter_rules)
                    if rule:
                        db.save_classification(conn,pk,rule,pipeline.RULE_MODEL,PROMPT_VERSION,commit=False)
                    elif not conn.execute('SELECT 1 FROM classifications WHERE message_pk=?',(pk,)).fetchone():
                        db.save_classification(conn,pk,Classification('unclassified',retryable=True,
                            summary='Waiting for classification.'),'realtime-pending',PROMPT_VERSION,commit=False)
                check()
                conn.commit()
                atomic_json(checkpoint, {'mailbox':mailbox,'checked':started.isoformat()})
                if arrived:
                    from .telemetry import record_arrivals
                    saved = datetime.now(timezone.utc)
                    delays = [(saved-at).total_seconds() for at in arrived]
                    # Sender clocks can be wrong; ignore the future and anything over an hour.
                    record_arrivals(self.context.control_root/'shared-runtime',self.workspace_id,[d for d in delays if 0 <= d <= 3600])
                read_errors = read_marking.drain(conn, account, pipeline.build_source(account, cfg) if account.provider == "outlook" else None, check)
                for warning in read_errors:
                    # The same pending reconnect repeats on every run; say it once, keep the rest at debug.
                    # (It stays visible on the account in the app.)
                    # Account ids repeat across workspaces in a shared process.
                    key = (self.workspace_id, account_id, warning)
                    first = key not in _SEEN_READ_WARNINGS
                    if first and len(_SEEN_READ_WARNINGS) >= _SEEN_READ_WARNINGS_LIMIT:
                        _SEEN_READ_WARNINGS.clear()  # bounded; worst case a warning repeats once
                    _SEEN_READ_WARNINGS.add(key)
                    logging.getLogger(__name__).log(logging.WARNING if first else logging.DEBUG, warning)
                storage.set_status(conn,account_id,error="\n".join(read_errors),last_sync=time.time())
                pending = self._pending_work(conn,account)
            if pending:
                try:
                    self.broker.enqueue('classify',account_id)
                except PendingCapacityError:
                    # Pending classifications are already durable in SQLite.
                    # Finish/ACK this mail job so its marker frees a quota slot;
                    # otherwise a full set of mail hints could block every
                    # classification hint forever. Reconciliation retries it.
                    pass


def publish_outbox(conn, broker, workspace_id):
    rows = storage.pending_outbox(conn)
    if rows:
        broker.publish(sorted({row['topic'] for row in rows}),max(row['id'] for row in rows),workspace_id)
        storage.acknowledge_outbox(conn,[row['id'] for row in rows])
        conn.commit()
        from ..workspaces import current_workspace
        context=current_workspace()
        if context:
            from .telemetry import record
            record(context.control_root/'shared-runtime',workspace_id,'events','published',max(row['id'] for row in rows))


def finish_manual(fields, root):
    """Release terminal UI state only when it still describes this delivery."""
    if fields['kind'] not in {'manual-check','manual-reclassify'}:
        return
    state=JobState(root/fields['workspace_id']/'job.json')
    with state.lock:
        status=state.snapshot()
        if status.get('job_id')==fields['id'] and status.get('running'):
            atomic_json(state.path,{**status,'running':False,'ok':False,
                'message':'Queued check was cancelled or exhausted its retry limit.',
                'detail':'','stage_started':None,'completion_id':status['completion_id']+1})
    dispatch=fields.get('dispatch_id')
    if dispatch and str(uuid.UUID(dispatch))==dispatch:
        (root/'dispatch'/f'{dispatch}.json').unlink(missing_ok=True)


def _dispatch_record(reader, fields):
    dispatch = fields.get('dispatch_id')
    if not dispatch:
        raise PermissionError('Manual dispatch authorization is missing')
    try:
        if str(uuid.UUID(dispatch)) != dispatch:
            raise ValueError('Invalid dispatch')
        path = reader.root/'shared-runtime'/'dispatch'/f'{dispatch}.json'
        record = json.loads(path.read_text())
    except (OSError, ValueError, TypeError):
        raise PermissionError('Manual dispatch authorization is unavailable') from None
    if (record['workspace_id'] != fields['workspace_id'] or record['kind'] != fields['kind']
            or record['expires'] < time.time()):
        raise PermissionError('Manual dispatch authorization expired or mismatched')
    from .manual import receipt_session_hash
    reader.validate_dispatch_hash(receipt_session_hash(record),fields['workspace_id'],read_only=True)
    return record


def execute_job(reader, legacy_paths, fields, *, handler=None):
    from .manual import read_dispatch,dispatch_path,bind_manual_job,update_status,complete_manual,retry_manual,pending_dispatch
    if fields['kind'] not in {'manual-check','manual-reclassify'}:
        if fields['kind'] in {'scheduled-check','calendar-analysis','live-inbox'} and pending_dispatch(reader.root/'shared-runtime',fields['workspace_id']):
            raise WorkDeferred('A manual check owns the workspace queue')
        return _execute_job(reader,legacy_paths,fields,handler=handler)
    root=reader.root/'shared-runtime'
    path=dispatch_path(root,fields.get('dispatch_id'))
    lock=OperationLock(path.with_suffix('.lock'))
    if not lock.acquire(False):
        raise WorkDeferred('Manual delivery is already executing')
    try:
        record=read_dispatch(root,fields)
        if record.get('state')=='succeeded':
            complete_manual(root,fields,record)
            return
        state=JobState(root/fields['workspace_id']/'job.json').snapshot()
        if state.get('job_id') not in (None,fields['id']):
            raise PermissionError('Manual delivery has been superseded')
        atomic_json(path,{**record,'state':'running'})
        update_status(root,fields,running=True)
        with bind_manual_job(fields):
            try:
                result=_execute_job(reader,legacy_paths,fields,handler=handler)
            except Exception:
                retry_manual(root,fields)
                raise
            complete_manual(root,fields,record)
            return result
    finally:
        lock.release()


def _execute_job(reader, legacy_paths, fields, *, handler=None):
    workspace = reader.workspace(fields['workspace_id'])
    context = WorkspaceContext.from_record(workspace,legacy_paths,reader.root)
    with bind_workspace(context):
        kind = fields['kind']
        manual = kind in {'manual-check','manual-reclassify'}
        record = _dispatch_record(reader,fields) if manual else None
        account_snapshot=[]
        scoped=manual or kind in {'scheduled-check','live-inbox','calendar-analysis'}
        if scoped and config.db_path().is_file():
            with sqlite3.connect(config.db_path().resolve().as_uri()+'?mode=ro',uri=True) as conn:
                if kind == 'manual-reclassify':
                    conn.row_factory = sqlite3.Row
                    body = record['body']
                    waiting = db.messages_in_categories(conn, [pipeline.UNCLASSIFIED],
                        pks=body.get('pks') or None, account_label=body.get('account'),
                        since_iso=(datetime.now(timezone.utc)-timedelta(days=body['days'])).isoformat()
                            if body.get('days') else None)
                    targets = {row['account_id'] for row in waiting}
                    # Empty pks means "all" to the legacy operation. A negative
                    # sentinel keeps an empty resolved selection empty instead.
                    record = {**record, 'body': {**body,
                        'pks': [row['pk'] for row in waiting] or [-1]}}
                    account_snapshot = [tuple(row) for row in conn.execute(
                        'SELECT id,label,email,provider FROM accounts') if row['id'] in targets]
                else:
                    account_snapshot=conn.execute('SELECT id,label,email,provider FROM accounts WHERE enabled=1').fetchall()
                    label=record['body'].get('account') if record else None
                    if label:
                        account_snapshot=[row for row in account_snapshot if row[1]==label]

        def guard():
            current = reader.workspace(context.workspace_id)
            if current.get('root') != workspace.get('root'):
                raise AccountDisabled('Workspace changed')
            if scoped and account_snapshot:
                with sqlite3.connect(config.db_path().resolve().as_uri()+'?mode=ro',uri=True,timeout=2) as conn:
                    for account in account_snapshot:
                        current_account=conn.execute('SELECT id,label,email,provider FROM accounts WHERE id=? AND enabled=1',(account[0],)).fetchone()
                        if current_account != account:
                            raise AccountDisabled('Selected account was disabled, removed or replaced')
            if manual:
                from .manual import receipt_session_hash
                reader.validate_dispatch_hash(receipt_session_hash(record),context.workspace_id,read_only=True)
            elif kind in {'scheduled-check','live-inbox'}:
                if not config.load().watch.auto_check:
                    raise AccountDisabled('Scheduled checks disabled')
            elif kind != 'calendar-analysis':
                # A separate reader observes opt-out/revocation even when the
                # operation's writer connection retains an earlier snapshot.
                conn = sqlite3.connect(config.db_path().resolve().as_uri()+'?mode=ro',uri=True,timeout=2)
                try:
                    enabled = conn.execute('SELECT 1 FROM accounts a JOIN realtime_accounts r ON r.account_id=a.id '
                        'WHERE a.id=? AND a.enabled=1 AND r.enabled=1',(fields['account_id'],)).fetchone()
                    if not enabled:
                        raise AccountDisabled('Automatic account updates disabled')
                finally:
                    conn.close()

        guard()
        with ExitStack() as stack:
            if scoped:
                lane='classification' if kind in {'manual-reclassify','calendar-analysis'} else 'collection'
                for account in sorted(account_snapshot):
                    lease=stack.enter_context(account_lease(context,account[0],lane))
                    if lease is None:
                        raise WorkDeferred('An account operation is already running')
            stack.enter_context(bind_commit_guard(guard))
            if handler:
                return handler(context,fields)
            if manual or kind in {'scheduled-check','calendar-analysis','live-inbox'}:
                from ..web import app as web
                from .manual import pending_dispatch

                def guard_manual_queue():
                    if pending_dispatch(reader.root/'shared-runtime', context.workspace_id):
                        raise WorkDeferred('A manual check owns the workspace queue')

                if kind=='live-inbox':
                    if not web._resume_live_inbox(config.load(), admit=guard_manual_queue):
                        if web._live_inbox.due():
                            raise WorkDeferred('Workspace check is busy')
                    return
                if not web._job_lock.acquire(False):
                    raise WorkDeferred('Workspace check is busy')
                try:
                    if not manual:
                        guard_manual_queue()
                    if kind == 'manual-reclassify':
                        web._run_reclassify(web.ReclassifyBody.model_validate(record['body']))
                    elif kind == 'calendar-analysis':
                        web._run_calendar_analysis()
                    else:
                        body = web.CheckBody.model_validate(record['body'] if manual else {})
                        web._run_check(body,include_calendar=kind in {'scheduled-check','manual-check'},scheduled=kind=='scheduled-check')
                    if not web._job.get('ok',True):
                        if kind == 'scheduled-check' and not manual:
                            # Per-account problems (a login to fix, a reconnect needed) are shown on the
                            # Accounts page and will not heal by re-running every account five times.
                            # A crash of the whole check still raises above and is retried.
                            log.warning('Scheduled check for workspace %s finished with account problems; see its Accounts page. It runs again on its normal schedule.',
                                        fields['workspace_id'])
                        elif kind == 'manual-check' and body.mode == 'calendar':
                            # Someone is watching this refresh: show the problem now rather than
                            # reading every calendar up to five times. Unsaved changes come back
                            # with the next collection, because their position is not advanced.
                            log.warning('Calendar refresh for workspace %s finished with account problems.',fields['workspace_id'])
                        else:
                            raise RuntimeError('Workspace operation reported failure; retrying safely')
                finally:
                    if web._job_lock.locked():
                        web._job_lock.release()
            else:
                operations = WorkspaceOperations(context,os.environ['AMQP_URL'])
                action = {'mail':operations.collect_mail,'calendar':operations.collect_calendar,
                          'classify':operations.classify_account}[kind]
                action(fields['account_id'])


#: With Microsoft change notifications active, polling is only a safety net.
CALENDAR_FALLBACK_SECONDS = 15 * 60
#: Every workspace gets a full pass (what is due, what is pending) this often. In
#: between, each one-second tick only looks for changes to announce to open pages.
FULL_PASS_SECONDS = 5


def _calendar_notifications_live(root, wid, account_id):
    try:
        rows = ExistingRegistry(root/'realtime.db').list_workspace(wid)
        return any(row['account_id'] == account_id and row['kind'] == 'calendar' and row['expires'] > time.time()
                   for row in rows)
    except Exception:
        return False  # unknown: keep polling at the normal rate


class Coordinator:
    def __init__(self, reader, legacy_paths, url):
        self.reader,self.legacy_paths,self.url = reader,legacy_paths,url
        self.stop = threading.Event()
        self.due = {}
        self.cursor = {}
        self.databases = {}  # workspace -> (root, database path) from its last full pass
        from .health_evidence import WorkerProgress
        self.health = WorkerProgress(poll_timeout=180)
        self.subscription_health = WorkerProgress(poll_timeout=180)
        self.subscriptions = {}

    def run(self):
        # A second coordinator never steals ownership from a live first one.
        lock = OperationLock(self.reader.root/'shared-runtime'/'coordinator.lock')
        if not lock.acquire(False):
            return
        try:
            prepare_registry(self.reader.root)
            subscriptions=threading.Thread(target=self.subscriptions_run,daemon=True,name='shared-subscriptions')
            subscriptions.start()
            try:
                while not self.stop.is_set():
                    broker = RabbitBroker(self.url)
                    try:
                        while not self.stop.is_set():
                            self.health.poll()
                            self.tick(broker)
                            self.stop.wait(1)
                    except Exception as exc:
                        self.health.failed(exc)
                        log.warning('Shared reconciliation is unavailable; retrying. error=%s raised_at=%s',type(exc).__name__,_raised_at(exc))
                    finally:
                        with suppress(Exception):
                            broker.close()
                    self.stop.wait(1)
            finally:
                self.stop.set()
                subscriptions.join()
        finally:
            lock.release()

    def subscriptions_run(self):
        while not self.stop.is_set():
            self.subscription_health.poll()
            try:
                workspaces=self.reader.enabled_workspaces()
                active={workspace['id'] for workspace in workspaces}
                self.subscriptions={key:value for key,value in self.subscriptions.items() if key in active}
                for workspace in workspaces:
                    if self.stop.is_set():
                        break
                    context=WorkspaceContext.from_record(workspace,self.legacy_paths,self.reader.root)
                    with bind_workspace(context):
                        if not config.db_path().is_file():
                            continue
                        try:
                            with db.session() as conn:
                                accounts=db.list_accounts(conn)
                                enabled=set(storage.enabled_accounts(conn))
                                cfg=config.load()
                            registry=ExistingRegistry(self.reader.root/'realtime.db')
                            url=os.environ.get('OFFERPATH_PUBLIC_URL','').rstrip('/')
                            graph=self.subscriptions.get(workspace['id'])
                            if graph is None or graph.public_url!=url:
                                graph=GraphSubscriptions(registry,workspace['id'],url)
                                self.subscriptions[workspace['id']]=graph
                            graph.sync(accounts,enabled,cfg)
                        except Exception as exc:
                            self.subscription_health.failed(exc)
                            from .health_evidence import failure
                            log.warning('Workspace subscription maintenance unavailable; polling continues. workspace=%s error=%s raised_at=%s evidence=%s',workspace['id'],type(exc).__name__,_raised_at(exc),failure(exc))
            except Exception as exc:
                self.subscription_health.failed(exc)
                log.warning('Workspace subscription discovery unavailable; retrying. error=%s raised_at=%s',type(exc).__name__,_raised_at(exc))
            self.stop.wait(60)

    def _announce(self, broker, workspaces):
        """Publish waiting change hints. Returns the workspaces that need a full pass instead.

        A quiet workspace costs one small read. Its database is closed again each
        time: a file held open could not be replaced by a restore on Windows.
        """
        from contextlib import closing
        from ..maintenance import MaintenanceLock, lock_path
        changed,retry = [],[]
        if not workspaces:
            return retry
        def failed(workspace, exc):
            self.health.failed(exc)
            retry.append(workspace)
            log.warning('Workspace change publication unavailable; retrying. workspace=%s error=%s raised_at=%s',workspace['id'],type(exc).__name__,_raised_at(exc))
        try:
            with MaintenanceLock(lock_path(self.legacy_paths[0])):
                for workspace in workspaces:
                    try:
                        with closing(sqlite3.connect(self.databases[workspace['id']][1],timeout=1)) as conn:
                            if conn.execute('SELECT 1 FROM realtime_outbox LIMIT 1').fetchone():
                                changed.append(workspace)
                    except (OSError,sqlite3.Error) as exc:
                        failed(workspace,exc)
        except Exception as exc:  # maintenance is running: the full pass reports it per workspace
            self.health.failed(exc)
            return list(workspaces)
        for workspace in changed:
            broker.process_events()
            try:
                with bind_workspace(WorkspaceContext.from_record(workspace,self.legacy_paths,self.reader.root)):
                    with db.session() as conn:
                        publish_outbox(conn,broker,workspace['id'])
            except Exception as exc:
                failed(workspace,exc)
        return retry

    def _quiet(self, workspace, now):
        """True while a workspace only needs its change hints checked."""
        from .live_inbox import SharedLiveInbox
        wid = workspace['id']
        known = self.databases.get(wid)
        if not known or known[0]!=workspace['root'] or now>=self.due.get((wid,0,'full-pass'),0) or not known[1].is_file():
            return False
        # Someone opening the live inbox should not wait for the next full pass.
        return now<self.due.get((wid,0,'live-inbox'),0) or not SharedLiveInbox(
            self.reader.root/'shared-runtime'/wid/'live-inbox.json').due()

    def tick(self, broker):
        from ..link_history import expire_links
        from ..native_sourcing import LINK_CLEANUP_INTERVAL

        live = set()
        for _ in range(100):
            notice=broker.claim_dead_notice()
            if notice is None:
                break
            tag,fields=notice
            broker.abandon_unique(fields,self.reader.root/'shared-runtime')
            finish_manual(fields,self.reader.root/'shared-runtime')
            broker.ack(tag)
        now = time.monotonic()
        workspaces = list(self.reader.enabled_workspaces())
        live.update(workspace['id'] for workspace in workspaces)
        quiet = [workspace for workspace in workspaces if self._quiet(workspace,now)]
        retry = self._announce(broker,quiet)
        for index,workspace in enumerate(workspaces):
            if self.stop.is_set():
                return
            if workspace in quiet and workspace not in retry:
                continue
            broker.process_events()
            wid = workspace['id']
            # The first round is spread out so full passes do not all land on one tick.
            full = (wid,0,'full-pass')
            self.due[full] = now+(FULL_PASS_SECONDS if full in self.due else 1+index%FULL_PASS_SECONDS)-.5
            context = WorkspaceContext.from_record(workspace,self.legacy_paths,self.reader.root)
            with bind_workspace(context):
                if not config.db_path().is_file():
                    continue
                self.databases[wid] = (workspace['root'],config.db_path())
                try:
                    with db.session() as conn:
                        now = time.monotonic()
                        cleanup = (wid,0,'sourcing-retention')
                        if now >= self.due.get(cleanup,0):
                            self.due[cleanup] = now + LINK_CLEANUP_INTERVAL
                            expire_links(conn)
                        # Existing trigger switch; no DDL/schema migration.
                        storage.set_publishing(conn,True)
                        publish_outbox(conn,broker,wid)
                        accounts = db.list_accounts(conn,only_enabled=True)
                        enabled = set(storage.enabled_accounts(conn))
                        cfg = config.load()
                        def admit(kind,account_id):
                            try:
                                broker.enqueue_unique(kind,account_id,'reconcile',workspace_id=wid,
                                    coordination_root=self.reader.root/'shared-runtime',dirty_existing=False)
                                return True
                            except PendingCapacityError:
                                return False
                        from .state import ScheduleState
                        schedule=ScheduleState(runtime_root(context)/'schedule.json')
                        from .. import realtime_coverage
                        minutes=realtime_coverage.interval_minutes(conn,cfg)
                        if not cfg.watch.auto_check:
                            if schedule['next_due'] is not None:
                                schedule.update(next_due=None)
                        elif schedule['next_due'] is None:
                            schedule.update(next_due=time.time()+minutes*60)
                        elif time.time()>=schedule['next_due']:
                            if admit('scheduled-check',0):
                                schedule.update(next_due=time.time()+minutes*60)
                        elif (tightened:=realtime_coverage.tightened(schedule['next_due'],minutes))!=schedule['next_due']:
                            # A housekeeping wait shortens as soon as real-time stops covering an account.
                            schedule.update(next_due=tightened)
                        from ..calendar_queue import due
                        if cfg.is_llm_ready() and due(conn) and now>=self.due.get((wid,0,'calendar-analysis'),0):
                            if admit('calendar-analysis',0):
                                self.due[(wid,0,'calendar-analysis')]=now+30
                        from .live_inbox import SharedLiveInbox
                        demand=SharedLiveInbox(runtime_root(context)/'live-inbox.json')
                        if cfg.watch.auto_check and cfg.is_llm_ready() and demand.due() and now>=self.due.get((wid,0,'live-inbox'),0):
                            if admit('live-inbox',0):
                                self.due[(wid,0,'live-inbox')]=now+30
                        accounts=[account for account in accounts if account.id in enabled]
                        if accounts:
                            position=self.cursor.get(wid,0)%len(accounts)
                            accounts=accounts[position:]+accounts[:position]
                            self.cursor[wid]=(position+1)%len(accounts)
                        for account in accounts:
                            kinds=['mail']+(['calendar'] if account.provider=='outlook' else [])
                            if WorkspaceOperations(context,self.url)._pending_work(conn,account):
                                kinds.append('classify')
                            for kind in kinds:
                                key=(wid,account.id,kind)
                                if now>=self.due.get(key,0) and admit(kind,account.id):
                                    interval=30 if kind=='mail' and account.provider!='outlook' else 120
                                    if kind=='calendar' and _calendar_notifications_live(self.reader.root,wid,account.id):
                                        interval=CALENDAR_FALLBACK_SECONDS
                                    # Passes are seconds apart, so round to the nearest one, not the next.
                                    self.due[key]=now+interval-FULL_PASS_SECONDS/2
                except Exception as exc:
                    self.health.failed(exc)
                    log.warning('Workspace background coordination unavailable; retrying. workspace=%s error=%s raised_at=%s',wid,type(exc).__name__,_raised_at(exc))
        self.due={key:value for key,value in self.due.items() if key[0] in live}
        self.cursor={key:value for key,value in self.cursor.items() if key in live}
        self.databases={key:value for key,value in self.databases.items() if key in live}


COLLECTION_CONCURRENCY_ENV = 'OFFERPATH_COLLECTION_CONCURRENCY'


def collection_concurrency(environ=None):
    """Mailboxes one collection process reads at once (1-16, default 4).

    Collection mostly waits for the provider, so threads add speed without the
    memory of another process.
    """
    raw = (os.environ if environ is None else environ).get(COLLECTION_CONCURRENCY_ENV,'').strip()
    try:
        return min(16,max(1,int(raw))) if raw else 4
    except ValueError:
        log.warning('%s must be a whole number from 1 to 16; using 4.',COLLECTION_CONCURRENCY_ENV)
        return 4


class Delivery:
    """One claimed message; ``future`` stays None while it waits for its account."""
    def __init__(self, kind, tag, fields):
        self.kind,self.tag,self.fields,self.future = kind,tag,fields,None
        self.account = (fields['workspace_id'],fields['account_id'])


class Consumer:
    def __init__(self, reader, legacy_paths, url, lane):
        self.reader,self.legacy_paths,self.url = reader,legacy_paths,url
        self.kinds = ('mail','calendar') if lane=='collection' else ('classify','manual-check','manual-reclassify','scheduled-check','calendar-analysis','live-inbox')
        self.concurrency = collection_concurrency() if lane=='collection' else 1
        self.stop = threading.Event()
        self.jobs = []
        self.turn = 0  # which kind to ask for first, so a full queue of one kind cannot starve the others
        from .health_evidence import WorkerProgress
        self.health = WorkerProgress()

    @property
    def inflight(self):
        return any(job.future for job in self.jobs)

    def run(self):
        from .telemetry import start
        start()
        with ThreadPoolExecutor(max_workers=self.concurrency,thread_name_prefix='shared-operation') as executor:
            while not self.stop.is_set():
                broker = RabbitBroker(self.url)
                try:
                    while not self.stop.is_set() or self.inflight:
                        self._cycle(broker,executor)
                except Exception as exc:
                    self.health.failed(exc)
                    log.warning('Shared job transport unavailable; reconnecting. worker=%s error=%s raised_at=%s',
                                os.environ.get('OFFERPATH_WORKER_ID','unknown'), type(exc).__name__, _raised_at(exc))
                finally:
                    # The old connection can no longer settle these. Keep their
                    # operation locks until they end; the broker redelivers them.
                    for job in self.jobs:
                        if job.future:
                            self._settle(broker,job,disconnected=True)
                    self.jobs.clear()
                    self.health.finish()
                    with suppress(Exception):
                        broker.close()
                self.stop.wait(1)

    def _cycle(self, broker, executor):
        claimed = False
        if not self.stop.is_set():
            for turn in range(self.turn,self.turn+len(self.kinds)):
                kind = self.kinds[turn%len(self.kinds)]
                if self.stop.is_set() or len(self.jobs) >= self.concurrency:
                    break
                delivery = broker.claim(kind)
                self.health.poll()
                if delivery is None:
                    continue
                claimed = True
                self.turn = (turn+1)%len(self.kinds)
                job = Delivery(kind,*delivery)
                self.jobs.append(job)
                self._start(broker,executor,job)
        # Keep the connection heartbeat active during slow providers/models.
        if not claimed or len(self.jobs) >= self.concurrency:
            broker.process_events(0.1 if self.inflight else 0.2)
            self.health.poll()
        for job in [job for job in self.jobs if job.future and job.future.done()]:
            self.jobs.remove(job)
            try:
                self._settle(broker,job)
            finally:
                self.health.finish(job.fields['id'])
            for waiting in [item for item in self.jobs if item.future is None and not self.stop.is_set()]:
                self._start(broker,executor,waiting)

    def _start(self, broker, executor, job):
        """Run the job, unless another one for the same account is running here."""
        if any(other.future and other.account == job.account for other in self.jobs):
            return
        root,fields = self.reader.root/'shared-runtime',job.fields
        try:
            if superseded(fields,root):
                self.jobs.remove(job)
                broker.ack(job.tag)
                return
            # A claimed delivery proves the job exists; keep
            # reconciliation from republishing it as lost.
            touch_pending(fields,root)
        except (OSError,ValueError) as exc:
            log.warning('Pending job marker could not be refreshed; a duplicate may run later. workspace=%s kind=%s job_id=%s error=%s',
                        fields['workspace_id'],job.kind,fields['id'],type(exc).__name__)
        self.health.start(fields)
        from .telemetry import record
        record(root,fields['workspace_id'],job.kind,'started',fields['id'])
        job.future = executor.submit(execute_job,self.reader,self.legacy_paths,fields)

    def _settle(self, broker, job, disconnected=False):
        """Wait for the job and tell the broker how it ended."""
        from .telemetry import record
        tag,fields,kind = job.tag,job.fields,job.kind
        try:
            # Retain operation locks until completion even if
            # the old delivery can no longer be settled.
            job.future.result()
        except (AccountDisabled,PermissionError):
            if not disconnected:
                broker.abandon_unique(fields,self.reader.root/'shared-runtime')
                finish_manual(fields,self.reader.root/'shared-runtime')
                broker.ack(tag)
                record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'discarded',fields['id'])
        except RuntimeStateUnavailable:
            log.warning('Shared job status is unavailable: workspace=%s kind=%s; deferring until file access recovers.',fields['workspace_id'],kind)
            if not disconnected:
                broker.defer(tag,fields)
            record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'deferred_state',fields['id'])
        except (WorkDeferred,PendingCapacityError) as exc:
            if not disconnected:
                broker.defer(tag,fields)
            if str(exc) == 'Database busy':
                record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'deferred_busy',fields['id'])
        except Exception as exc:
            if db.is_busy_error(exc):
                if not disconnected:
                    broker.defer(tag,fields)
                record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'deferred_busy',fields['id'])
            elif _needs_reconnect(exc):
                # An expired sign-in fails the same way on every attempt: stop now and
                # leave the reason on the Accounts page instead of retrying five times.
                _note_needs_reconnect(fields['workspace_id'], fields['account_id'], kind)
                if not disconnected:
                    broker.abandon_unique(fields,self.reader.root/'shared-runtime')
                    finish_manual(fields,self.reader.root/'shared-runtime')
                    broker.ack(tag)
                    record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'needs_reconnect',fields['id'])
            elif _network_unreachable(exc):
                # No internet/DNS is not this job's fault: keep it queued and do not spend an attempt.
                _note_network_down(kind)
                if not disconnected:
                    broker.defer(tag,fields)
                    record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'deferred_offline',fields['id'])
            else:
                # The message itself may hold provider responses or credentials, so only
                # the error type and where it was raised are logged.
                log.warning('Shared operation failed: workspace=%s account=%s kind=%s attempt=%s error=%s job_id=%s worker=%s raised_at=%s',
                    fields['workspace_id'], fields['account_id'], kind, fields['attempt']+1, type(exc).__name__,fields['id'], os.environ.get('OFFERPATH_WORKER_ID','unknown'),
                    _raised_at(exc))
                if not disconnected:
                    broker.fail(tag,fields)
                    from .health_evidence import failure
                    record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'retry_or_failed',fields['id'],
                           evidence={**failure(exc),'source_location':_raised_at(exc),'attempt':fields['attempt']+1})
                    if fields['attempt']+1>=5:
                        broker.abandon_unique(fields,self.reader.root/'shared-runtime')
                        finish_manual(fields,self.reader.root/'shared-runtime')
        else:
            if not disconnected:
                broker.complete_unique(fields,self.reader.root/'shared-runtime')
                broker.ack(tag)
                record(self.reader.root/'shared-runtime',fields['workspace_id'],kind,'completed',fields['id'])


def job_readiness(threads,consumer,coordinator,hang_seconds):
    """Status code and body for the job worker's readiness probe."""
    if not threads or not all(thread.is_alive() for thread in threads):
        return 503,{'ready':False,'reason':'thread_stopped'}
    evidence=job_health(consumer,coordinator)
    hung=consumer.health.hung(hang_seconds)
    if hung:
        log.warning('Shared job worker is hung; failing readiness so it is replaced. worker=%s reason=%s workspace=%s kind=%s job_id=%s ceiling=%ss',
                    os.environ.get('OFFERPATH_WORKER_ID','unknown'),hung,evidence.get('workspace'),evidence.get('kind'),evidence.get('job_id'),hang_seconds)
        return 503,{**evidence,'ready':False,'status':'unavailable','reason':hung}
    return 200,{'ready':True,'inflight':consumer.inflight,**evidence}


def job_health(consumer,coordinator=None):
    evidence=consumer.health.snapshot()
    if coordinator:
        evidence['dependencies']={
            'coordinator':{**coordinator.health.snapshot(),'scope':'coordinator_progress'},
            'subscriptions':{**coordinator.subscription_health.snapshot(),'scope':'subscription_progress'}}
    return evidence


def main():
    import argparse
    import secrets
    import uvicorn
    from .. import process_diagnostics
    process_diagnostics.configure_process('shared-job')
    from contextlib import asynccontextmanager
    from fastapi import FastAPI,Request,HTTPException,Response
    from fastapi.responses import JSONResponse
    from .control import ControlReader
    parser=argparse.ArgumentParser()
    parser.add_argument('--port',type=int,required=True)
    parser.add_argument('--lane',choices=('collection','model'),required=True)
    args=parser.parse_args()
    original=Path(os.environ['OFFERPATH_LEGACY_CONFIG_PATH'])
    legacy=(original,Path(os.environ['OFFERPATH_LEGACY_DB_PATH']),original.parent/'web-auth.json')
    reader=ControlReader(Path(os.environ['OFFERPATH_CONTROL_ROOT']),legacy)
    consumer=Consumer(reader,legacy,os.environ['AMQP_URL'],args.lane)
    coordinator=Coordinator(reader,legacy,os.environ['AMQP_URL']) if os.environ.get('OFFERPATH_COORDINATOR')=='1' else None
    threads=[]
    @asynccontextmanager
    async def lifespan(app):
        nonlocal threads
        threads=[threading.Thread(target=consumer.run,daemon=True)]
        if coordinator:
            threads.append(threading.Thread(target=coordinator.run,daemon=True))
        for thread in threads:
            thread.start()
        yield
        consumer.stop.set()
        if coordinator:
            coordinator.stop.set()
        # Drain instead of terminating active admin operations.
        import asyncio
        for thread in threads:
            await asyncio.to_thread(thread.join)
    app=FastAPI(lifespan=lifespan)
    worker_token = os.environ['OFFERPATH_WORKER_TOKEN'].encode()

    def authenticate_worker(request):
        if not secrets.compare_digest(request.headers.get('x-offerpath-worker','').encode(), worker_token):
            raise HTTPException(403)

    from .health_evidence import hang_ceiling
    hang_seconds=hang_ceiling()
    log.info('Hung-job recovery: %s.', f'replace after {hang_seconds:g}s without progress' if hang_seconds else 'off (report only)')

    @app.get('/_internal/ready')
    def ready(request:Request):
        authenticate_worker(request)
        status,body = job_readiness(threads,consumer,coordinator,hang_seconds)
        if status != 200:
            return JSONResponse(body,status_code=status)
        from .telemetry import health_snapshot
        return {**body, **health_snapshot()}
    from ..workspace_workers import InstanceLock
    from .lifecycle import supervise
    from ..web.server import GracefulServer, ClosingSafeH11Protocol
    server=GracefulServer(uvicorn.Config(app,host='127.0.0.1',port=args.port,access_log=False,http=ClosingSafeH11Protocol))
    def stop_accepting():
        consumer.stop.set()
        if coordinator:
            coordinator.stop.set()

    @app.post('/_internal/drain', status_code=204)
    async def drain(request: Request):
        authenticate_worker(request)
        stop_accepting()
        server.should_exit = True
        return Response(status_code=204)

    process_lock=reader.root/'shared-runtime'/'processes'/f"{os.environ['OFFERPATH_WORKER_ID']}.lock"
    process_lock.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    with InstanceLock(process_lock):
        stop_watch=supervise(server,stop_accepting)
        try:
            server.run()
        finally:
            stop_watch()


if __name__=='__main__':
    main()
