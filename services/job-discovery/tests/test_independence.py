"""The service stands alone: no OfferPath imports, its own database, manifest, and entry points."""
import ast
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACKAGE = ROOT / "job_discovery"


def test_no_offerpath_imports():
    offenders = []
    for path in PACKAGE.rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text(encoding="utf-8"))):
            names = [a.name for a in node.names] if isinstance(node, ast.Import) else [node.module or ""] if isinstance(node, ast.ImportFrom) else []
            offenders += [f"{path.name}: {n}" for n in names if n.split(".")[0] in ("mailcheck", "tests")]
    assert offenders == []


def test_api_and_worker_load_without_offerpath_modules():
    code = ("import sys; import job_discovery.api, job_discovery.worker; "
            "bad=[m for m in sys.modules if m.split('.')[0]=='mailcheck']; assert not bad, bad; print('ok')")
    result = subprocess.run([sys.executable, "-c", code], cwd=ROOT, capture_output=True, text=True, timeout=60)
    assert result.returncode == 0 and "ok" in result.stdout, result.stderr


def test_own_database_and_manifest(monkeypatch):
    from job_discovery.config import load_settings
    monkeypatch.delenv("DISCOVERY_DATABASE_PATH", raising=False)
    settings = load_settings(env_file=ROOT / "missing.env")
    assert settings.database_path == ROOT / "data" / "job-discovery.db"
    assert "mailcheck" not in str(settings.database_path).lower().replace("mail-check", "")
    for name in ("README.md", ".env.example", "requirements.txt", "pyproject.toml"):
        assert (ROOT / name).is_file(), name


def test_migrations_are_idempotent(tmp_path):
    from job_discovery.db import LATEST, connect, current_version, migrate
    conn = connect(tmp_path / "x.db")
    assert migrate(conn) == LATEST and migrate(conn) == LATEST and current_version(conn) == LATEST
