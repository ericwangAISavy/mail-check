import time
import sqlite3
import uuid

import pytest

from mailcheck.realtime.runtime import WorkDeferred
from mailcheck.shared.broker import PendingCapacityError
from mailcheck.shared.runtime import Consumer
from mailcheck.shared.state import RuntimeStateUnavailable


def test_transport_closes_before_reconnect_backoff(tmp_path, monkeypatch):
    from types import SimpleNamespace
    from mailcheck.shared import runtime

    consumer = Consumer(SimpleNamespace(root=tmp_path), (), 'amqp://test', 'collection')
    events = []

    class Broker:
        def claim(self, kind):
            raise ConnectionError('broker disconnected')

        def close(self):
            events.append('close')

    def backoff(timeout):
        events.append('backoff')
        consumer.stop.set()

    monkeypatch.setattr(runtime, 'RabbitBroker', lambda url: Broker())
    monkeypatch.setattr(consumer.stop, 'wait', backoff)
    consumer.run()
    assert events == ['close', 'backoff']


@pytest.mark.parametrize('failure',[WorkDeferred('busy'),PendingCapacityError('full'),sqlite3.OperationalError('database is locked'),RuntimeStateUnavailable('status unavailable')])
def test_admission_wait_does_not_consume_business_retry_budget(tmp_path,monkeypatch,failure):
    from types import SimpleNamespace
    from mailcheck.shared import runtime
    fields=dict(version=1,id=str(uuid.uuid4()),workspace_id='legacy',account_id=1,
                kind='mail',reason='reconcile',attempt=4,payload={},dispatch_id=None)
    consumer=Consumer(SimpleNamespace(root=tmp_path),(),'amqp://test','collection')
    calls=[]
    class Broker:
        def claim(self,kind):return 7,fields
        def process_events(self,limit):time.sleep(.001)
        def defer(self,tag,body):calls.append(('defer',tag,body['attempt']));consumer.stop.set()
        def fail(self,tag,body):calls.append(('fail',tag,body['attempt']));consumer.stop.set()
        def close(self):pass
    monkeypatch.setattr(runtime,'RabbitBroker',lambda *args:Broker())
    def execute(*args):raise failure
    monkeypatch.setattr(runtime,'execute_job',execute)
    consumer.run()
    assert calls==[('defer',7,4)]


def test_collection_failure_logs_workspace_and_account_without_private_error_text(tmp_path,monkeypatch,caplog):
    from types import SimpleNamespace
    from mailcheck.shared import runtime
    from mailcheck.sources.base import SourceError
    fields=dict(version=1,id=str(uuid.uuid4()),workspace_id='legacy',account_id=1,
                kind='mail',reason='reconcile',attempt=0,payload={},dispatch_id=None)
    consumer=Consumer(SimpleNamespace(root=tmp_path),(),'amqp://test','collection')
    failed=[]
    class Broker:
        def claim(self,kind):return 7,fields
        def process_events(self,limit):time.sleep(.001)
        def fail(self,tag,body):failed.append(tag);consumer.stop.set()
        def close(self):pass
    monkeypatch.setattr(runtime,'RabbitBroker',lambda *args:Broker())
    def execute(*args):raise SourceError('private provider response and credentials')
    monkeypatch.setattr(runtime,'execute_job',execute)
    consumer.run()
    assert failed==[7]
    assert 'workspace=legacy account=1 kind=mail attempt=1 error=SourceError' in caplog.text
    assert 'private provider response' not in caplog.text
    assert 'raised_at=test_shared_consumer.py:' in caplog.text and 'in execute' in caplog.text


def test_offline_failures_are_deferred_without_spending_an_attempt(tmp_path,monkeypatch,caplog):
    import socket
    from types import SimpleNamespace
    from mailcheck.shared import runtime
    from mailcheck.sources.base import SourceError
    fields=dict(version=1,id=str(uuid.uuid4()),workspace_id='legacy',account_id=1,
                kind='mail',reason='reconcile',attempt=2,payload={},dispatch_id=None)
    consumer=Consumer(SimpleNamespace(root=tmp_path),(),'amqp://test','collection')
    calls=[]
    class Broker:
        def claim(self,kind):return 7,fields
        def process_events(self,limit):time.sleep(.001)
        def fail(self,tag,body):calls.append('fail');consumer.stop.set()
        def defer(self,tag,body):calls.append('defer');consumer.stop.set()
        def abandon_unique(self,*args):calls.append('abandon')
        def close(self):pass
    monkeypatch.setattr(runtime,'RabbitBroker',lambda *args:Broker())
    def execute(*args):
        try:raise socket.gaierror(11001,'getaddrinfo failed')
        except OSError as exc:raise SourceError('Could not connect') from exc
    monkeypatch.setattr(runtime,'execute_job',execute)
    consumer.run()
    assert calls==['defer']
    assert 'Network unreachable' in caplog.text and 'Shared operation failed' not in caplog.text
    assert runtime._network_unreachable(ValueError('bad password')) is False


def test_expired_sign_in_stops_without_retrying_and_logs_once(tmp_path,monkeypatch,caplog):
    from types import SimpleNamespace
    from mailcheck.outlook_auth import ReconnectRequired
    from mailcheck.shared import runtime
    from mailcheck.sources.base import SourceError
    runtime._reconnect_notes.clear()
    calls=[]
    def run_once():
        fields=dict(version=1,id=str(uuid.uuid4()),workspace_id='legacy',account_id=17,
                    kind='mail',reason='reconcile',attempt=0,payload={},dispatch_id=None)
        consumer=Consumer(SimpleNamespace(root=tmp_path),(),'amqp://test','collection')
        class Broker:
            def claim(self,kind):return 7,fields
            def process_events(self,limit):time.sleep(.001)
            def fail(self,tag,body):calls.append('fail');consumer.stop.set()
            def defer(self,tag,body):calls.append('defer');consumer.stop.set()
            def ack(self,tag):calls.append('ack');consumer.stop.set()
            def abandon_unique(self,*args):calls.append('abandon')
            def close(self):pass
        monkeypatch.setattr(runtime,'RabbitBroker',lambda *args:Broker())
        consumer.run()
    def execute(*args):
        try:raise ReconnectRequired('expired')
        except ReconnectRequired as exc:raise SourceError('expired') from exc
    monkeypatch.setattr(runtime,'execute_job',execute)
    run_once();run_once()
    assert calls==['abandon','ack','abandon','ack']
    assert caplog.text.count('Account needs reconnecting; mail work stops') == 1
    assert 'Shared operation failed' not in caplog.text


def test_calendar_sign_in_failure_is_typed_for_the_worker():
    from mailcheck.realtime.runtime import NeedsReconnect
    from mailcheck.shared import runtime
    assert runtime._needs_reconnect(NeedsReconnect('expired'))
    assert not runtime._needs_reconnect(RuntimeError('Calendar collection unavailable; retrying.'))


def test_consumer_refreshes_marker_when_it_claims_a_job(tmp_path,monkeypatch):
    """F-01: claiming proves the job still exists, so reconciliation must not republish it."""
    import json
    from types import SimpleNamespace
    from mailcheck.shared import runtime
    from mailcheck.shared.broker import STALE_MARKER_SECONDS
    job=str(uuid.uuid4())
    fields=dict(version=1,id=job,workspace_id='legacy',account_id=1,
                kind='mail',reason='reconcile',attempt=0,payload={},dispatch_id=None)
    marker=tmp_path/'shared-runtime'/'legacy'/'pending'/'mail-1.json'
    marker.parent.mkdir(parents=True)
    old=time.time()-STALE_MARKER_SECONDS-60
    marker.write_text(json.dumps(dict(id=job,dirty=False,confirmed=True,timestamp=old)))
    consumer=Consumer(SimpleNamespace(root=tmp_path),(),'amqp://test','collection')
    seen=[]
    class Broker:
        def claim(self,kind):return (7,fields) if kind=='mail' and not seen else None
        def process_events(self,limit=0):time.sleep(.001)
        def complete_unique(self,body,root):pass
        def ack(self,tag):seen.append(tag);consumer.stop.set()
        def close(self):pass
    def execute(*args):
        seen.append(json.loads(marker.read_text())['timestamp'])
    monkeypatch.setattr(runtime,'RabbitBroker',lambda *args:Broker())
    monkeypatch.setattr(runtime,'execute_job',execute)
    consumer.run()
    assert seen[-1]==7
    assert seen[0]>old+STALE_MARKER_SECONDS
