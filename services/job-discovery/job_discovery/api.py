"""HTTP API: /api/v1/discovery/* (gateway-signed identity) plus /health/live and /health/ready.

The API never fetches provider URLs: "Sync now" only schedules the board for the worker.
"""

from __future__ import annotations

import logging
import sqlite3
import time
from contextlib import asynccontextmanager
from typing import Literal

from fastapi import APIRouter, Depends, FastAPI, HTTPException, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

from . import __version__, repository as repo
from .boards import UnsupportedUrl
from .config import Settings, load_settings
from .db import LATEST, connect, current_version, migrate
from .identity import Identity, IdentityError, verify

log = logging.getLogger("job_discovery.api")
MAX_IMPORT_BYTES = 1_000_000
MAX_BOOTSTRAP_URLS = 20_000


class BoardIn(BaseModel):
    url: str | None = Field(None, max_length=2000)
    provider: Literal["greenhouse", "ashby"] | None = None
    board_id: str | None = Field(None, max_length=100)
    company_name: str | None = Field(None, max_length=200)


class ImportIn(BaseModel):
    text: str = Field(..., max_length=MAX_IMPORT_BYTES)
    format: Literal["text", "csv", "bulk"] = "text"


class BootstrapIn(BaseModel):
    urls: list[str] = Field(..., max_length=MAX_BOOTSTRAP_URLS)


class StateIn(BaseModel):
    viewed: bool | None = None
    saved: bool | None = None
    dismissed: bool | None = None
    applied: bool | None = None


class NewCountIn(repo.JobFilters):
    new_since: float


class SavedSearchIn(BaseModel):
    name: str = Field(..., max_length=200)
    filters: repo.JobFilters


def create_app(settings: Settings | None = None) -> FastAPI:
    settings = settings or load_settings()

    @asynccontextmanager
    async def lifespan(app: FastAPI):
        conn = connect(settings.database_path)
        try:
            migrate(conn)
        finally:
            conn.close()
        if not settings.gateway_secret and not settings.dev_identity:
            log.warning("DISCOVERY_GATEWAY_SECRET is not set: every /api/v1/discovery request will be refused.")
        yield

    app = FastAPI(title="OfferPath Job Discovery", version=__version__, lifespan=lifespan, docs_url=None, redoc_url=None, openapi_url=None)
    app.state.settings = settings

    def db():
        conn = connect(settings.database_path)
        try:
            yield conn
        finally:
            conn.close()

    def identity(request: Request) -> Identity:
        try:
            who = verify(request.headers, request.method, request.url.path, settings.gateway_secret,
                         max_age=settings.signature_max_age, dev_identity=settings.dev_identity)
        except IdentityError as exc:
            raise HTTPException(401, str(exc)) from exc
        # The gateway already admits only the owner; refuse anyone else here too.
        if not who.is_owner:
            raise HTTPException(403, "Job Discovery is available to the owner only.")
        return who

    def manager(who: Identity = Depends(identity)) -> Identity:
        if not who.can_manage_sources:
            raise HTTPException(403, "Only the owner can manage job sources.")
        return who

    @app.exception_handler(sqlite3.OperationalError)
    async def busy(_request, exc):
        log.warning("Database busy: %s", exc)
        return JSONResponse({"error": "Job Discovery storage is busy. Try again shortly."}, 503, headers={"Retry-After": "2"})

    @app.middleware("http")
    async def headers(request: Request, call_next):
        response = await call_next(request)
        response.headers.setdefault("Cache-Control", "no-store")
        response.headers["X-Content-Type-Options"] = "nosniff"
        return response

    @app.get("/health/live")
    def live():
        return {"status": "live", "version": __version__}

    @app.get("/health/ready")
    def ready():
        try:
            conn = connect(settings.database_path)
            try:
                version = current_version(conn)
                beat = conn.execute("SELECT MAX(beat_at) FROM worker_heartbeats").fetchone()[0] if version else None
            finally:
                conn.close()
        except sqlite3.Error as exc:
            return JSONResponse({"status": "unavailable", "database": f"error: {type(exc).__name__}"}, 503)
        if version != LATEST:
            return JSONResponse({"status": "unavailable", "database": f"schema {version}, expected {LATEST}"}, 503)
        now = time.time()
        return {"status": "ready", "version": __version__, "database": "ok", "schema": version,
                "configured": bool(settings.gateway_secret),
                "worker": {"alive": bool(beat and now - beat < 120), "last_beat_at": beat}}

    api = APIRouter(prefix="/api/v1/discovery")

    @api.get("/coverage")
    def get_coverage(who: Identity = Depends(identity), conn=Depends(db)):
        return repo.coverage(conn, who)

    @api.get("/boards")
    def get_boards(who: Identity = Depends(identity), conn=Depends(db)):
        return {"items": repo.list_boards(conn, who), "can_manage": who.can_manage_sources}

    @api.post("/boards")
    def post_board(body: BoardIn, who: Identity = Depends(manager), conn=Depends(db)):
        try:
            return repo.add_board(conn, who, url=body.url, provider=body.provider, board_id=body.board_id, company_name=body.company_name)
        except UnsupportedUrl as exc:
            raise HTTPException(422, "Use a boards.greenhouse.io, job-boards.greenhouse.io, or jobs.ashbyhq.com URL.") from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @api.post("/boards/import")
    def post_import(body: ImportIn, who: Identity = Depends(manager), conn=Depends(db)):
        try:
            return repo.import_boards(conn, who, body.text, body.format)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @api.post("/bootstrap")
    def post_bootstrap(body: BootstrapIn, who: Identity = Depends(manager), conn=Depends(db)):
        try:
            return repo.bootstrap(conn, who, body.urls)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @api.delete("/boards/{board_pk}")
    def delete_board(board_pk: int, who: Identity = Depends(manager), conn=Depends(db)):
        if not repo.remove_board(conn, who, board_pk):
            raise HTTPException(404, "Board not found.")
        return {"removed": True}

    @api.post("/boards/{board_pk}/sync")
    def sync_now(board_pk: int, who: Identity = Depends(manager), conn=Depends(db)):
        result = repo.request_sync(conn, who, board_pk)
        if result == "not_found":
            raise HTTPException(404, "Board not found.")
        return {"result": result}

    @api.post("/jobs/search")
    def search(body: repo.JobSearch, who: Identity = Depends(identity), conn=Depends(db)):
        return repo.search_jobs(conn, who, body)

    @api.post("/jobs/new-count")
    def new_count(body: NewCountIn, who: Identity = Depends(identity), conn=Depends(db)):
        return {"count": repo.count_new(conn, who, body, body.new_since), "server_time": time.time()}

    @api.get("/jobs/{job_id}")
    def job(job_id: int, who: Identity = Depends(identity), conn=Depends(db)):
        item = repo.get_job(conn, who, job_id)
        if not item:
            raise HTTPException(404, "Job not found.")
        return item

    @api.put("/jobs/{job_id}/state")
    def job_state(job_id: int, body: StateIn, who: Identity = Depends(identity), conn=Depends(db)):
        item = repo.set_job_state(conn, who, job_id, body.model_dump(exclude_none=True))
        if not item:
            raise HTTPException(404, "Job not found.")
        return item

    @api.get("/saved-searches")
    def saved(who: Identity = Depends(identity), conn=Depends(db)):
        return {"items": repo.list_saved(conn, who)}

    @api.post("/saved-searches")
    def create_saved(body: SavedSearchIn, who: Identity = Depends(identity), conn=Depends(db)):
        try:
            return repo.save_search(conn, who, body.name, body.filters)
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @api.put("/saved-searches/{search_id}")
    def update_saved(search_id: int, body: SavedSearchIn, who: Identity = Depends(identity), conn=Depends(db)):
        try:
            return repo.save_search(conn, who, body.name, body.filters, search_id)
        except LookupError as exc:
            raise HTTPException(404, str(exc)) from exc
        except ValueError as exc:
            raise HTTPException(422, str(exc)) from exc

    @api.delete("/saved-searches/{search_id}")
    def remove_saved(search_id: int, who: Identity = Depends(identity), conn=Depends(db)):
        if not repo.delete_saved(conn, who, search_id):
            raise HTTPException(404, "Saved search not found.")
        return {"removed": True}

    app.include_router(api)
    return app


def main() -> None:
    import os

    import uvicorn
    logging.basicConfig(level=os.environ.get("DISCOVERY_LOG_LEVEL", "INFO"), format="%(asctime)s %(levelname)s %(name)s: %(message)s")
    settings = load_settings()
    uvicorn.run(create_app(settings), host=settings.host, port=settings.port, log_level="info", proxy_headers=False)


if __name__ == "__main__":
    main()
