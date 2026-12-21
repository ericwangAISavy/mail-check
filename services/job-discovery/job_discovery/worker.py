"""Worker / scheduler process: python -m job_discovery.worker

Claims due boards with durable leases, syncs them with bounded concurrency and per-provider rate
limits, and writes a heartbeat the API reports in /health/ready. Several workers may run at once:
leases keep them from syncing the same board.
"""

from __future__ import annotations

import argparse
import asyncio
import logging
import os
import secrets
import socket
import time

import httpx

from .config import Settings, load_settings
from .db import open_database
from .sync import ProviderRateLimiter, claim_due_boards, sync_board

log = logging.getLogger("job_discovery.worker")


def worker_identity() -> str:
    return f"{socket.gethostname()}-{os.getpid()}-{secrets.token_hex(3)}"


def make_client(settings: Settings) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        timeout=httpx.Timeout(settings.request_timeout),
        follow_redirects=False,
        headers={"User-Agent": settings.user_agent},
        limits=httpx.Limits(max_connections=settings.max_concurrency, max_keepalive_connections=settings.max_concurrency),
    )


async def run_worker(settings: Settings, *, once: bool = False, stop: asyncio.Event | None = None, client=None) -> int:
    conn = open_database(settings.database_path)
    worker_id = worker_identity()
    started = time.time()
    stop = stop or asyncio.Event()
    limiter = ProviderRateLimiter(settings.provider_min_interval)
    running: set[asyncio.Task] = set()
    synced = 0
    owns_client = client is None
    client = client or make_client(settings)
    log.info("Job Discovery worker %s started (concurrency %d).", worker_id, settings.max_concurrency)
    try:
        while not stop.is_set():
            now = time.time()
            conn.execute(
                "INSERT INTO worker_heartbeats(worker_id, beat_at, started_at) VALUES(?,?,?) "
                "ON CONFLICT(worker_id) DO UPDATE SET beat_at=excluded.beat_at", (worker_id, now, started))
            conn.execute("DELETE FROM worker_heartbeats WHERE beat_at<?", (now - 86400,))
            free = settings.max_concurrency - len(running)
            claimed = claim_due_boards(conn, worker_id, now, free, settings)
            for board in claimed:
                task = asyncio.create_task(sync_board(conn, client, board, worker_id, settings, limiter))
                running.add(task)
                task.add_done_callback(running.discard)
                synced += 1
            if once:
                # Drain: keep claiming until no board is due, then wait for the rest to finish.
                if running:
                    await asyncio.wait(running, return_when=asyncio.FIRST_COMPLETED)
                    continue
                if not claimed:
                    break
                continue
            try:
                await asyncio.wait_for(stop.wait(), timeout=settings.tick_seconds)
            except asyncio.TimeoutError:
                pass
    finally:
        if running:
            await asyncio.gather(*running, return_exceptions=True)
        conn.execute("DELETE FROM worker_heartbeats WHERE worker_id=?", (worker_id,))
        if owns_client:
            await client.aclose()
        conn.close()
    return synced


def main() -> None:
    parser = argparse.ArgumentParser(description="OfferPath Job Discovery worker")
    parser.add_argument("--once", action="store_true", help="Sync the boards that are due now, then exit.")
    args = parser.parse_args()
    logging.basicConfig(level=os.environ.get("DISCOVERY_LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    settings = load_settings()
    try:
        asyncio.run(run_worker(settings, once=args.once))
    except KeyboardInterrupt:
        log.info("Worker stopped.")


if __name__ == "__main__":
    main()
