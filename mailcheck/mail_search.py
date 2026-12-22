"""Keyword search over the fields retained for Triage mail."""
import re
from functools import lru_cache

_FIELDS = {
    "from": ("m.from_name", "m.from_addr"),
    "subject": ("m.subject",),
    "body": ("m.body_text",),
    "content": ("m.body_text",),
    "category": ("c.category",),
}
_DEFAULT_FIELDS = ("m.subject", "m.from_addr", "m.from_name", "m.body_text",
                   "c.company", "c.role", "c.summary")
_TOKEN = re.compile(r'(?:(from|subject|body|content|category):)?(?:"([^"]*)"|([^\s"]+))',
                    re.IGNORECASE)
_WORD = r"[^\W_]"


@lru_cache(maxsize=256)
def _pattern(value, quoted):
    text = r"\s+".join(re.escape(part) for part in value.split()) if quoted else re.escape(value)
    left = f"(?<!{_WORD})" if value[0].isalnum() else ""
    right = f"(?!{_WORD})" if quoted and value[-1].isalnum() else ""
    return re.compile(left + text + right, re.IGNORECASE)


def _matches(text, value, quoted):
    return bool(text and _pattern(value, quoted).search(text))


def predicate(conn, search):
    """Compile literal terms, field qualifiers, and Boolean operators to bound SQL."""
    groups, terms, params = [], [], []
    negate = False
    for scope, phrase, word in _TOKEN.findall((search or "").strip()):
        value = (phrase or word).strip()
        if not value:
            continue
        if not scope and not phrase:
            if word == "OR" and terms:
                groups.append(" AND ".join(terms))
                terms = []
                negate = False
                continue
            if word == "AND" and terms:
                continue
            if word == "NOT":
                negate = not negate
                continue
        fields = _FIELDS[scope.lower()] if scope else _DEFAULT_FIELDS
        clauses = []
        for field in fields:
            # Reject obvious misses in SQLite before checking the word boundary.
            if value.isascii() and not phrase:
                clauses.append(f"(instr(lower(COALESCE({field},'')), lower(?)) > 0 AND mail_search_match({field}, ?, 0))")
                params.extend((value, value))
            else:
                clauses.append(f"mail_search_match({field}, ?, ?)")
                params.extend((value, int(bool(phrase))))
        terms.append(("NOT " if negate else "") + "(" + " OR ".join(clauses) + ")")
        negate = False
    if terms:
        groups.append(" AND ".join(terms))
    if not groups:
        return "", []
    conn.create_function("mail_search_match", 3, _matches, deterministic=True)
    return " AND (" + " OR ".join(f"({group})" for group in groups) + ")", params
