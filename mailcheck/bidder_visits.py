"""Where bidders sign in from: IP address, approximate location and browser.

Location comes only from the headers Cloudflare adds at the tunnel (CF-IPCountry, and
CF-IPCity / CF-Region when "visitor location headers" are enabled); no address is sent to
any outside lookup service. Visits live in their own small database, separate from mail
data. Recording is best effort and never blocks or fails a request."""
from __future__ import annotations

import ipaddress
import logging
import sqlite3
import threading
import time
from contextlib import closing
from pathlib import Path

FILENAME = "bidder-visits.db"
RETENTION_SECONDS = 90 * 24 * 3600
PER_BIDDER = 50
#: An unchanged address and browser is re-recorded at most this often.
REFRESH_SECONDS = 300

#: Request header carrying the visitor's network number (ASN), set by a Cloudflare
#: "Modify request header" rule: dynamic value ``to_string(ip.src.asnum)``.
ASN_HEADER = "x-visitor-asn"
#: Networks of hosting companies and VPN carriers. Homes and mobile phones do not connect
#: from these. The list is not exhaustive and cannot see residential proxies.
HOSTING_ASNS = frozenset((
    9009, 60068, 212238, 136787, 147049, 39351, 62240, 46562,  # common VPN carriers
    13335,                                                      # Cloudflare (WARP)
    16509, 14618, 8075, 396982, 31898,                          # large clouds
    14061, 16276, 24940, 63949, 20473, 51167, 36352, 53667,     # server hosting
))

#: Width of one presence slot on the daily location timeline.
SLOT_SECONDS = 600

_recent: dict[tuple, float] = {}
_lock = threading.Lock()


def _header(headers, name: str) -> str:
    value = (headers.get(name) or "").strip()
    try:  # Servers decode header bytes as Latin-1; city names arrive as UTF-8.
        value = value.encode("latin-1").decode("utf-8")
    except (UnicodeError, ValueError):
        pass
    return "".join(c for c in value if c.isprintable())[:80]


def _browser(agent: str) -> str:
    agent = agent or ""
    name = next((label for mark, label in (("Edg/", "Edge"), ("OPR/", "Opera"), ("Firefox/", "Firefox"),
                                          ("Chrome/", "Chrome"), ("Safari/", "Safari")) if mark in agent), "")
    system = next((label for mark, label in (("Windows", "Windows"), ("Android", "Android"), ("iPhone", "iPhone"),
                                             ("iPad", "iPad"), ("Mac OS X", "macOS"), ("Linux", "Linux")) if mark in agent), "")
    return " on ".join(part for part in (name, system) if part) or "Unknown browser"


def describe(host: str | None, headers) -> dict:
    """The visitor's address as resolved by the trusted local proxy, plus location when the
    request demonstrably came through Cloudflare (its connecting address is the same)."""
    ip = (host or "")[:64]
    location = {"country": "", "region": "", "city": ""}
    vpn = ""  # "yes", "no", or "" when it could not be checked
    through_cloudflare = bool(ip) and (headers.get("cf-connecting-ip") or "").strip() == ip
    if through_cloudflare:
        country = _header(headers, "cf-ipcountry").upper()
        location = {"country": "" if country in ("XX", "") else country,
                    "region": _header(headers, "cf-region"), "city": _header(headers, "cf-ipcity")}
        asn = (headers.get(ASN_HEADER) or "").strip()
        if country == "T1" or (asn.isdigit() and int(asn) in HOSTING_ASNS):
            vpn = "yes"
        elif asn.isdigit() and int(asn) > 0:
            vpn = "no"
    try:
        address = ipaddress.ip_address(ip)
        local = address.is_loopback or address.is_private
    except ValueError:
        local = False
    return {"ip": ip or "unknown", **location, "vpn": vpn, "local": local, "browser": _browser(headers.get("user-agent", ""))}


def place(host: str | None, headers) -> dict:
    """Only the location of the current connection, for showing a bidder their own."""
    visit = describe(host, headers)
    return {key: visit[key] for key in ("country", "region", "city", "local", "vpn")}


def due(workspace: str, bidder_id: int, host: str | None, agent: str) -> bool:
    """Cheap in-memory throttle, checked before any disk work."""
    key = (workspace, bidder_id, host, agent)
    now = time.monotonic()
    with _lock:
        if now - _recent.get(key, -REFRESH_SECONDS) < REFRESH_SECONDS:
            return False
        if len(_recent) > 2048:
            _recent.clear()
        _recent[key] = now
    return True


def _connect(path: Path):
    conn = sqlite3.connect(path, timeout=2)
    conn.row_factory = sqlite3.Row
    conn.execute("""CREATE TABLE IF NOT EXISTS bidder_visits(
        workspace TEXT NOT NULL, bidder_id INTEGER NOT NULL, ip TEXT NOT NULL, browser TEXT NOT NULL,
        country TEXT NOT NULL, region TEXT NOT NULL, city TEXT NOT NULL, local INTEGER NOT NULL,
        first_seen REAL NOT NULL, last_seen REAL NOT NULL, sign_ins INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY(workspace,bidder_id,ip,browser))""")
    if "vpn" not in {row["name"] for row in conn.execute("PRAGMA table_info(bidder_visits)")}:
        conn.execute("ALTER TABLE bidder_visits ADD COLUMN vpn TEXT NOT NULL DEFAULT ''")
    conn.execute("""CREATE TABLE IF NOT EXISTS bidder_presence(
        workspace TEXT NOT NULL, bidder_id INTEGER NOT NULL, slot INTEGER NOT NULL, country TEXT NOT NULL,
        vpn TEXT NOT NULL, city TEXT NOT NULL, ip TEXT NOT NULL, PRIMARY KEY(workspace,bidder_id,slot))""")
    return conn


def record(path: Path, workspace: str, bidder_id: int, visit: dict, *, sign_in: bool = False, now: float | None = None) -> None:
    stamp = time.time() if now is None else now
    try:
        with closing(_connect(path)) as conn, conn:
            conn.execute("""INSERT INTO bidder_visits(workspace,bidder_id,ip,browser,country,region,city,local,first_seen,last_seen,sign_ins,vpn)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,?)
                ON CONFLICT(workspace,bidder_id,ip,browser) DO UPDATE SET last_seen=excluded.last_seen,
                  sign_ins=sign_ins+excluded.sign_ins,
                  country=CASE WHEN excluded.country!='' THEN excluded.country ELSE country END,
                  region=CASE WHEN excluded.region!='' THEN excluded.region ELSE region END,
                  city=CASE WHEN excluded.city!='' THEN excluded.city ELSE city END,
                  vpn=CASE WHEN excluded.vpn!='' THEN excluded.vpn ELSE vpn END""",
                (workspace, bidder_id, visit["ip"], visit["browser"], visit["country"], visit["region"], visit["city"],
                 int(visit["local"]), stamp, stamp, int(sign_in), visit.get("vpn", "")))
            # One row per slot; a connection from outside the US or through a VPN is never
            # overwritten by an ordinary one in the same slot.
            conn.execute("""INSERT INTO bidder_presence VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(workspace,bidder_id,slot) DO UPDATE SET country=excluded.country,vpn=excluded.vpn,city=excluded.city,ip=excluded.ip
                WHERE bidder_presence.country IN ('','US') AND bidder_presence.vpn!='yes'""",
                (workspace, bidder_id, int(stamp // SLOT_SECONDS), visit["country"], visit.get("vpn", ""), visit["city"], visit["ip"]))
            conn.execute("DELETE FROM bidder_presence WHERE slot<?", (int((stamp - RETENTION_SECONDS) // SLOT_SECONDS),))
            conn.execute("DELETE FROM bidder_visits WHERE last_seen<?", (stamp - RETENTION_SECONDS,))
            conn.execute("""DELETE FROM bidder_visits WHERE workspace=? AND bidder_id=? AND rowid NOT IN (
                SELECT rowid FROM bidder_visits WHERE workspace=? AND bidder_id=? ORDER BY last_seen DESC LIMIT ?)""",
                (workspace, bidder_id, workspace, bidder_id, PER_BIDDER))
    except (sqlite3.Error, OSError) as exc:
        logging.getLogger(__name__).warning("Bidder visit was not recorded (%s).", type(exc).__name__)


def visits(path: Path, workspace: str, bidder_id: int) -> list[dict]:
    if not Path(path).exists():
        return []
    with closing(_connect(path)) as conn:
        rows = conn.execute("""SELECT ip,browser,country,region,city,local,vpn,first_seen,last_seen,sign_ins FROM bidder_visits
            WHERE workspace=? AND bidder_id=? AND last_seen>=? ORDER BY last_seen DESC""",
            (workspace, bidder_id, time.time() - RETENTION_SECONDS)).fetchall()
    return [{**dict(row), "local": bool(row["local"])} for row in rows]

#: Window in which a connection from another country still flags a bidder.
RECENT_SECONDS = 7 * 24 * 3600


def latest(path: Path, workspace: str) -> list[dict]:
    """Each bidder's most recent connection, plus other countries they used in the last week."""
    if not Path(path).exists():
        return []
    with closing(_connect(path)) as conn:
        rows = conn.execute("""SELECT bidder_id,ip,country,region,city,vpn,last_seen FROM bidder_visits
            WHERE workspace=? AND last_seen>=? ORDER BY bidder_id,last_seen DESC""",
            (workspace, time.time() - RETENTION_SECONDS)).fetchall()
    out: dict[int, dict] = {}
    for row in rows:
        current = out.get(row["bidder_id"])
        if current is None:
            out[row["bidder_id"]] = {**dict(row), "recent_foreign": []}
        elif (row["country"] and row["country"] not in ("US", current["country"]) and row["country"] not in current["recent_foreign"]
              and row["last_seen"] >= time.time() - RECENT_SECONDS):
            current["recent_foreign"].append(row["country"])
    return list(out.values())


def forget(path: Path, workspace: str, bidder_id: int) -> None:
    """Drop a seat's sign-in history when a different person takes it over."""
    if Path(path).exists():
        with closing(_connect(path)) as conn, conn:
            conn.execute("DELETE FROM bidder_visits WHERE workspace=? AND bidder_id=?", (workspace, bidder_id))
            conn.execute("DELETE FROM bidder_presence WHERE workspace=? AND bidder_id=?", (workspace, bidder_id))


def timeline(path: Path, workspace: str, day=None) -> dict:
    """Where each bidder was connected from during one Chicago day, as merged time segments."""
    from datetime import date, datetime, time as clock, timedelta, timezone
    from zoneinfo import ZoneInfo
    zone = ZoneInfo("America/Chicago")
    day = day or datetime.now(zone).date()
    start = datetime.combine(day, clock.min, zone).timestamp()
    end = datetime.combine(day + timedelta(days=1), clock.min, zone).timestamp()
    rows, since = [], None
    if Path(path).exists():
        with closing(_connect(path)) as conn:
            rows = conn.execute("""SELECT bidder_id,slot,country,vpn,city,ip FROM bidder_presence
                WHERE workspace=? AND slot>=? AND slot<? ORDER BY bidder_id,slot""",
                (workspace, int(start // SLOT_SECONDS), int(end // SLOT_SECONDS))).fetchall()
            first = conn.execute("SELECT MIN(slot) FROM bidder_presence WHERE workspace=?", (workspace,)).fetchone()[0]
        if first is not None:
            since = datetime.fromtimestamp(first * SLOT_SECONDS, zone).date().isoformat()
    bidders: dict[int, list] = {}
    for row in rows:
        begin, finish = row["slot"] * SLOT_SECONDS, (row["slot"] + 1) * SLOT_SECONDS
        segments = bidders.setdefault(row["bidder_id"], [])
        last = segments[-1] if segments else None
        if last and (last["country"], last["vpn"]) == (row["country"], row["vpn"]) and begin - last["end"] <= SLOT_SECONDS:
            last["end"] = finish
        else:
            segments.append({"start": begin, "end": finish, "country": row["country"], "vpn": row["vpn"], "city": row["city"], "ip": row["ip"]})
    stamp = lambda value: datetime.fromtimestamp(value, timezone.utc).isoformat()
    return {"day": day.isoformat(), "start": stamp(start), "end": stamp(end), "history_since": since,
            "bidders": [{"bidder_id": who, "segments": [{**s, "start": stamp(s["start"]), "end": stamp(s["end"])} for s in segments]}
                        for who, segments in bidders.items()]}
