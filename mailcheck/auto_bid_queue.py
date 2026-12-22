"""Workspace-backed Auto Bid queue. Native sheet edits and queue events share one commit."""
import json
import re
import time
import uuid
from datetime import datetime, timezone
from urllib.parse import parse_qs, urlsplit

from . import native_sourcing as sheets
from . import sourcing_filters as filters
from .db import atomic_write
from .sourcing_postings import specification

LEASE_SECONDS = 120
SCHEMA = """
CREATE TABLE IF NOT EXISTS auto_bid_accounts (
 account_id INTEGER NOT NULL, generation TEXT NOT NULL, stream TEXT NOT NULL UNIQUE,
 mode TEXT NOT NULL DEFAULT 'disabled', PRIMARY KEY(account_id,generation)
);
CREATE TABLE IF NOT EXISTS auto_bid_jobs (
 id TEXT PRIMARY KEY, account_id INTEGER NOT NULL, generation TEXT NOT NULL,
 posting_key TEXT NOT NULL, source TEXT NOT NULL, source_job_id TEXT, company TEXT NOT NULL,
 role TEXT NOT NULL, url TEXT NOT NULL, variant TEXT NOT NULL, tab_id INTEGER, native_row TEXT UNIQUE,
 status TEXT NOT NULL, reason TEXT, attempt TEXT, owner TEXT, mode TEXT, lease REAL,
 category TEXT NOT NULL DEFAULT 'one-page',
 UNIQUE(account_id,generation,posting_key)
);
CREATE UNIQUE INDEX IF NOT EXISTS auto_bid_source_id
 ON auto_bid_jobs(account_id,generation,source,source_job_id) WHERE source_job_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS auto_bid_tab ON auto_bid_jobs(tab_id);
CREATE TABLE IF NOT EXISTS auto_bid_events (
 seq INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, generation TEXT NOT NULL,
 job_id TEXT, status TEXT, reason TEXT, attempt TEXT, actor TEXT, operation TEXT, digest TEXT,
 response TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
 UNIQUE(account_id,generation,operation)
);
CREATE INDEX IF NOT EXISTS auto_bid_feed ON auto_bid_events(account_id,generation,seq) WHERE status IS NOT NULL;
"""


def install_triggers(conn):
    # Retain the original row identity even when SQLite cascades away the editor row.
    for verb, condition in (("INSERT", ""), ("UPDATE", " WHEN OLD.status IS NOT NEW.status OR OLD.reason IS NOT NEW.reason")):
        conn.execute(f"""CREATE TRIGGER IF NOT EXISTS auto_bid_feed_{verb.lower()} AFTER {verb} ON auto_bid_jobs{condition}
            BEGIN INSERT INTO auto_bid_events(account_id,generation,job_id,status,reason,attempt,actor)
            VALUES(NEW.account_id,NEW.generation,NEW.id,NEW.status,NEW.reason,NEW.attempt,NEW.owner); END""")
    for name, event, where, reason in [
        ("row_deleted","BEFORE DELETE ON native_rows","native_row=OLD.id","row_deleted"),
        ("sheet_archived","AFTER UPDATE OF archived ON native_tabs WHEN NEW.archived=1","tab_id=NEW.id","sheet_archived"),
        ("identity_edited","AFTER UPDATE OF value ON native_cells WHEN NEW.value!=OLD.value AND EXISTS "
         "(SELECT 1 FROM native_columns WHERE id=NEW.column_id AND kind IN ('company','role','link'))",
         "native_row=NEW.row_id","row_edited"),
        *[(f"row_checked_{verb.lower()}",f"AFTER {verb} ON native_cells WHEN NEW.value='true' AND EXISTS "
           "(SELECT 1 FROM native_columns WHERE id=NEW.column_id AND kind='check')","native_row=NEW.row_id","row_checked")
          for verb in ("INSERT","UPDATE")],
    ]:
        conn.execute(f"""CREATE TRIGGER IF NOT EXISTS auto_bid_{name} {event}
            BEGIN UPDATE auto_bid_jobs
              SET status=CASE WHEN status IN ('queued','claimed') THEN 'cancelled' ELSE 'needs_verification' END,
                  reason='{reason}', lease=NULL
              WHERE {where} AND status IN ('queued','claimed','exposed','submitting','needs_verification'); END""")


class QueueError(ValueError):
    def __init__(self, code, status_code=409):
        self.code = code
        self.status_code = status_code
        super().__init__(code)


def _uuid(value):
    try:
        return str(uuid.UUID(value))
    except (ValueError, AttributeError, TypeError):
        raise QueueError("invalid_operation_id", 422) from None


def _account(conn, account_id):
    row = conn.execute("SELECT created_at,enabled FROM accounts WHERE id=?", (account_id,)).fetchone()
    if not row:
        raise QueueError("account_not_found", 404)
    return row


def _assigned(conn, account_id):
    day = sheets._chicago_today()
    return [r[0] for r in conn.execute("""SELECT DISTINCT p.id FROM bidder_assignments s
        JOIN bidders p ON p.id=s.bidder_id WHERE s.account_id=? AND s.start_date<=?
        AND (s.end_date IS NULL OR s.end_date>=?) AND p.removed_at IS NULL
        AND (p.disabled_at IS NULL OR p.disabled_at>?)""", (account_id,day,day,day))]


def credential_scope(conn, account_id, bidder_id):
    account = _account(conn, account_id)
    if not account["enabled"] or bidder_id not in _assigned(conn, account_id):
        raise QueueError("assignment_inactive", 403)
    return account["created_at"]


def _scope(conn, account_id, bidder_id, account_generation):
    if bidder_id is None:
        account = _account(conn, account_id)
        if not account["enabled"]:
            raise QueueError("account_disabled",403)
        generation = account["created_at"]
    else:
        generation = credential_scope(conn, account_id, bidder_id)
    if (bidder_id is not None or account_generation is not None) and generation != account_generation:
        raise QueueError("account_generation_mismatch", 403)
    return generation


def get_mode(conn, account_id):
    gen = _account(conn, account_id)["created_at"]
    row = conn.execute("SELECT mode FROM auto_bid_accounts WHERE account_id=? AND generation=?", (account_id,gen)).fetchone()
    return row[0] if row else "disabled"


def _expire(conn, account_id, gen):
    conn.execute("""UPDATE auto_bid_jobs SET status='queued',reason='lease_expired',attempt=NULL,owner=NULL,mode=NULL,lease=NULL
        WHERE account_id=? AND generation=? AND status='claimed' AND lease<=?""",(account_id,gen,time.time()))


def set_mode(conn, account_id, mode):
    with atomic_write(conn):
        gen = _account(conn, account_id)["created_at"]
        current = get_mode(conn, account_id)
        if mode not in ("disabled","draining","pilot"):
            raise QueueError("invalid_mode",422)
        if current == mode:
            return current
        if (current,mode) in (("pilot","disabled"),("disabled","draining")):
            raise QueueError("invalid_mode_transition")
        _expire(conn, account_id, gen)
        if mode == "disabled" and conn.execute("""SELECT 1 FROM auto_bid_jobs WHERE account_id=? AND generation=?
                AND status IN ('claimed','exposed','submitting','needs_verification') LIMIT 1""",(account_id,gen)).fetchone():
            raise QueueError("unresolved_attempts")
        conn.execute("""INSERT INTO auto_bid_accounts(account_id,generation,stream,mode) VALUES(?,?,?,?)
            ON CONFLICT(account_id,generation) DO UPDATE SET mode=excluded.mode""",(account_id,gen,uuid.uuid4().hex,mode))
        return mode


def _pilot(conn, account_id):
    if get_mode(conn, account_id) != "pilot":
        raise QueueError("pilot_inactive")


def _tab(conn, account_id, bidder_id=None):
    owners = _assigned(conn, account_id)
    if bidder_id is None and len(owners)==1:
        bidder_id = owners[0]
    if bidder_id not in owners:
        raise QueueError("assignment_inactive",403)
    tab = conn.execute("""SELECT t.* FROM native_tabs t JOIN native_books b ON b.id=t.book_id
        WHERE t.account_id=? AND b.bidder_id=? AND t.archived=0""",(account_id,bidder_id)).fetchone()
    if not tab:
        raise QueueError("sourcing_sheet_unavailable")
    return tab


def _replay(conn, account_id, generation, operation, payload):
    row = conn.execute("""SELECT digest,response FROM auto_bid_events WHERE account_id=? AND generation=?
        AND operation=?""",(account_id,generation,operation)).fetchone()
    if row:
        if row["digest"] != sheets.fingerprint(payload):
            raise QueueError("idempotency_conflict")
        return json.loads(row["response"])
    return None


def _remember(conn, account_id, gen, operation, payload, result, actor):
    conn.execute("""INSERT INTO auto_bid_events(account_id,generation,operation,digest,response,actor,job_id,attempt)
        VALUES(?,?,?,?,?,?,?,?)""",(account_id,gen,operation,sheets.fingerprint(payload),json.dumps(result),
                                    actor,result.get("queueItemId"),result.get("attemptId")))
    return result


def _text(value, length):
    return isinstance(value,str) and 0<len(value.strip())<=length and not any(ord(c)<32 for c in value)


def _destination(url):
    if not _text(url, 2048) or url.strip()!=url or "\\" in url:
        return None
    spec = specification(url)
    if not spec or spec[0] not in ("greenhouse","lever","ashby"):
        return None
    parts = urlsplit(url)
    provider, org, jid = spec
    path = parts.path.rstrip("/")
    if provider=="greenhouse":
        if path in ("/embed/job_app","/embed/job_board"):
            if path!="/embed/job_app" or any(len(parse_qs(parts.query).get(k,[]))!=1 for k in ("for","token")):
                return None
        elif path!=f"/{org}/jobs/{jid}":
            return None
        canonical = f"https://job-boards.greenhouse.io/{org}/jobs/{jid}"
    else:
        # The native metadata extractor accepts extra path components for discovery.
        if not re.fullmatch(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}",jid):
            return None
        suffix = "application" if provider == "ashby" else "apply"
        if path.lower() not in (f"/{org}/{jid}".lower(), f"/{org}/{jid}/{suffix}".lower()):
            return None
        canonical = f"https://{parts.hostname.lower()}/{org}/{jid}/{suffix}"
    return spec,canonical


def _destination_complex(url):
    if not _text(url, 2048) or url.strip()!=url or "\\" in url:
        return None
    parts = urlsplit(url)
    if parts.scheme!="https" or not parts.hostname or parts.username or parts.password:
        return None
    return url


def _rules(conn, account_id):
    return ([(filters.company_key(x),x) for x in filters.companies(conn)],
            [(filters.role_key(x),x) for x in filters.roles(conn,account_id)])


def _rule(rules,company,role):
    for (items, normalized, reason) in ((rules[0],filters.company_key(company),"blocked_company"),
                                        (rules[1],filters.role_key(role),"blocked_role")):
        for key, original in items:
            if key in normalized:
                return {"reason":reason,"matchedRule":original}
    return None


def _native_history(conn, account_id):
    cutoff = time.time() - sheets.LINK_RETENTION_SECONDS
    rows = conn.execute("""SELECT v.value AS url,r.id,
          EXISTS(SELECT 1 FROM native_cells value JOIN native_columns c ON c.id=value.column_id
                 WHERE value.row_id=r.id AND c.kind='check' AND value.value='true') AS checked
        FROM native_tabs t JOIN native_rows r ON r.tab_id=t.id JOIN native_columns col ON col.tab_id=t.id AND col.kind='link'
        JOIN native_cells v ON v.column_id=col.id AND v.row_id=r.id WHERE t.account_id=? AND trim(v.value)!=''
          AND COALESCE(r.link_updated_at,r.created_at,?)>=?""",(account_id,cutoff,cutoff))
    history = {}
    for row in rows:
        key = filters.link_key(row["url"])
        history[key] = history.get(key,False) or bool(row["checked"])
    return history


def _history(conn, account_id):
    from .confirmation_counts import receipt_references
    found = set()
    for row in conn.execute("""SELECT company,job_refs FROM application_receipts WHERE account_id=?
        AND category IN ('application_ack','interview_invite','rejection') AND job_refs!='[]'""",(account_id,)):
        company = filters.company_key(row["company"])
        if company:
            found.update((company,ref) for ref in receipt_references(row["job_refs"]))
    return found


def _duplicate(row):
    reason = {"submitted":"previously_applied", "needs_verification":"needs_verification"}.get(row["status"],"already_queued")
    return {"reason":reason,"queueItemId":row["id"]}


def ingest(conn, account_id, payload, *, bidder_id=None, account_generation=None, device_id=None):
    batch = _uuid(payload.get("batchId"))
    source = payload.get("source")
    jobs = payload.get("jobs")
    if source not in ("jobright","manual") or not isinstance(jobs,list) or not 1<=len(jobs)<=100:
        raise QueueError("invalid_batch",422)
    with atomic_write(conn):
        gen = _scope(conn,account_id,bidder_id,account_generation)
        identity = ["ingest",device_id,payload]
        prior = _replay(conn,account_id,gen,batch,identity)
        if prior is not None:
            return prior
        _pilot(conn,account_id)
        tab = _tab(conn,account_id,bidder_id)
        rules = _rules(conn,account_id)
        native = _native_history(conn,account_id)
        receipts = _history(conn,account_id)
        accepted, skipped, incoming, seen, clients = [], [], [], {}, set()
        for job in jobs:
            if not isinstance(job,dict) or not _text(job.get("clientItemId"),200) or job["clientItemId"] in clients:
                raise QueueError("invalid_client_item_id",422)
            client = job["clientItemId"]
            clients.add(client)
            company,role = job.get("company"),job.get("role")
            destination = _destination(job.get("applyUrl"))
            source_id = job.get("sourceJobId")
            problem = None
            if not _text(company,200) or not _text(role,500) or (source_id is not None and not _text(source_id,200)):
                problem = {"reason":"invalid_job"}
            elif not destination or job.get("applicationType")!="one-page" or job.get("applicationVariant") not in ("hosted","greenhouse_embed") or (job["applicationVariant"]=="greenhouse_embed" and destination[0][0]!="greenhouse"):
                problem = {"reason":"unsupported_application"}
            else:
                spec,url = destination
                key = filters.link_key(url)
                problem = _rule(rules,company,role)
                if not problem and source_id:
                    alias = conn.execute("""SELECT posting_key FROM auto_bid_jobs WHERE account_id=? AND generation=?
                        AND source=? AND source_job_id=?""",(account_id,gen,source,source_id)).fetchone()
                    if alias and alias[0]!=key:
                        problem={"reason":"posting_identity_conflict"}
                if not problem and key in seen:
                    problem={"reason":"duplicate_in_batch","queueItemId":seen[key]}
                if not problem:
                    prior_job=conn.execute("SELECT id,status FROM auto_bid_jobs WHERE account_id=? AND generation=? AND posting_key=?",(account_id,gen,key)).fetchone()
                    if prior_job:
                        problem=_duplicate(prior_job)
                    elif (filters.company_key(company),spec[2].casefold()) in receipts or native.get(key):
                        problem={"reason":"previously_applied"}
                    elif key in native:
                        problem={"reason":"already_queued"}
            if problem:
                skipped.append({"clientItemId":client,**problem})
                continue
            item=str(uuid.uuid4())
            seen[key]=item
            conn.execute("""INSERT INTO auto_bid_jobs(id,account_id,generation,posting_key,source,source_job_id,company,role,url,variant,tab_id,status)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,'queued')""",(item,account_id,gen,key,source,source_id,company.strip(),role.strip(),url,job["applicationVariant"],tab["id"]))
            incoming.append((item,company.strip(),role.strip(),url))
            accepted.append({"clientItemId":client,"queueItemId":item,"status":"queued"})
        if incoming:
            _dock(conn,tab,incoming)
        return _remember(conn,account_id,gen,batch,identity,{"batchId":batch,"accepted":accepted,"skipped":skipped},device_id)


def ingest_complex(conn, account_id, payload, *, bidder_id=None, account_generation=None, device_id=None):
    # Complex/other links are never auto-submitted: a dock to the bidder's
    # sheet is the whole job, so each item lands 'submitted' immediately
    # instead of entering the claim/expose/outcome state machine above.
    batch = _uuid(payload.get("batchId"))
    source = payload.get("source")
    jobs = payload.get("jobs")
    if source not in ("jobright","manual") or not isinstance(jobs,list) or not 1<=len(jobs)<=100:
        raise QueueError("invalid_batch",422)
    with atomic_write(conn):
        gen = _scope(conn,account_id,bidder_id,account_generation)
        identity = ["ingest_complex",device_id,payload]
        prior = _replay(conn,account_id,gen,batch,identity)
        if prior is not None:
            return prior
        tab = _tab(conn,account_id,bidder_id)
        rules = _rules(conn,account_id)
        native = _native_history(conn,account_id)
        accepted, skipped, incoming, seen, clients = [], [], [], {}, set()
        for job in jobs:
            if not isinstance(job,dict) or not _text(job.get("clientItemId"),200) or job["clientItemId"] in clients:
                raise QueueError("invalid_client_item_id",422)
            client = job["clientItemId"]
            clients.add(client)
            company,role = job.get("company"),job.get("role")
            url = _destination_complex(job.get("applyUrl"))
            source_id = job.get("sourceJobId")
            problem = None
            if not _text(company,200) or not _text(role,500) or (source_id is not None and not _text(source_id,200)):
                problem = {"reason":"invalid_job"}
            elif not url or job.get("applicationType")!="complex":
                problem = {"reason":"unsupported_application"}
            else:
                key = filters.link_key(url)
                problem = _rule(rules,company,role)
                if not problem and source_id:
                    alias = conn.execute("""SELECT posting_key FROM auto_bid_jobs WHERE account_id=? AND generation=?
                        AND source=? AND source_job_id=?""",(account_id,gen,source,source_id)).fetchone()
                    if alias and alias[0]!=key:
                        problem={"reason":"posting_identity_conflict"}
                if not problem and key in seen:
                    problem={"reason":"duplicate_in_batch","queueItemId":seen[key]}
                if not problem:
                    prior_job=conn.execute("SELECT id,status FROM auto_bid_jobs WHERE account_id=? AND generation=? AND posting_key=?",(account_id,gen,key)).fetchone()
                    if prior_job:
                        problem=_duplicate(prior_job)
                    elif key in native:
                        problem={"reason":"already_queued"}
            if problem:
                skipped.append({"clientItemId":client,**problem})
                continue
            item=str(uuid.uuid4())
            seen[key]=item
            conn.execute("""INSERT INTO auto_bid_jobs(id,account_id,generation,posting_key,source,source_job_id,company,role,url,variant,tab_id,status,category)
                VALUES(?,?,?,?,?,?,?,?,?,?,?,'submitted','complex')""",
                (item,account_id,gen,key,source,source_id,company.strip(),role.strip(),url,"hosted",tab["id"]))
            incoming.append((item,company.strip(),role.strip(),url))
            accepted.append({"clientItemId":client,"queueItemId":item,"status":"submitted"})
        if incoming:
            _dock(conn,tab,incoming)
        return _remember(conn,account_id,gen,batch,identity,{"batchId":batch,"accepted":accepted,"skipped":skipped},device_id)


def _dock(conn,tab,jobs):
    from .sourcing_structure import insert_rows
    columns={r["kind"]:r["id"] for r in conn.execute("SELECT id,kind FROM native_columns WHERE tab_id=?",(tab["id"],))}
    if not {"company","role","link","check"} <= columns.keys():
        raise QueueError("sourcing_sheet_unavailable")
    rows=insert_rows(conn,tab["id"],len(jobs),work_date=sheets._chicago_today())
    for rid,(item,company,role,url) in zip(rows,jobs):
        conn.executemany("INSERT INTO native_cells(row_id,column_id,value) VALUES(?,?,?)",
                         [(rid,columns[k],v) for k,v in (("company",company),("role",role),("link",url))])
        conn.execute("UPDATE auto_bid_jobs SET native_row=? WHERE id=?",(rid,item))
    sheets.compact_blank_rows(conn,tab["id"])
    sheets.sync_created(conn,tab["id"])
    conn.execute("UPDATE native_tabs SET revision=revision+1,structure_revision=structure_revision+1,updated_at=? WHERE id=?",(time.time(),tab["id"]))


def _job(conn,account_id,gen,item):
    row=conn.execute("SELECT * FROM auto_bid_jobs WHERE id=? AND account_id=? AND generation=?",(item,account_id,gen)).fetchone()
    if not row:
        raise QueueError("queue_item_not_found",404)
    return row


def _eligible(conn,job,bidder_id):
    _pilot(conn,job["account_id"])
    tab=conn.execute("""SELECT t.*,b.bidder_id FROM native_tabs t JOIN native_books b ON b.id=t.book_id
        WHERE t.id=? AND t.account_id=? AND t.archived=0""", (job["tab_id"],job["account_id"])).fetchone()
    if not tab or tab["bidder_id"] not in _assigned(conn,job["account_id"]):
        raise QueueError("assignment_changed")
    rule=_rule(_rules(conn,job["account_id"]),job["company"],job["role"])
    if rule:
        raise QueueError(rule["reason"])
    destination=_destination(job["url"])
    if not destination:
        raise QueueError("unsupported_application")
    row=conn.execute("SELECT created_at FROM native_rows WHERE id=? AND tab_id=?",(job["native_row"],tab["id"])).fetchone()
    if not row or row["created_at"] is None or row["created_at"] <= time.time()-sheets.LIFETIME_SECONDS:
        raise QueueError("row_unavailable")
    cells={r["kind"]:r["value"] for r in conn.execute("""SELECT col.kind,c.value FROM native_cells c
        JOIN native_columns col ON col.id=c.column_id WHERE c.row_id=?""",(job["native_row"],))}
    if cells.get("check")=="true" or any(cells.get(k)!=job[v] for k,v in (("link","url"),("company","company"),("role","role"))):
        raise QueueError("row_changed")
    if (filters.company_key(job["company"]),destination[0][2].casefold()) in _history(conn,job["account_id"]):
        raise QueueError("previously_applied")


def _reply(job):
    data={"queueItemId":job["id"],"attemptId":job["attempt"],"status":job["status"]}
    if job["lease"] is not None:
        data["leaseExpiresAt"]=datetime.fromtimestamp(job["lease"],timezone.utc).isoformat()
    return data


def _transition(conn,job,status,reason,*,attempt,owner,mode,lease=None):
    conn.execute("""UPDATE auto_bid_jobs SET status=?,reason=?,attempt=?,owner=?,mode=?,lease=? WHERE id=?""",
                 (status,reason,attempt,owner,mode,lease,job["id"]))
    return _job(conn,job["account_id"],job["generation"],job["id"])


def _move(conn,job,status,reason=None):
    return _transition(conn,job,status,reason,attempt=job["attempt"],owner=job["owner"],mode=job["mode"])


def _release(conn,job):
    # An invalidated exposed job may be reconciled, but cannot be made runnable again.
    status = "cancelled" if job["reason"] in ("row_checked","row_deleted","row_edited","sheet_archived") else "queued"
    return _transition(conn,job,status,job["reason"] if status=="cancelled" else None,attempt=None,owner=None,mode=None)


def _attempt(job, attempt, owner, *, admin=False):
    if not attempt or job["attempt"]!=attempt or (job["owner"]!=owner and not admin):
        raise QueueError("attempt_conflict")


def claim(conn, account_id, queue_item_id, payload, *, bidder_id=None, account_generation=None, device_id=None):
    op=_uuid(payload.get("operationId"))
    action=payload.get("action")
    mode=payload.get("mode") or "single"
    if action not in ("claim","renew","expose","begin","release") or mode not in ("single","auto"):
        raise QueueError("invalid_claim",422)
    if not device_id:
        raise QueueError("device_required",403)
    owner="device:"+device_id
    with atomic_write(conn):
        gen=_scope(conn,account_id,bidder_id,account_generation)
        _expire(conn,account_id,gen)
        job=_job(conn,account_id,gen,queue_item_id)
        identity=["claim",queue_item_id,owner,payload]
        prior=_replay(conn,account_id,gen,op,identity)
        if action!="release":
            _eligible(conn,job,bidder_id)
        if prior is not None:
            if action!="release" and (job["attempt"]!=prior["attemptId"] or job["status"]!=prior["status"]):
                raise QueueError("attempt_superseded")
            return prior
        if action=="claim":
            if job["status"]!="queued":
                raise QueueError("item_unavailable")
            job=_transition(conn,job,"claimed",None,attempt=str(uuid.uuid4()),owner=owner,mode=mode,lease=time.time()+LEASE_SECONDS)
        else:
            _attempt(job,payload.get("attemptId"),owner)
            expected="exposed" if action=="begin" else "claimed"
            if job["status"]!=expected or action=="begin" and job["mode"]!="auto":
                raise QueueError("attempt_state_conflict")
            if action=="renew":
                job=_transition(conn,job,"claimed",None,attempt=job["attempt"],owner=owner,mode=job["mode"],lease=time.time()+LEASE_SECONDS)
            elif action=="release":
                job=_release(conn,job)
            else:
                job=_move(conn,job,"submitting" if action=="begin" else "exposed")
        result=_reply(job)
        if action=="release":
            result["attemptId"]=payload["attemptId"]
        return _remember(conn,account_id,gen,op,identity,result,owner)


def _legacy(conn,account_id,gen,payload):
    if get_mode(conn,account_id)!="disabled":
        raise QueueError("legacy_requires_disabled")
    result=payload.get("outcome")
    if result not in ("submitted","needs_verification"):
        raise QueueError("invalid_outcome",422)
    dest=_destination(payload.get("applyUrl"))
    if not dest:
        raise QueueError("unsupported_application",422)
    spec,url=dest
    key=filters.link_key(url)
    existing=conn.execute("SELECT * FROM auto_bid_jobs WHERE account_id=? AND generation=? AND posting_key=?",
                          (account_id,gen,key)).fetchone()
    if not existing:
        item=str(uuid.uuid4())
        conn.execute("""INSERT INTO auto_bid_jobs(id,account_id,generation,posting_key,source,company,role,url,variant,status,reason)
            VALUES(?,?,?,?,'legacy','','',?,'hosted',?,'legacy_reconciliation')""",(item,account_id,gen,key,url,result))
    else:
        item=existing["id"]
        if existing["status"]!="submitted":
            _move(conn,existing,result,"legacy_reconciliation")
    return {"queueItemId":item,"status":_job(conn,account_id,gen,item)["status"]}


def _finish(conn,job,result,evidence,*,admin=False,manual=False):
    status=job["status"]
    if status not in ("claimed","exposed","submitting","needs_verification"):
        raise QueueError("attempt_state_conflict")
    if result=="not_submitted":
        if admin and evidence=="operator_reconciliation":
            return _release(conn,job)
        if (status,evidence) not in (("claimed","before_exposure"),("exposed","no_click_tab_closed")):
            raise QueueError("dispatch_unresolved")
        return _release(conn,job)
    if result=="needs_verification" and evidence in ("ambiguous_dispatch","operator_reconciliation") and status!="claimed":
        return _move(conn,job,"needs_verification",job["reason"] or "ambiguous_dispatch")
    if result=="submitted" and evidence in ("browser_confirmation","operator_reconciliation") and status!="claimed":
        return _move(conn,job,"submitted",evidence)
    raise QueueError("invalid_evidence",422)


def outcome(conn,account_id,payload,*,bidder_id=None,account_generation=None,device_id=None):
    event=_uuid(payload.get("eventId"))
    if not device_id:
        raise QueueError("device_required",403)
    owner="device:"+device_id
    with atomic_write(conn):
        gen=_scope(conn,account_id,bidder_id,account_generation)
        identity=["outcome",owner,payload]
        prior=_replay(conn,account_id,gen,event,identity)
        if prior is not None:
            return prior
        if payload.get("action")=="legacy_reconciliation":
            result=_legacy(conn,account_id,gen,payload)
        else:
            job=_job(conn,account_id,gen,payload.get("queueItemId"))
            _attempt(job,payload.get("attemptId"),owner)
            evidence=payload.get("evidence")
            if evidence not in ("browser_confirmation","ambiguous_dispatch","no_click_tab_closed","before_exposure"):
                raise QueueError("invalid_evidence",422)
            changed=_finish(conn,job,payload.get("outcome"),evidence)
            result=_reply(changed)|{"attemptId":job["attempt"]}
        return _remember(conn,account_id,gen,event,identity,result,owner)


def confirm_receipt(conn, row_id, message_id):
    from .confirmation_counts import receipt_references
    job = conn.execute("SELECT * FROM auto_bid_jobs WHERE native_row=?", (row_id,)).fetchone()
    if not job or job["status"] == "submitted":
        return
    receipt = conn.execute("""SELECT company,job_refs FROM application_receipts
        WHERE account_id=? AND message_id=?""", (job["account_id"], message_id)).fetchone()
    destination = _destination(job["url"])
    if (receipt and destination and filters.company_key(receipt["company"]) == filters.company_key(job["company"])
            and destination[0][2].casefold() in receipt_references(receipt["job_refs"])):
        _move(conn, job, "submitted", "mailbox_confirmation")


def row_statuses(conn,tab_id):
    return {r["native_row"]:{"queueItemId":r["id"],"status":r["status"],"source":r["source"],"category":r["category"],
            **{k:r[v] for k,v in (("mode","mode"),("reason","reason"),("attemptId","attempt")) if r[v]}}
        for r in conn.execute("""SELECT j.* FROM auto_bid_jobs j JOIN native_rows r ON r.id=j.native_row
            WHERE j.tab_id=? AND r.tab_id=j.tab_id""",(tab_id,))}


def _manual_job(conn,tab,row_id):
    return conn.execute("""SELECT j.* FROM auto_bid_jobs j JOIN accounts a ON a.id=j.account_id AND a.created_at=j.generation
        WHERE j.tab_id=? AND j.native_row=? AND j.account_id=?""",(tab["id"],row_id,tab["account_id"])).fetchone()


def _operator_id(conn,job,operator,*,recovery=False):
    if not isinstance(operator,str):
        raise QueueError("operator_required",403)
    if operator.startswith("admin:"):
        return None
    if not re.fullmatch(r"bidder:\d+",operator):
        raise QueueError("operator_required",403)
    bidder=int(operator.split(":")[1])
    credential_scope(conn,job["account_id"],bidder)
    owner=conn.execute("SELECT b.bidder_id FROM native_tabs t JOIN native_books b ON b.id=t.book_id WHERE t.id=?",(job["tab_id"],)).fetchone()
    if not owner or owner[0]!=bidder:
        raise QueueError("operator_scope",403)
    return bidder


def manual_open(conn,tab,row_id,job_created_at,operation_id,operator):
    with atomic_write(conn):
        job=_manual_job(conn,tab,row_id)
        if job is None or job["category"] == "complex":
            return None
        op=_uuid(operation_id)
        a,gen=job["account_id"],job["generation"]
        bidder=_operator_id(conn,job,operator)
        _expire(conn,a,gen)
        job=_job(conn,a,gen,job["id"])
        _eligible(conn,job,bidder)
        identity=["manual_open",operator,tab["id"],row_id,job_created_at]
        prior=_replay(conn,a,gen,op,identity)
        if prior is not None:
            if job["attempt"]!=prior["attemptId"] or job["status"]!="exposed":
                raise QueueError("attempt_superseded")
            return prior
        if job["status"]!="queued":
            raise QueueError("item_unavailable")
        if not sheets.mark_link_opened(conn,tab,row_id,job_created_at):
            raise QueueError("row_changed")
        job=_transition(conn,job,"exposed",None,attempt=str(uuid.uuid4()),owner=operator,mode="manual")
        return _remember(conn,a,gen,op,identity,_reply(job)|{"applyUrl":job["url"]},operator)


def _resolve(conn,job,payload,operator):
    op=_uuid(payload.get("operationId"))
    _operator_id(conn,job,operator,recovery=True)
    a,gen=job["account_id"],job["generation"]
    identity=["manual_outcome",job["id"],operator,payload]
    prior=_replay(conn,a,gen,op,identity)
    if prior is not None:
        return prior
    admin=operator.startswith("admin:")
    _attempt(job,payload.get("attemptId"),operator,admin=admin)
    outcome=payload.get("outcome")
    evidence=payload.get("evidence") or {"submitted":"browser_confirmation","needs_verification":"ambiguous_dispatch",
                                         "not_submitted":"no_click_tab_closed"}.get(outcome)
    if evidence=="operator_reconciliation" and not admin:
        raise QueueError("operator_scope",403)
    changed=_finish(conn,job,outcome,evidence,admin=admin,manual=True)
    return _remember(conn,a,gen,op,identity,_reply(changed)|{"attemptId":job["attempt"]},operator)


def manual_outcome(conn,tab,row_id,payload,operator):
    with atomic_write(conn):
        job=_manual_job(conn,tab,row_id)
        if not job:
            raise QueueError("queue_item_not_found",404)
        return _resolve(conn,job,payload,operator)


def reconcile(conn,account_id,queue_item_id,payload,operator):
    with atomic_write(conn):
        if not isinstance(operator,str) or not operator.startswith("admin:"):
            raise QueueError("operator_scope",403)
        gen=_account(conn,account_id)["created_at"]
        return _resolve(conn,_job(conn,account_id,gen,queue_item_id),payload,operator)


def _refresh_waiting(conn, account_id, generation):
    rules = _rules(conn, account_id)
    expiry = time.time() - sheets.LIFETIME_SECONDS
    rows = conn.execute("""SELECT j.*,r.created_at FROM auto_bid_jobs j
        LEFT JOIN native_rows r ON r.id=j.native_row
        WHERE j.account_id=? AND j.generation=? AND j.status IN ('queued','claimed')""",
        (account_id,generation)).fetchall()
    for row in rows:
        blocked = _rule(rules, row["company"], row["role"])
        reason = blocked["reason"] if blocked else None
        if not reason and (row["created_at"] is None or row["created_at"] <= expiry):
            reason = "row_unavailable"
        if reason:
            _transition(conn, row, "cancelled", reason, attempt=None, owner=None, mode=None)


def changes(conn,account_id,cursor="",limit=100,*,bidder_id=None,account_generation=None,device_id=None):
    if type(limit) is not int or not 1<=limit<=200:
        raise QueueError("invalid_limit",422)
    with atomic_write(conn):
        gen=_scope(conn,account_id,bidder_id,account_generation)
        meta=conn.execute("SELECT stream,mode FROM auto_bid_accounts WHERE account_id=? AND generation=?",(account_id,gen)).fetchone()
        if not meta or meta["mode"]=="disabled":
            raise QueueError("pilot_inactive")
        seq=0
        if cursor not in ("",None,0):
            if not isinstance(cursor,str) or not re.fullmatch(re.escape(meta["stream"])+r"\.[0-9]{1,18}",cursor):
                raise QueueError("cursor_reset_required")
            seq=int(cursor.split(".")[1])
        latest = conn.execute("SELECT coalesce(max(seq),0) FROM auto_bid_events WHERE account_id=? AND generation=?",
                              (account_id, gen)).fetchone()[0]
        if seq > latest:
            raise QueueError("cursor_reset_required")
        _expire(conn,account_id,gen)
        _refresh_waiting(conn,account_id,gen)
        rows=conn.execute("""SELECT e.seq,e.status,e.reason,j.id,j.company,j.role,j.url,j.variant
            FROM auto_bid_events e JOIN auto_bid_jobs j ON j.id=e.job_id WHERE e.account_id=? AND e.generation=?
            AND e.status IS NOT NULL AND e.seq>? ORDER BY e.seq LIMIT ?""",(account_id,gen,seq,limit+1)).fetchall()
        page=[]
        for r in rows[:limit]:
            seq=r["seq"]
            change={"queueItemId":r["id"],"status":r["status"]}
            if r["reason"]:
                change["reason"]=r["reason"]
            if r["status"]=="queued":
                change.update(company=r["company"],role=r["role"],applyUrl=r["url"],applicationType="one-page",applicationVariant=r["variant"])
            page.append(change)
        return {"changes":page,"nextCursor":f"{meta['stream']}.{seq}","hasMore":len(rows)>limit}
