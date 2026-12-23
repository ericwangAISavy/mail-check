"""Jobs queued before Auto-Bid intake was removed, as the old intake stored them."""
from uuid import uuid4

from mailcheck import native_sourcing as sheets, sourcing_filters
from mailcheck.db import atomic_write
from mailcheck.sourcing_structure import insert_rows


def queued(conn, account_id, tab_id, *, company="Acme", role="Engineer",
           url="https://job-boards.greenhouse.io/acme/jobs/501", status="queued", category="one-page"):
    item = str(uuid4())
    with atomic_write(conn):
        generation = conn.execute("SELECT created_at FROM accounts WHERE id=?", (account_id,)).fetchone()[0]
        columns = {r["kind"]: r["id"] for r in conn.execute("SELECT id,kind FROM native_columns WHERE tab_id=?", (tab_id,))}
        row, = insert_rows(conn, tab_id, 1, work_date=sheets._chicago_today())
        conn.executemany("INSERT INTO native_cells(row_id,column_id,value) VALUES(?,?,?)",
                         [(row, columns["company"], company), (row, columns["role"], role), (row, columns["link"], url)])
        conn.execute("""INSERT INTO auto_bid_jobs(id,account_id,generation,posting_key,source,company,role,url,variant,tab_id,native_row,status,category)
            VALUES(?,?,?,?,'jobright',?,?,?,'hosted',?,?,?,?)""",
            (item, account_id, generation, sourcing_filters.link_key(url), company, role, url, tab_id, row, status, category))
        sheets.compact_blank_rows(conn, tab_id)
        sheets.sync_created(conn, tab_id)
        conn.execute("UPDATE native_tabs SET revision=revision+1,structure_revision=structure_revision+1 WHERE id=?", (tab_id,))
    return item
