"""Filter incoming job rows only; account history remains untouched."""
import json
import re
import time
import unicodedata
from datetime import datetime, timezone
from urllib.parse import urlsplit, urlunsplit, parse_qsl, urlencode


def normalize_job_cell(value,kind):
    """Flatten cell-internal line breaks after row/column parsing, never before."""
    if kind not in ('company','role','link') or not re.search(r'[\r\n\u2028\u2029]',value):return value
    return re.sub(r'[ \t]*[\r\n\u2028\u2029]+[ \t]*','' if kind=='link' else ' ',value).strip()


def company_key(value):
    return ''.join(c for c in value.casefold() if c.isalnum())


def link_key(value):
    value=value.strip()
    from .sourcing_postings import specification
    try:
        url=urlsplit(value)
        if url.scheme.lower() not in ('http','https') or not url.hostname:return value
        # Equality accepts HTTP copies; fetching still requires HTTPS.
        spec=specification(urlunsplit(('https',url.netloc,url.path,url.query,url.fragment)))
        if spec:
            return 'ats:'+json.dumps(spec,separators=(',',':'))
        query=sorted(((k,v) for k,v in parse_qsl(url.query,keep_blank_values=True)
                     if not k.lower().startswith('utm_') and k.lower() not in ('jr_id','gclid','fbclid')),key=lambda pair:pair[0])
        return urlunsplit(('https',url.netloc.lower(),url.path.rstrip('/'),urlencode(query),url.fragment))
    except ValueError:return value


def companies(conn):
    return [r[0] for r in conn.execute('SELECT name FROM sourcing_blocked_companies ORDER BY name COLLATE NOCASE')]


def add_company(conn, name):
    name = name.strip()
    key = company_key(name)
    if not key or len(name) > 200:
        raise ValueError('Enter a company name of 1 to 200 characters.')
    if conn.execute('SELECT 1 FROM sourcing_blocked_companies WHERE key=?', (key,)).fetchone():
        return
    if conn.execute('SELECT COUNT(*) FROM sourcing_blocked_companies').fetchone()[0] >= 1000:
        raise ValueError('Save up to 1,000 blocked companies.')
    conn.execute('INSERT INTO sourcing_blocked_companies(key,name) VALUES(?,?)', (key, name))


def set_companies(conn,names):
    cleaned={}
    for name in names:
        name=name.strip()
        key=company_key(name)
        if not key or len(name)>200:raise ValueError('Enter company names of 1–200 characters.')
        cleaned.setdefault(key,name)
    if len(cleaned)>1000:raise ValueError('Save up to 1,000 blocked companies.')
    conn.execute('DELETE FROM sourcing_blocked_companies')
    conn.executemany('INSERT INTO sourcing_blocked_companies(key,name) VALUES(?,?)',cleaned.items())


def role_key(value):
    return re.sub(r"[\s_\-\u2010-\u2015]+", "", unicodedata.normalize("NFKC",value).casefold())


def roles(conn,account_id):
    return [r[0] for r in conn.execute(
        "SELECT keyword FROM sourcing_blocked_roles WHERE account_id=? ORDER BY keyword COLLATE NOCASE",(account_id,))]


def set_roles(conn,account_id,keywords):
    if not conn.execute("SELECT 1 FROM accounts WHERE id=?",(account_id,)).fetchone():
        raise LookupError("Email account not found.")
    cleaned={}
    for keyword in keywords:
        keyword=keyword.strip()
        key=role_key(keyword)
        if not any(c.isalnum() for c in key) or len(keyword)>200:
            raise ValueError("Enter role keywords of 1–200 characters containing letters or numbers.")
        cleaned.setdefault(key,keyword)
    if len(cleaned)>1000:raise ValueError("Save up to 1,000 role keywords per account.")
    conn.execute("DELETE FROM sourcing_blocked_roles WHERE account_id=?",(account_id,))
    conn.executemany("INSERT INTO sourcing_blocked_roles(account_id,key,keyword) VALUES(?,?,?)",
                     [(account_id,key,keyword) for key,keyword in cleaned.items()])


def role_settings(conn):
    by_account={}
    for row in conn.execute("SELECT account_id,keyword FROM sourcing_blocked_roles ORDER BY keyword COLLATE NOCASE"):
        by_account.setdefault(row["account_id"],[]).append(row["keyword"])
    return {"accounts":[{"id":row["id"],"label":row["label"],"email":row["email"],
                         "keywords":by_account.get(row["id"],[])}
                         for row in conn.execute("SELECT id,label,email FROM accounts ORDER BY label")]}

def filter_rows(conn,tab,ids):
    """Only supplied incoming rows can be deleted. Keep the first incoming copy."""
    from .sourcing_structure import reorder, ordered_rows
    from .native_sourcing import LINK_RETENTION_SECONDS
    from .sourcing_limits import Limits
    from .sourcing_progress import report
    ids=set(ids)
    report(0,len(ids))
    summary={'duplicates':0,'blocked_companies':0,'blocked_roles':0,'interviewing':0,'completed':0}
    if not ids:return summary
    blocked={company_key(name) for name in companies(conn)}
    blocked_roles=[role_key(keyword) for keyword in roles(conn,tab['account_id'])]
    now = time.time()
    cutoff = now - LINK_RETENTION_SECONDS
    rows=conn.execute('''SELECT r.id,r.tab_id,c.kind,v.value,COALESCE(r.link_updated_at,r.created_at) AS added FROM native_rows r
        JOIN native_tabs t ON t.id=r.tab_id JOIN native_columns c ON c.tab_id=t.id
        JOIN native_cells v ON v.row_id=r.id AND v.column_id=c.id
        WHERE (t.account_id=? OR t.id=?) AND c.kind IN ('company','role','link','check')
        AND COALESCE(r.link_updated_at,r.created_at,?)>=?
        ORDER BY r.position,r.id''',(tab['account_id'],tab['id'],cutoff,cutoff))
    values={}
    for row in rows:values.setdefault(row['id'],{'added':row['added']})[row['kind']]=row['value']
    seen={link_key(v['link']) for key,v in values.items() if key not in ids and v.get('link','').strip()}
    limits=Limits(conn,tab['account_id'],datetime.fromtimestamp(now,timezone.utc))
    for key,v in values.items():
        if key not in ids and v.get('check')=='true' and v.get('link','').strip():
            limits.completed(v.get('company',''),v['added'] or now)
    refused={}
    processed=0
    for key,v in values.items():
        if key not in ids:continue
        processed+=1
        if processed % 16 == 0:
            report(processed,len(ids))
        link=link_key(v.get('link',''))
        # Incomplete rows are checked once their job URL is entered.
        if not link:continue
        company=company_key(v.get('company',''))
        role=role_key(v.get('role',''))
        reason=('blocked_companies' if any(name in company for name in blocked) else
                'blocked_roles' if any(keyword in role for keyword in blocked_roles) else
                'duplicates' if link in seen else None)
        limit=None if reason else limits.check(v.get('company',''))
        if limit:
            reason=limit['reason']
            entry=refused.setdefault((reason,company),{'company':v['company'].strip()[:200],'links':0,**limit})
            entry['links']+=1
        if reason:
            conn.execute('DELETE FROM native_rows WHERE id=? AND tab_id=?',(key,tab['id']))
            summary[reason]+=1
        else:
            seen.add(link)
            if v.get('check')=='true':limits.completed(v.get('company',''),now)
    report(len(ids),len(ids))
    if sum(summary.values()):reorder(conn,ordered_rows(conn,tab['id']))
    # Name the companies, so a refused link is never a mystery. The list is bounded for storage.
    if refused:summary['companies']=list(refused.values())[:50]
    return summary


def removed_count(summary):
    return sum(count for name,count in summary.items() if name!='companies')


def result(conn,tab,operation):
    from .native_sourcing import snapshot
    value=snapshot(conn,tab)
    row=conn.execute('SELECT result FROM native_operations WHERE id=?',(operation,)).fetchone()
    if row:
        filtered=json.loads(row[0]).get('filtered')
        if filtered:value['filtered']=filtered
    return value
