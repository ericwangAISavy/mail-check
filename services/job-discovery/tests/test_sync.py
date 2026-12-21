import asyncio
import random
import time

import httpx
import pytest

from job_discovery import repository as repo
from job_discovery.providers import Posting, ProviderError, Snapshot
from job_discovery.sync import (ProviderRateLimiter, apply_snapshot, claim_due_boards, failure_backoff, record_failure,
                                release_lease, sync_board)
from job_discovery.worker import run_worker

from .conftest import ADMIN


def posting(pid, title="Engineer", **extra):
    return Posting(external_id=str(pid), title=title, company="Acme", job_url=f"https://x/{pid}", apply_url=f"https://x/{pid}", **extra)


def add_board(conn, now=1000.0):
    repo.add_board(conn, ADMIN, url="https://boards.greenhouse.io/acme", now=now)
    return conn.execute("SELECT id FROM boards").fetchone()[0]


def claim(conn, settings, now, worker="w1"):
    boards = claim_due_boards(conn, worker, now, 1, settings)
    assert boards, "board should be due"
    return boards[0]


def sync(conn, settings, postings, now, complete=True, worker="w1"):
    conn.execute("UPDATE boards SET next_sync_at=?", (now,))
    board = claim(conn, settings, now, worker)
    return apply_snapshot(conn, board, worker, Snapshot(postings, complete), now, settings, rng=random.Random(1))


def job(conn, pid):
    return conn.execute("SELECT * FROM jobs WHERE external_id=?", (str(pid),)).fetchone()


def test_full_lifecycle(conn, settings):
    add_board(conn)
    first = sync(conn, settings, [posting(1), posting(2)], 1000)
    assert (first.inserted, first.complete) == (2, True)
    assert job(conn, 1)["initial_import"] == 1  # first sync: not "new"

    second = sync(conn, settings, [posting(1), posting(2), posting(3)], 2000)
    assert (second.inserted, second.unchanged) == (1, 2)
    assert job(conn, 3)["initial_import"] == 0 and job(conn, 3)["first_seen_at"] == 2000
    # unchanged rows are not rewritten: only last_seen_at moves
    assert job(conn, 1)["updated_at"] == 1000 and job(conn, 1)["last_seen_at"] == 2000

    changed = sync(conn, settings, [posting(1, title="Senior Engineer"), posting(2), posting(3)], 3000)
    assert changed.updated == 1 and job(conn, 1)["title"] == "Senior Engineer"

    # job 2 missing once from a complete snapshot: still open
    miss1 = sync(conn, settings, [posting(1, title="Senior Engineer"), posting(3)], 4000)
    assert miss1.closed == 0 and job(conn, 2)["status"] == "open" and job(conn, 2)["missing_count"] == 1
    # an incomplete snapshot never counts toward closing
    sync(conn, settings, [posting(1, title="Senior Engineer"), posting(3)], 5000, complete=False)
    assert job(conn, 2)["status"] == "open" and job(conn, 2)["missing_count"] == 1
    # second complete miss closes it
    miss2 = sync(conn, settings, [posting(1, title="Senior Engineer"), posting(3)], 6000)
    assert miss2.closed == 1 and job(conn, 2)["status"] == "closed" and job(conn, 2)["closed_at"] == 6000

    back = sync(conn, settings, [posting(1, title="Senior Engineer"), posting(2), posting(3)], 7000)
    reopened = job(conn, 2)
    assert back.reopened == 1 and reopened["status"] == "open" and reopened["reopened_at"] == 7000
    assert reopened["first_seen_at"] == 1000 and reopened["closed_at"] is None
    runs = conn.execute("SELECT COUNT(*) FROM sync_runs").fetchone()[0]
    assert runs == 7


def test_suspicious_empty_snapshot_does_not_close(conn, settings):
    add_board(conn)
    sync(conn, settings, [posting(i) for i in range(5)], 1000)
    for now in (2000, 3000, 4000):
        stats = sync(conn, settings, [], now)
        assert not stats.complete and stats.closed == 0
    assert conn.execute("SELECT COUNT(*) FROM jobs WHERE status='open'").fetchone()[0] == 5


def test_leases_prevent_overlap_and_fence_results(conn, settings):
    add_board(conn)
    board = claim(conn, settings, 1000, "w1")
    assert claim_due_boards(conn, "w2", 1001, 5, settings) == []
    # lease expires: w2 may take over, and w1's late results are discarded
    taken = claim_due_boards(conn, "w2", 1000 + settings.lease_seconds + 1, 5, settings)
    assert len(taken) == 1
    late = apply_snapshot(conn, board, "w1", Snapshot([posting(1)], True), 1000 + settings.lease_seconds + 2, settings)
    assert late.outcome == "lease_lost"
    assert conn.execute("SELECT COUNT(*) FROM jobs").fetchone()[0] == 0
    release_lease(conn, board["id"], "w2")
    assert conn.execute("SELECT lease_owner FROM boards").fetchone()[0] is None


def test_failure_backoff_retry_after_and_invalid_boards(conn, settings):
    add_board(conn)
    board = claim(conn, settings, 1000)
    record_failure(conn, board, "w1", ProviderError("HTTP 503", status=503), 1000, settings)
    row = conn.execute("SELECT * FROM boards").fetchone()
    assert row["consecutive_failures"] == 1 and row["next_sync_at"] == pytest.approx(1000 + 900)
    assert failure_backoff(3, settings) == 3600 and failure_backoff(30, settings) == settings.max_backoff

    conn.execute("UPDATE boards SET next_sync_at=0")
    board = claim(conn, settings, 3000)
    record_failure(conn, board, "w1", ProviderError("HTTP 429", status=429, retry_after=7200), 3000, settings)
    row = conn.execute("SELECT * FROM boards").fetchone()
    assert row["next_sync_at"] >= 3000 + 7200
    assert conn.execute("SELECT blocked_until FROM provider_limits WHERE provider='greenhouse'").fetchone()[0] == 3000 + 7200
    conn.execute("UPDATE boards SET next_sync_at=0")
    assert claim_due_boards(conn, "w1", 4000, 1, settings) == []  # provider still blocked

    conn.execute("DELETE FROM provider_limits")
    for now in (20000, 30000, 40000):
        conn.execute("UPDATE boards SET next_sync_at=0")
        board = claim(conn, settings, now)
        record_failure(conn, board, "w1", ProviderError("not found", status=404, not_found=True), now, settings)
    assert conn.execute("SELECT status FROM boards").fetchone()[0] == "invalid"
    assert claim_due_boards(conn, "w1", 50000, 1, settings) == []


def test_adaptive_interval_grows_for_quiet_boards(conn, settings):
    add_board(conn)
    sync(conn, settings, [posting(1)], 1000)
    quiet = conn.execute("SELECT interval_seconds FROM boards").fetchone()[0]
    sync(conn, settings, [posting(i) for i in range(1, 15)], 2000)
    busy = conn.execute("SELECT interval_seconds FROM boards").fetchone()[0]
    assert busy == 15 * 60 and quiet > busy
    sync(conn, settings, [posting(i) for i in range(1, 15)], 2000 + 40 * 86400)
    dormant = conn.execute("SELECT interval_seconds FROM boards").fetchone()[0]
    assert dormant == 12 * 3600


def test_removed_boards_are_not_synced(conn, settings):
    board_pk = add_board(conn)
    repo.remove_board(conn, ADMIN, board_pk)
    assert claim_due_boards(conn, "w1", 5000, 1, settings) == []


def test_rate_limiter_spaces_requests():
    clock = [0.0]
    slept = []

    async def fake_sleep(seconds):
        slept.append(seconds)
        clock[0] += seconds
    limiter = ProviderRateLimiter(1.0, clock=lambda: clock[0])

    async def go(monkey_sleep):
        import job_discovery.sync as sync_module
        original = sync_module.asyncio.sleep
        sync_module.asyncio.sleep = monkey_sleep
        try:
            for _ in range(3):
                await limiter.wait("greenhouse")
            await limiter.wait("ashby")
        finally:
            sync_module.asyncio.sleep = original
    asyncio.run(go(fake_sleep))
    assert slept == [1.0, 1.0]


def test_worker_syncs_due_boards_end_to_end(conn, settings):
    add_board(conn, now=0)
    calls = []

    def handler(request):
        calls.append(str(request.url))
        return httpx.Response(200, json={"jobs": [{"id": 7, "title": "Platform Engineer", "location": {"name": "Remote"},
                                                   "absolute_url": "https://boards.greenhouse.io/acme/jobs/7", "content": ""}],
                                         "meta": {"total": 1}})

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await run_worker(settings, once=True, client=client)
    assert asyncio.run(go()) == 1
    assert calls == ["https://boards-api.greenhouse.io/v1/boards/acme/jobs?content=true"]
    row = conn.execute("SELECT * FROM boards").fetchone()
    assert row["last_success_at"] and row["lease_owner"] is None and row["open_jobs"] == 1


def test_sync_board_records_network_errors(conn, settings):
    add_board(conn, now=0)
    board = claim(conn, settings, time.time())  # sync_board stamps results with the real clock

    def handler(request):
        raise httpx.ConnectTimeout("boom")

    async def go():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await sync_board(conn, client, board, "w1", settings, ProviderRateLimiter(0))
    stats = asyncio.run(go())
    assert stats.outcome == "error"
    row = conn.execute("SELECT * FROM boards").fetchone()
    assert row["consecutive_failures"] == 1 and "ConnectTimeout" in row["last_error"]
