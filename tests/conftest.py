"""Run the standalone smoke checks under pytest without hiding failed checks."""
import pytest


@pytest.fixture
def msgs():
    from tests.test_smoke import normalize_messages
    return normalize_messages()


@pytest.fixture(autouse=True)
def assert_smoke_checks(request, monkeypatch):
    if request.module.__name__ != "tests.test_smoke":
        return
    original = request.module.check

    def checked(label, cond, detail=""):
        original(label, cond, detail)
        assert cond, f"{label}: {detail}"

    monkeypatch.setattr(request.module, "check", checked)


@pytest.fixture(autouse=True)
def isolate_maintenance_lock(tmp_path,monkeypatch):
    import os
    if not os.environ.get('OFFERPATH_MAINTENANCE_LOCK'):
        monkeypatch.setenv('OFFERPATH_MAINTENANCE_LOCK',str(tmp_path/'installation.lock'))


@pytest.fixture(autouse=True)
def isolate_outlook_token_files(tmp_path, monkeypatch):
    """Windows OAuth secrets are files; never let a test touch the real config folder."""
    from mailcheck import secret_files
    monkeypatch.setattr(secret_files, 'folder', lambda name: tmp_path / name)


@pytest.fixture(autouse=True)
def isolate_read_permission_markers(tmp_path, monkeypatch):
    from mailcheck import read_marking
    monkeypatch.setattr(read_marking, '_marker_dir', lambda: tmp_path / 'outlook-read-permission')


@pytest.fixture(autouse=True)
def isolate_application_data(tmp_path_factory, monkeypatch):
    """No test may open the real database, settings or control folder: any path a test
    does not set up itself resolves inside a throwaway directory."""
    import os
    root = tmp_path_factory.mktemp('app-data')
    for name, path in (('OFFERPATH_LEGACY_DB_PATH', root / 'mailcheck.db'),
                       ('OFFERPATH_LEGACY_CONFIG_PATH', root / 'config' / 'config.toml'),
                       ('OFFERPATH_CONTROL_ROOT', root / 'control')):
        if not os.environ.get(name):
            monkeypatch.setenv(name, str(path))


@pytest.fixture(autouse=True)
def isolate_broker_topology_memo():
    """Each test starts as a fresh process: no broker topology is known to be declared."""
    from mailcheck.shared.broker import _reset_topology_cache
    _reset_topology_cache()
    yield
    _reset_topology_cache()
