"""Mailbox-local conversations from provider IDs and stored reply headers."""

LIMIT = 100

_INSERT_REFERENCES = """
INSERT OR IGNORE INTO mail_thread_references(account_id, message_pk, reference)
SELECT m.account_id, m.id, trim(ref.value, ' <>')
FROM messages AS m, json_each(
    CASE WHEN json_valid(m.references_json) THEN m.references_json ELSE '[]' END
) AS ref
WHERE ref.type='text' AND trim(ref.value, ' <>')!=''
"""


def install(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS mail_thread_references (
        account_id INTEGER NOT NULL,
        message_pk INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
        reference TEXT NOT NULL,
        PRIMARY KEY(message_pk, reference)
    )""")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_mail_thread_reverse
        ON mail_thread_references(account_id, reference, message_pk)""")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_mail_thread_provider
        ON messages(account_id, thread_id) WHERE thread_id IS NOT NULL""")
    conn.execute("""CREATE INDEX IF NOT EXISTS idx_mail_thread_message_id
        ON messages(account_id, trim(message_id, ' <>'))""")
    conn.execute(_INSERT_REFERENCES)
    conn.execute(f"""CREATE TRIGGER IF NOT EXISTS mail_thread_refs_insert
        AFTER INSERT ON messages WHEN NEW.references_json!='[]'
        BEGIN
            {_INSERT_REFERENCES} AND m.id=NEW.id;
        END""")
    conn.execute(f"""CREATE TRIGGER IF NOT EXISTS mail_thread_refs_update
        AFTER UPDATE OF references_json ON messages WHEN OLD.references_json IS NOT NEW.references_json
        BEGIN
            DELETE FROM mail_thread_references WHERE message_pk=NEW.id;
            {_INSERT_REFERENCES} AND m.id=NEW.id;
        END""")


# ID tokens connect siblings whose parent is outside retention. Every edge
# stays inside the starting mailbox, even when IDs repeat across mailboxes.
_CONVERSATION = """WITH RECURSIVE conversation(kind, key) AS (
        VALUES ('message', {pk})
        UNION
        SELECT 'provider', m.thread_id FROM conversation c JOIN messages m ON m.id=c.key
         WHERE c.kind='message' AND m.account_id={account} AND m.thread_id IS NOT NULL AND m.thread_id!=''
        UNION
        SELECT 'header', trim(m.message_id, ' <>') FROM conversation c JOIN messages m ON m.id=c.key
         WHERE c.kind='message' AND m.account_id={account} AND trim(m.message_id, ' <>')!=''
        UNION
        SELECT 'header', r.reference FROM conversation c
          JOIN mail_thread_references r ON r.message_pk=c.key AND r.account_id={account}
         WHERE c.kind='message'
        UNION
        SELECT 'message', m.id FROM conversation c
          JOIN messages m ON m.account_id={account} AND m.thread_id=c.key
         WHERE c.kind='provider'
        UNION
        SELECT 'message', m.id FROM conversation c
          JOIN messages m ON m.account_id={account} AND trim(m.message_id, ' <>')=c.key
         WHERE c.kind='header'
        UNION
        SELECT 'message', r.message_pk FROM conversation c
          JOIN mail_thread_references r ON r.account_id={account} AND r.reference=c.key
         WHERE c.kind='header'
        LIMIT 1200
    )"""


def marked_messages(conn, message_pks, *, include_sent):
    if not message_pks:
        return set()
    placeholders = ",".join("?" for _ in message_pks)
    graph = _CONVERSATION.format(pk="origin.id", account="origin.account_id")
    # EXISTS stops at the first readable peer. No message bodies or counts are
    # needed on the list, and related mail can be outside the current filters.
    rows = conn.execute(f"""SELECT origin.id FROM messages origin
        WHERE origin.id IN ({placeholders}) AND (
            EXISTS ({graph}
                SELECT 1 FROM conversation c
                WHERE c.kind='message' AND c.key!=origin.id
                  AND EXISTS (SELECT 1 FROM classifications cl WHERE cl.message_pk=c.key))
            OR (? AND EXISTS (SELECT 1 FROM mail_replies r
                WHERE r.message_pk=origin.id AND r.account_id=origin.account_id
                  AND r.original_message_id=origin.message_id
                  AND r.status='sent' AND r.sent_at IS NOT NULL)))""", [*message_pks, include_sent])
    return {row[0] for row in rows}


def related_messages(conn, account_id, pk):
    graph = _CONVERSATION.format(pk=":pk", account=":account")
    return conn.execute(graph + """
    SELECT m.id AS pk, m.subject, m.from_name, m.from_addr, substr(m.snippet,1,180) AS snippet,
           COALESCE(m.date_utc, m.fetched_at) AS sent_at
    FROM conversation c JOIN messages m ON c.key=m.id AND m.account_id=:account
    WHERE c.kind='message'
      AND EXISTS (SELECT 1 FROM classifications cl WHERE cl.message_pk=m.id)
    ORDER BY (m.id=:pk) DESC, julianday(COALESCE(m.date_utc,m.fetched_at)) DESC, m.id DESC
    LIMIT :limit""", {"pk": pk, "account": account_id, "limit": LIMIT + 1}).fetchall()


def sent_replies(conn, account_id, message_pks):
    placeholders = ",".join("?" for _ in message_pks)
    return conn.execute(f"""SELECT r.operation, r.body, r.sent_at
        FROM mail_replies r JOIN messages m ON m.id=r.message_pk
             AND m.account_id=r.account_id AND m.message_id=r.original_message_id
        WHERE r.account_id=? AND r.status='sent' AND r.sent_at IS NOT NULL
          AND r.message_pk IN ({placeholders})
        ORDER BY r.sent_at DESC, r.operation
        LIMIT ?""", [account_id, *message_pks, LIMIT + 1]).fetchall()
