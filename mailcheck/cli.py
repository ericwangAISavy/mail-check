"""mail-check CLI."""

from __future__ import annotations

import json
import re
import shutil
import sys
import tomllib
import uuid
from pathlib import Path
from .maintenance import MaintenanceError, shared_writer

import typer
from rich.panel import Panel
from rich.prompt import Confirm, Prompt
from rich.table import Table

from . import config as cfgmod
from . import db, report, secrets
from .llm import LLMClient, LLMError
from .pipeline import check_once
from .report import console
from .sources import SourceError
from .sources.presets import BY_KEY, PRESETS, guess_from_email
from .watch import watch as run_watch

app = typer.Typer(
    help="Triage job-application email, whether read or unread.",
    no_args_is_help=True,
    add_completion=False,
)
account_app = typer.Typer(help="Manage mail accounts.", no_args_is_help=True)
app.add_typer(account_app, name="account")

PRIVACY_NOTICE = (
    "mail-check sends the sender, subject and the first part of each email body to "
    "the model server you configure on your local network.\n\n"
    "Email content leaves this computer for that server. Mailbox connections still "
    "use your email provider.\n\n"
    "Your mail is never modified: mailboxes are opened read-only and nothing is ever "
    "marked as read."
)

_DURATION = re.compile(r"^(\d+)\s*([dwm]?)$", re.I)


def _parse_since(value: str | None) -> int | None:
    if not value:
        return None
    m = _DURATION.match(value.strip())
    if not m:
        raise typer.BadParameter("Use a form like 7, 7d, 2w or 1m.")
    n, unit = int(m.group(1)), m.group(2).lower()
    return {"": n, "d": n, "w": n * 7, "m": n * 30}[unit]


def _load_cfg() -> cfgmod.Config:
    try:
        return cfgmod.load()
    except Exception as exc:  # noqa: BLE001
        console.print(f"[red]Config at {cfgmod.config_path()} is invalid:[/red] {exc}")
        raise typer.Exit(1)


def _require_llm(cfg: cfgmod.Config) -> None:
    if not cfg.is_llm_ready():
        console.print("[red]LLM is not configured.[/red] Run: [bold]mail-check init[/bold]")
        raise typer.Exit(1)


# --------------------------------------------------------------------------- init


@app.command()
def init(
    base_url: str = typer.Option(None, help="Model server root, e.g. http://192.168.2.230:11400"),
    model: str = typer.Option(None, help="Model name the server runs, e.g. gemma4-26b"),
    test: bool = typer.Option(True, help="Send a test request after saving."),
) -> None:
    """Configure the OpenAI-compatible model endpoint (vLLM or similar).

    The server runs one fixed model, so it must be named explicitly.
    """
    # Apply explicit migration arguments before validation: old /v1 configs
    # cannot otherwise be loaded to replace their endpoint.
    path = cfgmod.config_path()
    try:
        with path.open("rb") as fh:
            data = tomllib.load(fh)
    except FileNotFoundError:
        data = {}
    if base_url is not None:
        data.setdefault("llm", {})["base_url"] = base_url
    if model is not None:
        data.setdefault("llm", {})["model"] = model
    try:
        cfg = cfgmod.Config.model_validate(data)
    except ValueError as exc:
        raise typer.BadParameter(str(exc)) from exc

    if not cfg.privacy_ack:
        console.print(Panel(PRIVACY_NOTICE, title="Before you start", border_style="yellow"))
        if not Confirm.ask("Continue?", default=True):
            raise typer.Exit(1)
        cfg.privacy_ack = True

    cfg.llm.base_url = base_url or Prompt.ask(
        "Model server root", default=cfg.llm.base_url or None
    )
    if model is not None:
        cfg.llm.model = model
    # Revalidate values assigned after loading so init cannot save a /v1 URL.
    try:
        cfg = cfgmod.Config.model_validate(cfg.model_dump())
    except ValueError as exc:
        raise typer.BadParameter(str(exc)) from exc

    if path.exists():
        backup = path.with_name(f"config.toml.{uuid.uuid4().hex[:12]}.bak")
        shutil.copy2(path, backup)
        console.print(f"[dim]Previous configuration backed up to {backup}[/dim]")
    path = cfgmod.save(cfg)
    console.print(f"[green]Saved[/green] {path}")
    console.print(f"[dim]Database: {cfgmod.db_path()}[/dim]")

    if test:
        _ping(cfg)


def _ping(cfg: cfgmod.Config) -> None:
    console.print("Testing endpoint...")
    try:
        with db.session() as conn:
            fallback = db.last_llm_model(conn)
        with LLMClient.from_config(cfg.llm, fallback_model=fallback) as client:
            reply = client.ping()
        console.print(f"[green]OK[/green] - {client.model} replied: [dim]{reply.strip()[:120]}[/dim]")
    except LLMError as exc:
        console.print(f"[red]Endpoint test failed:[/red] {exc}")
        console.print("[dim]Fix with: mail-check init, or mail-check config set llm.base_url ...[/dim]")
        raise typer.Exit(1)


# ------------------------------------------------------------------------ account


@account_app.command("add")
def account_add(
    label: str = typer.Option(None, help="Short name for this account."),
    email: str = typer.Option(None, help="Email address."),
    host: str = typer.Option(None, help="IMAP host (skips the preset prompt)."),
    port: int = typer.Option(993, help="IMAP port."),
    no_ssl: bool = typer.Option(False, "--no-ssl", help="Disable SSL (not recommended)."),
    folder: str = typer.Option("INBOX", help="Folder to read."),
) -> None:
    """Add a mail account. The password is stored in the OS keyring."""
    email = email or Prompt.ask("Email address")
    if not label:
        console.print(
            "[dim]A label is just a short nickname for this mailbox. You use it in "
            "commands\n(mail-check check -a <label>) and it appears in the report's "
            "Acct column.[/dim]"
        )
        label = Prompt.ask("Label", default=_suggest_label(email))

    if not host:
        preset = guess_from_email(email)
        if preset:
            console.print(f"Detected [bold]{preset.name}[/bold]")
        else:
            table = Table("key", "provider", "host", show_header=True, header_style="dim")
            for p in PRESETS:
                mark = "" if p.supported else " [red](unsupported)[/red]"
                table.add_row(p.key, p.name + mark, p.host or "-")
            console.print(table)
            key = Prompt.ask("Provider", choices=[p.key for p in PRESETS], default="custom")
            preset = BY_KEY[key]

        if not preset.supported:
            console.print(Panel(preset.note, title=f"{preset.name}", border_style="red"))
            raise typer.Exit(1)
        if preset.note:
            console.print(Panel(preset.note, title="Password setup", border_style="yellow"))

        host = preset.host or Prompt.ask("IMAP host")
        port = preset.port
        no_ssl = not preset.use_ssl

    password = Prompt.ask("App password", password=True)

    with db.session() as conn:
        if db.get_account(conn, label):
            console.print(f"[red]An account labelled '{label}' already exists.[/red]")
            raise typer.Exit(1)
        try:
            secrets.set_account_password(label, password)
        except secrets.SecretError as exc:
            console.print(Panel(str(exc), title="Unusable password", border_style="red"))
            raise typer.Exit(1)
        try:
            source_ok = _test_account(host, port, not no_ssl, email, label, folder)
        except Exception:
            secrets.delete_account_password(label)
            raise
        if not source_ok:
            secrets.delete_account_password(label)
            raise typer.Exit(1)
        db.add_account(
            conn,
            label=label,
            email=email,
            imap_host=host,
            imap_port=port,
            use_ssl=not no_ssl,
            folder=folder,
        )
    console.print(f"[green]Added[/green] {label} ({email})")


def _suggest_label(email: str) -> str:
    """Prefer the provider name over the local part: shorter to type, and it is
    what you actually think of the mailbox as."""
    domain = email.split("@")[-1].lower()
    preset = guess_from_email(email)
    if preset and preset.key != "custom":
        return preset.key
    return domain.split(".")[0] or email.split("@")[0]


def _test_account(host, port, use_ssl, email, label, folder) -> bool:
    from .sources import IMAPSource

    console.print("Testing connection...")
    try:
        IMAPSource(
            host=host,
            port=port,
            username=email,
            password=secrets.get_account_password(label),
            use_ssl=use_ssl,
            folder=folder,
        ).test()
    except SourceError as exc:
        console.print(Panel(str(exc), title="Connection failed", border_style="red"))
        return False
    console.print("[green]Connection OK[/green]")
    return True


@account_app.command("list")
def account_list() -> None:
    """List configured accounts."""
    with db.session() as conn:
        accounts = db.list_accounts(conn)
    if not accounts:
        console.print("[dim]No accounts yet. Add one with: mail-check account add[/dim]")
        return
    table = Table("label", "email", "provider", "host", "folder", "enabled",
                  header_style="dim")
    for a in accounts:
        table.add_row(
            a.label,
            a.email,
            a.provider,
            f"{a.imap_host}:{a.imap_port}" if a.provider == "imap" else "-",
            a.folder if a.provider == "imap" else "-",
            "[green]yes[/green]" if a.enabled else "[red]no[/red]",
        )
    console.print(table)


@account_app.command("remove")
def account_remove(label: str) -> None:
    """Remove an account and its stored password."""
    with db.session() as conn:
        account = db.get_account(conn, label)
        if not account:
            console.print(f"[red]No account labelled '{label}'.[/red]")
            raise typer.Exit(1)
        if not Confirm.ask(
            f"Remove '{label}' ({account.email}) and its cached mail?", default=False
        ):
            raise typer.Exit()
        from . import outlook_auth
        try:
            secrets.delete_account_password(label)
            outlook_auth.delete_cache(label)
        except (secrets.SecretError, outlook_auth.OutlookAuthError) as exc:
            console.print(Panel(str(exc), title="Credential cleanup failed", border_style="red"))
            raise typer.Exit(1)
        db.remove_account(conn, label)
    console.print(f"[green]Removed[/green] {label}")


@account_app.command("test")
def account_test(label: str) -> None:
    """Verify an account can log in."""
    with db.session() as conn:
        account = db.get_account(conn, label)
    if not account:
        console.print(f"[red]No account labelled '{label}'.[/red]")
        raise typer.Exit(1)
    if account.provider != "imap":
        from .pipeline import build_source
        try:
            build_source(account, _load_cfg()).test()
        except Exception as exc:  # noqa: BLE001 - message is what matters here
            console.print(Panel(str(exc), title="Connection failed", border_style="red"))
            raise typer.Exit(1)
        console.print("[green]Connection OK[/green]")
        raise typer.Exit(0)
    ok = _test_account(
        account.imap_host,
        account.imap_port,
        account.use_ssl,
        account.email,
        account.label,
        account.folder,
    )
    raise typer.Exit(0 if ok else 1)


@account_app.command("enable")
def account_enable(label: str, off: bool = typer.Option(False, "--off")) -> None:
    """Enable or disable an account without deleting it."""
    with db.session() as conn:
        if not db.set_account_enabled(conn, label, not off):
            console.print(f"[red]No account labelled '{label}'.[/red]")
            raise typer.Exit(1)
    console.print(f"[green]{'Disabled' if off else 'Enabled'}[/green] {label}")


# -------------------------------------------------------------------------- check


@app.command()
def check(
    account: str = typer.Option(None, "--account", "-a", help="Only this account."),
    since: str = typer.Option(None, "--since", help="Lookback window, e.g. 7d, 2w."),
    all_: bool = typer.Option(False, "--all", help="Include noise categories."),
    no_cache: bool = typer.Option(False, "--no-cache", help="Re-classify everything."),
    as_json: bool = typer.Option(False, "--json", help="Machine-readable output."),
) -> None:
    """Fetch read and unread mail, classify it, and print the triage report."""
    cfg = _load_cfg()
    _require_llm(cfg)

    status = (lambda m: None) if as_json else (lambda m: console.print(f"[dim]{m}[/dim]"))
    with db.session() as conn:
        result = check_once(
            conn,
            cfg,
            account_label=account,
            since_days=_parse_since(since),
            use_cache=not no_cache,
            status=status,
        )

    if as_json:
        print(json.dumps(_as_dict(result), indent=2, default=str))
    else:
        report.render(result, show_noise=all_)

    if result.errors and result.fetched == 0:
        raise typer.Exit(1)


def _as_dict(result) -> dict:
    return {
        "started_at": result.started_at,
        "finished_at": result.finished_at,
        "accounts_checked": result.accounts_checked,
        "fetched": result.fetched,
        "classified": result.classified,
        "from_cache": result.from_cache,
        "prefiltered": result.prefiltered,
        "errors": result.errors,
        "items": [
            {
                "account": i.message.account_label,
                "date": i.message.date_utc,
                "from": i.message.from_addr,
                "subject": i.message.subject,
                "category": i.classification.category,
                "confidence": i.classification.confidence,
                "company": i.classification.company,
                "role": i.classification.role,
                "deadline": i.classification.deadline,
                "action_required": i.classification.action_required,
                "summary": i.classification.summary,
            }
            for i in result.items
        ],
    }


@app.command()
def watch(
    interval: int = typer.Option(None, "--interval", "-i", help="Minutes between checks."),
    account: str = typer.Option(None, "--account", "-a"),
    all_: bool = typer.Option(False, "--all", help="Include noise categories."),
) -> None:
    """Re-run the check on an interval, notifying on urgent mail."""
    cfg = _load_cfg()
    _require_llm(cfg)
    try:
        run_watch(cfg, interval_minutes=interval, account_label=account, show_noise=all_)
    except KeyboardInterrupt:
        console.print("\n[dim]Stopped.[/dim]")


@app.command("web-password")
@shared_writer
def web_password() -> None:
    """Initialize or reset the owner password locally; never accepts remote setup."""
    from .web.auth import AuthStore
    password = typer.prompt("New owner password", hide_input=True, confirmation_prompt=True)
    if not 12 <= len(password) <= 256:
        console.print("[red]Choose an owner password of 12–256 characters.[/red]")
        raise typer.Exit(1)
    AuthStore(lambda: cfgmod.config_path().parent / "web-auth.json").change_password("admin", password)
    console.print("Owner password saved. Existing owner sessions are revoked.")


@app.command()
@shared_writer
def web(
    port: int = typer.Option(52400, help="Port to listen on."),
    open_browser: bool = typer.Option(True, "--open/--no-open"),
    host: str = typer.Option("127.0.0.1", help="Bind address. Use 0.0.0.0 for network access."),
    allow_host: list[str] = typer.Option([], "--allow-host", help="Allowed public hostname or IP, without scheme or port. Repeat as needed."),
    secure_cookies: bool = typer.Option(False, "--secure-cookies", help="Require HTTPS for sign-in cookies (use behind an HTTPS reverse proxy)."),
    tunnel: bool = typer.Option(False, "--tunnel", help="Cloudflare Tunnel profile: loopback only, explicit public domain, HTTPS cookies."),
    single_admin: bool = typer.Option(False, "--single-admin", help="Compatibility mode for rollback: use the original single-admin server."),
    max_workspaces: int = typer.Option(4, min=1, max=64, help="Maximum enabled workspaces, including the owner."),
) -> None:
    """Serve OfferPath with owner-managed, isolated admin workspaces."""
    import ipaddress
    import hmac
    from .web.auth import AuthStore, AuthFileError, _password
    if any(not value or any(c in value for c in "/:@* ") for value in allow_host):
        console.print("[red]--allow-host must be a hostname without a scheme, port, path, or wildcard.[/red]")
        raise typer.Exit(1)
    if tunnel:
        try:
            loopback = ipaddress.ip_address(host).is_loopback
        except ValueError:
            loopback = False
        domain_only = bool(allow_host)
        for value in allow_host:
            try:
                ipaddress.ip_address(value)
                domain_only = False
            except ValueError:
                if value.lower() in ('localhost', 'testserver') or not re.fullmatch(r'[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?', value):
                    domain_only = False
        if not loopback or not domain_only or single_admin:
            console.print("[red]--tunnel requires a loopback --host, at least one --allow-host public domain, and multi-workspace mode.[/red]")
            raise typer.Exit(1)
        secure_cookies = True
    try:
        owner = AuthStore(lambda: cfgmod.config_path().parent / 'web-auth.json')._load()['users']['admin']
        if hmac.compare_digest(_password('admin', owner['salt']), owner['hash']):
            raise AuthFileError('The known default owner password is unsafe.')
    except (AuthFileError, OSError):
        console.print("[red]Owner authentication is missing, invalid, or uses the known default password. Run: mail-check web-password locally before starting.[/red]")
        raise typer.Exit(1)
    if single_admin:
        _load_cfg()
    try:
        import uvicorn
    except ImportError:
        console.print("[red]uvicorn is not installed.[/red] pip install uvicorn fastapi jinja2")
        raise typer.Exit(1)

    from .web.app import create_app

    from .workspace_workers import gateway_address, InstanceLock, InstanceAlreadyRunningError
    if not single_admin:
        gateway_lock = cfgmod.control_dir()/'gateway.lock'
        try:
            # Fast preflight before opening the browser or initializing stores.
            # Lifespan acquires the authoritative lock again for the whole run.
            with InstanceLock(gateway_lock):
                pass
        except InstanceAlreadyRunningError as exc:
            console.print(str(exc), style="red", markup=False)
            raise typer.Exit(1)
        except OSError:
            console.print(f"Cannot access the gateway lock at {gateway_lock}. Check this data directory's permissions and disk access.", style="red", markup=False)
            raise typer.Exit(1)
    url = gateway_address(host,port)
    browser_url = f"https://{allow_host[0]}" if tunnel else url
    console.print(f"[green]Dashboard:[/green] [bold green]{browser_url}[/bold green]  [dim](Ctrl+C to stop)[/dim]")
    if open_browser:
        import webbrowser
        import threading

        threading.Timer(1.0, lambda: webbrowser.open(browser_url)).start()
    from .web.server import run
    from . import process_diagnostics
    process_diagnostics.configure_process('server')

    if single_admin:
        application=create_app(allowed_hosts=allow_host, secure_cookies=secure_cookies)
    else:
        from .web.gateway import create_gateway
        application=create_gateway(allowed_hosts=allow_host,secure_cookies=secure_cookies,max_workspaces=max_workspaces,gateway_url=url,tunnel_mode=tunnel)
    run(application,host=host,port=port,log_level="warning",health_check=True)


# ------------------------------------------------------------------------- config


config_app = typer.Typer(help="Inspect and edit configuration.", no_args_is_help=True)
app.add_typer(config_app, name="config")


@config_app.command("show")
def config_show() -> None:
    """Print the current config (secrets are never shown)."""
    cfg = _load_cfg()
    console.print(f"[dim]{cfgmod.config_path()}[/dim]")
    console.print_json(cfg.model_dump_json(indent=2))



@config_app.command("set")
def config_set(key: str, value: str) -> None:
    """Set a dotted key, e.g. `config set llm.batch_size 5`."""
    with cfgmod.update_lock():
        cfg = _load_cfg()
        try:
            cfg = cfgmod.set_dotted(cfg, key, value)
        except KeyError:
            console.print(f"[red]Unknown key '{key}'.[/red] See: mail-check config show")
            raise typer.Exit(1)
        except Exception as exc:  # noqa: BLE001 - pydantic raises its own error type
            detail = getattr(exc, "errors", None)
            msg = detail()[0]["msg"] if callable(detail) and detail() else str(exc).split("\n")[0]
            console.print(f"[red]Invalid value for '{key}':[/red] {msg}")
            raise typer.Exit(1)
        cfgmod.save(cfg)
    console.print(f"[green]Set[/green] {key} = {value}")


@config_app.command("test")
def config_test() -> None:
    """Send a test request to the configured endpoint."""
    cfg = _load_cfg()
    _require_llm(cfg)
    _ping(cfg)


backup_app=typer.Typer(help="Portable installation backup and offline restore.",no_args_is_help=True)
app.add_typer(backup_app,name="backup")

def _backup_layout(config_path=None,db_path=None,control_dir=None):
    from .backups import BackupLayout
    current=BackupLayout.current()
    return BackupLayout(config_path or current.config,db_path or current.database,control_dir or (config_path.parent/'offerpath-control' if config_path else current.control))

@backup_app.command('create')
def backup_create(output:Path=typer.Argument(...,help="New plain ZIP archive path.")):
    from .backups import create_archive
    layout=_backup_layout()
    # Offline CLI creation excludes concurrent registry changes and writers.
    from .maintenance import MaintenanceLock
    with MaintenanceLock(layout.lock,exclusive=True):
        result=create_archive(layout,output,_locked=True)
    console.print(f"Backup created: {output} · {len(result['workspaces'])} admin workspaces. Keep this plain archive private.")

@backup_app.command('inspect')
def backup_inspect(archive:Path):
    from .backups import inspect_archive
    result=inspect_archive(archive)
    console.print_json(data={key:result[key] for key in ('format','app_version','created_at','workspaces','credentials_included')})

@backup_app.command('restore')
def backup_restore(archive:Path,replace:bool=typer.Option(False,'--replace',help="Replace existing data after creating a rollback backup."),
                   config_path:Path=typer.Option(None,'--config-path'),db_path:Path=typer.Option(None,'--db-path'),control_dir:Path=typer.Option(None,'--control-dir')):
    from .backup_restore import restore_archive
    result=restore_archive(archive,_backup_layout(config_path,db_path,control_dir),replace=replace)
    console.print(result['message'])
    if result['rollback']:console.print(f"Rollback backup: {result['rollback']}")
    layout=_backup_layout(config_path,db_path,control_dir)
    if config_path or db_path or control_dir:
        console.print('Keep these path overrides for startup and recovery (PowerShell):')
        for key,value in [('OFFERPATH_LEGACY_CONFIG_PATH',layout.config),('OFFERPATH_LEGACY_DB_PATH',layout.database),('OFFERPATH_CONTROL_ROOT',layout.control)]:
            escaped=str(value.absolute()).replace("'","''")
            console.print(f"$env:{key} = '{escaped}'",markup=False)
    console.print('Start: python -m mailcheck web --no-open')

@backup_app.command('recover')
def backup_recover(config_path:Path=typer.Option(None,'--config-path'),db_path:Path=typer.Option(None,'--db-path'),control_dir:Path=typer.Option(None,'--control-dir')):
    from .backup_restore import recover_restore
    result=recover_restore(_backup_layout(config_path,db_path,control_dir))
    console.print(f"Recovered: {result['recovered']}")


def main() -> None:
    try:
        if len(sys.argv)>1 and sys.argv[1]=='backup':
            app()
        else:
            from .maintenance import MaintenanceLock,lock_path
            with MaintenanceLock(lock_path()):app()
    except (MaintenanceError,ValueError,OSError) as exc:
        console.print(f"[red]{exc}[/red]");sys.exit(1)
    except KeyboardInterrupt:
        sys.exit(130)


if __name__ == "__main__":
    main()
