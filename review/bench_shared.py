"""Reproducible local benchmark for the shared-worker hot paths.

No live RabbitMQ is needed. The pika module is replaced by the same kind of channel double
that tests/test_shared_broker.py uses. Each channel RPC sleeps for --rtt-ms to model a
broker round trip. Marker files, OS locks, fsyncs and JSON are real and run on the
local disk.

Run with:
    .venv/Scripts/python.exe -I review/bench_shared.py [--rtt-ms 0.5] [--jobs 200] [--workspaces 4]

Reports:
  * channel RPCs per short-lived enqueue (gateway webhook, manual submit, in-job follow-up)
  * latency p50/p95/p99 of short-lived enqueue at the modelled RTT
  * enqueue_unique → complete_unique cycle cost (disk, locks, fsync), N workspaces × M jobs
  * envelope validate + serialize CPU cost
"""
import argparse
import json
import os
import statistics
import sys
import tempfile
import time
import types
import uuid
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))


class Channel:
    def __init__(self, rtt):
        self.rtt, self.calls = rtt, 0

    def __getattr__(self, name):
        def call(*args, **kwargs):
            self.calls += 1
            if self.rtt:
                time.sleep(self.rtt)
            if name == 'basic_get':
                return (None, None, None)
            return True
        return call


def install_fake_pika(rtt, channels):
    def connect(params):
        channel = Channel(rtt)
        channels.append(channel)
        if rtt:
            time.sleep(rtt * 3)  # TCP + AMQP connection handshake: ~3 round trips
        return types.SimpleNamespace(channel=lambda: channel, close=lambda: None,
                                     process_data_events=lambda **kw: None, is_open=True)
    sys.modules['pika'] = types.SimpleNamespace(
        URLParameters=lambda url: types.SimpleNamespace(),
        BlockingConnection=connect,
        BasicProperties=lambda **kw: types.SimpleNamespace(**kw))


def pct(values, q):
    values = sorted(values)
    return values[min(len(values) - 1, int(round(q / 100 * (len(values) - 1))))]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--rtt-ms', type=float, default=0.5)
    parser.add_argument('--jobs', type=int, default=200)
    parser.add_argument('--workspaces', type=int, default=4)
    args = parser.parse_args()
    rtt = args.rtt_ms / 1000
    channels = []
    install_fake_pika(rtt, channels)
    from mailcheck.shared import broker as broker_module
    from mailcheck.shared.broker import RabbitBroker, validate_envelope
    reset = getattr(broker_module, '_reset_topology_cache', None)
    if reset:
        reset()

    results = {}

    # 1. Short-lived enqueue (one connection per call), as gateway/dispatch/AccountBroker do.
    latencies = []
    for _ in range(args.jobs):
        before = len(channels)
        started = time.perf_counter()
        b = RabbitBroker('amqp://bench', 'legacy')
        b.enqueue('mail', 1)
        b.close()
        latencies.append((time.perf_counter() - started) * 1000)
        assert len(channels) == before + 1
    rpcs = [c.calls for c in channels[-args.jobs:]]
    results['short_lived_enqueue'] = dict(
        rpcs_first=rpcs[0], rpcs_steady=statistics.median(rpcs[1:]) if len(rpcs) > 1 else rpcs[0],
        p50_ms=round(pct(latencies, 50), 2), p95_ms=round(pct(latencies, 95), 2),
        p99_ms=round(pct(latencies, 99), 2), throughput_per_s=round(1000 / statistics.mean(latencies), 1))

    # 2. Dedup marker cycle on real disk: enqueue_unique + complete_unique, N workspaces x M jobs.
    with tempfile.TemporaryDirectory(prefix='offerpath-bench-') as tmp:
        root = Path(tmp)
        workspaces = [uuid.uuid4().hex for _ in range(args.workspaces)]
        long_lived = RabbitBroker('amqp://bench')
        cycle = []
        started_all = time.perf_counter()
        per_ws = max(1, args.jobs // len(workspaces))
        for index in range(per_ws):
            for wid in workspaces:
                started = time.perf_counter()
                job = long_lived.enqueue_unique('mail', 1 + index % 8, 'reconcile', workspace_id=wid,
                                                coordination_root=root, dirty_existing=False)
                fields = dict(version=1, id=job, workspace_id=wid, account_id=1 + index % 8, kind='mail',
                              reason='reconcile', attempt=0, payload={}, dispatch_id=None)
                long_lived.complete_unique(fields, root)
                cycle.append((time.perf_counter() - started) * 1000)
        elapsed = time.perf_counter() - started_all
        results['marker_cycle'] = dict(cycles=len(cycle), p50_ms=round(pct(cycle, 50), 2),
                                       p95_ms=round(pct(cycle, 95), 2), p99_ms=round(pct(cycle, 99), 2),
                                       throughput_per_s=round(len(cycle) / elapsed, 1))

    # 3. Envelope validate + serialize CPU cost (no I/O).
    fields = dict(version=1, id=str(uuid.uuid4()), workspace_id='legacy', account_id=1, kind='mail',
                  reason='reconcile', attempt=0, payload={}, dispatch_id=None)
    n = 20000
    started = time.perf_counter()
    for _ in range(n):
        validate_envelope(fields)
        json.dumps(fields, separators=(',', ':'), allow_nan=False).encode()
    results['envelope_us'] = round((time.perf_counter() - started) / n * 1e6, 2)

    print(json.dumps(dict(rtt_ms=args.rtt_ms, jobs=args.jobs, workspaces=args.workspaces,
                          python=sys.version.split()[0], platform=sys.platform, **results), indent=2))


if __name__ == '__main__':
    main()
