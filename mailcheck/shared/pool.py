"""A fixed number of API processes shared by all authenticated workspaces."""
from __future__ import annotations

import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import logging
import os
import secrets
import signal
import socket
import subprocess
import sys
import time

import httpx

from ..workspace_workers import Worker, WorkerPool, _log_size
from .health_evidence import hang_ceiling

# A job worker that failed three health probes is not expected to finish its
# operation; give it a short chance to exit cleanly before it is killed.
HUNG_DRAIN_GRACE_SECONDS = 30


class SharedPool(WorkerPool):
    def __init__(self, store, gateway_url, legacy_paths, size=2, job_size=2, amqp_url=None, model_size=2):
        if not isinstance(size, int) or not 1 <= size <= 64:
            raise ValueError('Choose 1–64 shared API processes.')
        if not isinstance(job_size, int) or not 1 <= job_size <= 64:
            raise ValueError('Choose 1–64 collection processes.')
        if not isinstance(model_size, int) or not 1 <= model_size <= 64:
            raise ValueError('Choose 1–64 model processes.')
        super().__init__(store, gateway_url, legacy_paths)
        self.size = size
        self.amqp_url = amqp_url or os.environ.get('AMQP_URL')
        self.assignments = {}
        self.job_slots = ([f'shared-job-collection-{i}' for i in range(job_size)] + [f'shared-job-model-{i}' for i in range(model_size)]) if self.amqp_url else []
        self._slots = {f'shared-api-{i}' for i in range(size)} | set(self.job_slots)
        # None keeps the original unbounded drain; see health_evidence.hang_ceiling.
        self.job_drain_seconds = hang_ceiling()

    def slot(self, wid):
        index = int.from_bytes(hashlib.sha256(wid.encode()).digest(), 'big') % self.size
        return f'shared-api-{index}'

    def ensure(self, workspace):
        wid = workspace['id']
        # Slot IDs deliberately replace workspace IDs below, so preserve the
        # original rollback-archive gate explicitly before any shared startup.
        self._backup()
        with self._lock:
            if self.closing or wid in self.stopped:
                raise RuntimeError('Workspace is suspended or shutting down.')
            slot = self.slot(wid)
            preferred = self.workers.get(slot)
            if not preferred or preferred.process.poll() is not None or not preferred.ready or getattr(preferred,"health_failures",0):
                for candidate in sorted(self._slots - set(self.job_slots)):
                    worker = self.workers.get(candidate)
                    if worker and worker.ready and worker.process.poll() is None and not getattr(worker,"health_failures",0):
                        slot = candidate
                        break
            self.assignments[wid] = slot
        worker = super().ensure({'id': slot})
        with self._lock:
            if self.closing or wid in self.stopped:
                raise RuntimeError('Workspace is suspended or shutting down.')
        return worker

    def _spawn(self, workspace):
        slot = workspace['id']
        recent = [at for at in self.failures.get(slot, []) if at > time.time()-300]
        if len(recent) >= 3:
            raise RuntimeError('Shared API restart limit reached. Retry later.')
        if recent and time.time()-recent[-1] < min(60, 10*2**(len(recent)-1)):
            raise RuntimeError('Shared API restart is waiting for recovery.')
        with socket.socket() as sock:
            sock.bind(('127.0.0.1', 0))
            port = sock.getsockname()[1]
        token = secrets.token_urlsafe(48)
        lane = ('collection' if slot.startswith('shared-job-collection-') else 'model') if slot in self.job_slots else None
        env = os.environ.copy()
        for key in ('OFFERPATH_WORKSPACE_ROOT', 'OFFERPATH_WORKSPACE_ID', 'OFFERPATH_SHARED_CONFIG_PATH', 'OFFERPATH_WORKER_LOCK'):
            env.pop(key, None)
        env.update(OFFERPATH_CONTROL_ROOT=str(self.store.root),
                   OFFERPATH_LEGACY_CONFIG_PATH=str(self.legacy_paths[0]),
                   OFFERPATH_LEGACY_DB_PATH=str(self.legacy_paths[1]),
                   OFFERPATH_WORKER_TOKEN=token, OFFERPATH_WORKER_ID=slot,
                   OFFERPATH_GATEWAY_URL=self.gateway_url,
                   OFFERPATH_REALTIME_REGISTRY=str(self.store.root/'realtime.db'))
        env['OFFERPATH_WORKER_MODE'] = 'shared'
        if self.amqp_url:
            env['AMQP_URL'] = self.amqp_url
        if lane:
            env['OFFERPATH_JOB_LANE'] = lane
            if slot == 'shared-job-collection-0':
                env['OFFERPATH_COORDINATOR'] = '1'
            else:
                env.pop('OFFERPATH_COORDINATOR', None)
        else:
            env.pop('OFFERPATH_JOB_LANE', None)
            env.pop('OFFERPATH_COORDINATOR', None)
        from ..maintenance import lock_path
        env['OFFERPATH_MAINTENANCE_LOCK'] = str(lock_path(self.legacy_paths[0]))
        logs = self.store.root/'logs'
        logs.mkdir(mode=0o700, exist_ok=True)
        log = (logs/f'{slot}.log').open('ab')
        os.chmod(log.name, 0o600)
        try:
            module = 'mailcheck.shared.runtime' if lane else 'mailcheck.shared.api'
            command = [sys.executable, '-m', module, '--port', str(port)]
            if lane:
                command.extend(['--lane', lane])
            flags = subprocess.CREATE_NEW_PROCESS_GROUP if lane and sys.platform == 'win32' else 0
            process = subprocess.Popen(command,
                                       env=env, stdin=subprocess.DEVNULL, stdout=log, stderr=log,
                                       creationflags=flags)
        except BaseException:
            log.close()
            raise
        worker = Worker(slot, port, token, process, log, log_start=_log_size(log))
        self.workers[slot] = worker
        self.failures[slot] = recent + [time.time()]
        return worker

    def _request_job_drain(self, worker):
        try:
            with httpx.Client(trust_env=False, timeout=2) as client:
                response = client.post(f'http://127.0.0.1:{worker.port}/_internal/drain',
                                       headers={'x-offerpath-worker': worker.token})
                return response.status_code == 204
        except httpx.HTTPError:
            return False

    def stop(self, wid, *, suspended=True, expected=None, only_unready=False):
        # Only pool-owned slot identities may retire a process. Admin suspension
        # affects routing, never another workspace's in-flight requests.
        if wid in self._slots:
            if wid not in self.job_slots:
                return super().stop(wid, suspended=False, expected=expected, only_unready=only_unready)
            # A job can start during HTTP startup, before its parent marks it ready.
            with self._lock:
                worker = self.workers.get(wid)
                if not worker or wid in self._retiring or (expected is not None and worker is not expected):
                    return False
                if only_unready and worker.ready:
                    return False
                self._retiring.add(wid)
            try:
                if worker.process.poll() is None:
                    try:
                        if sys.platform == 'win32':
                            if not self._request_job_drain(worker):
                                worker.process.send_signal(signal.CTRL_BREAK_EVENT)
                        else:
                            worker.process.terminate()
                    except OSError:
                        if worker.process.poll() is None:
                            raise
                self._wait_for_job_drain(wid, worker)
                worker.log.close()
                with self._lock:
                    if self.workers.get(wid) is worker:
                        self.workers.pop(wid, None)
                return True
            finally:
                with self._lock:
                    self._retiring.discard(wid)
        with self._lock:
            if suspended:
                self.stopped.add(wid)
            self.assignments.pop(wid, None)
        return True

    def _wait_for_job_drain(self, wid, worker):
        if self.job_drain_seconds is None:
            worker.process.wait()
            return
        grace = HUNG_DRAIN_GRACE_SECONDS if worker.health_failures >= 3 else self.job_drain_seconds
        try:
            worker.process.wait(timeout=grace)
        except subprocess.TimeoutExpired:
            logging.getLogger(__name__).warning(
                'Shared job process %s did not drain within %gs; stopping it. Its unacknowledged job returns to the queue.',
                wid, grace)
            worker.process.kill()
            worker.process.wait(timeout=10)

    def close(self):
        with self._lock:
            self.closing = True
            job_slots = [slot for slot in self.job_slots if slot in self.workers]
        if not job_slots:
            return super().close()
        # Start draining all job workers before waiting on any single provider.
        with ThreadPoolExecutor(max_workers=len(job_slots)) as executor:
            drains = {slot: executor.submit(self.stop, slot) for slot in job_slots}
            super().close()
            for slot, drain in drains.items():
                try:
                    drain.result()
                except Exception:
                    logging.getLogger(__name__).exception('Job worker %s cleanup failed.', slot)

    def check_health(self, wid):
        return super().check_health(self.slot(wid))

    def health_endpoint(self, wid):
        return '/_internal/ready' if wid in self.job_slots else '/_internal/availability'

    def health_response_ok(self, status):
        return status == 200

    def status(self):
        statuses = super().status()
        with self._lock:
            return {wid: statuses.get(slot, 'starting or stopped') for wid, slot in self.assignments.items()}

    def start_times(self):
        with self._lock:
            return {wid: self.workers[slot].started_at for wid, slot in self.assignments.items() if slot in self.workers}


    async def _monitor_workspaces(self, workspaces):
        # Health failures belong to a process. Probing once per tenant could
        # exhaust the three-strike restart threshold within a single sweep.
        groups = {}
        with self._lock:
            for workspace in workspaces:
                wid = workspace['id']
                if self.closing or wid in self.stopped:
                    continue
                slot = self.slot(wid)
                self.assignments[wid] = slot
                groups.setdefault(slot, []).append(wid)

        if not groups:
            return
        try:
            await asyncio.to_thread(self._backup)
        except (RuntimeError, OSError, ValueError) as exc:
            for members in groups.values():
                for wid in members:
                    self.errors[wid] = str(exc)
            return

        limit = asyncio.Semaphore(4)
        async def inspect_slot(slot, members):
            async with limit:
                try:
                    await asyncio.to_thread(super(SharedPool, self).check_health, slot)
                    await asyncio.to_thread(super(SharedPool, self).ensure, {'id': slot})
                except (RuntimeError, OSError, ValueError) as exc:
                    for wid in members:
                        self.errors[wid] = str(exc)
                else:
                    for wid in members:
                        self.errors.pop(wid, None)

        await asyncio.gather(*(inspect_slot(slot, members) for slot, members in groups.items()))

    async def _monitor_job(self, slot):
        while True:
            try:
                await asyncio.to_thread(self._backup)
            except (RuntimeError,OSError,ValueError):
                self.errors['_backup']='Original workspace backup is unavailable; shared jobs have not started.'
                await asyncio.sleep(5)
                continue
            self.errors.pop('_backup',None)
            try:
                await asyncio.to_thread(super().check_health, slot)
                await asyncio.to_thread(super().ensure, {'id': slot})
            except (RuntimeError, OSError, ValueError) as exc:
                self.errors[slot] = str(exc)
                logging.getLogger(__name__).warning('Shared job process %s unavailable: %s', slot, exc)
            else:
                self.errors.pop(slot, None)
            await asyncio.sleep(5)

    async def _monitor_jobs(self):
        await asyncio.gather(*(self._monitor_job(slot) for slot in self.job_slots))

    async def monitor(self):
        jobs = asyncio.create_task(self._monitor_jobs())
        try:
            await super().monitor()
        finally:
            jobs.cancel()
            try:
                await jobs
            except asyncio.CancelledError:
                pass
