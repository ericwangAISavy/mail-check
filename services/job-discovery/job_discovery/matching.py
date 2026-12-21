"""Deterministic title keyword matching. No AI, embeddings, or paid services.

Rules:
- Matching is on whole tokens, so "Intern" never matches "Internal" or "International",
  and "AI" never matches "Paid" or "Retail".
- Hyphens, slashes, and underscores separate words, and compounds are normalised both ways:
  "front-end", "front end", and "frontend" all match each other.
- Technical punctuation stays part of a token: C++, C#, F#, .NET, Node.js.
- A single-word keyword also matches its simple plural ("engineer" matches "Engineers").
- Exclusions always win over inclusions.
"""

from __future__ import annotations

import json
import re
import sqlite3
import unicodedata
from functools import lru_cache

_SEPARATORS = re.compile(r"[\-\u2010-\u2015_/\\|,;:()\[\]{}!?\"'`~*&@=<>^$%]+")
_TOKEN = re.compile(r"[a-z0-9.+#]+")
_DOTTED_NAME = re.compile(r"\.[a-z][a-z0-9]*")
_ACRONYM = re.compile(r"(?:[a-z]\.)+[a-z]?")
MAX_KEYWORDS = 50
MAX_KEYWORD_LENGTH = 60


@lru_cache(maxsize=65536)
def tokens(text: str) -> tuple[str, ...]:
    folded = unicodedata.normalize("NFKC", text or "").casefold()
    folded = _SEPARATORS.sub(" ", folded)
    out: list[str] = []
    for raw in _TOKEN.findall(folded):
        word = raw.rstrip(".")  # sentence punctuation: "Engineer." / "Sr."
        if word.startswith(".") and not _DOTTED_NAME.fullmatch(word):
            word = word.lstrip(".")
        if _ACRONYM.fullmatch(raw):
            word = raw.replace(".", "")  # "A.I." -> "ai", "U.S." -> "us"
        if not word or word in ("+", "#"):
            continue
        out.append(word)
    return tuple(out)


def _plural_forms(word: str) -> tuple[str, ...]:
    if not word.isalpha() or len(word) < 3:
        return (word,)
    forms = [word, word + "s"]
    if word.endswith(("s", "x", "z", "ch", "sh")):
        forms.append(word + "es")
    if word.endswith("y") and len(word) > 3 and word[-2] not in "aeiou":
        forms.append(word[:-1] + "ies")
    return tuple(forms)


def keyword_matches(keyword: str, title: str) -> bool:
    return _keyword_matches(tokens(keyword), tokens(title))


def _keyword_matches(kw: tuple[str, ...], title: tuple[str, ...]) -> bool:
    if not kw or not title:
        return False
    n = len(kw)
    last_forms = _plural_forms(kw[-1])
    if n == 1 and _DOTTED_NAME.fullmatch(kw[0]) and any(word.endswith(kw[0]) for word in title):
        return True  # ".net" also matches "asp.net"
    # Contiguous token sequence, allowing a simple plural on the last word.
    for start in range(len(title) - n + 1):
        if title[start:start + n - 1] == kw[:-1] and title[start + n - 1] in last_forms:
            return True
    # Compound normalisation: "frontend" <-> "front end" / "front-end".
    joined = "".join(kw)
    joined_forms = _plural_forms(joined) if n > 1 or len(kw[0]) >= 3 else (joined,)
    if not any(ch.isalpha() for ch in joined):
        return False
    for start in range(len(title)):
        window = ""
        for width in range(1, 4):
            if start + width > len(title):
                break
            window += title[start + width - 1]
            if width == 1 and n == 1:
                continue  # already handled above
            if window in joined_forms:
                return True
    return False


def clean_keywords(values) -> list[str]:
    if not values:
        return []
    if isinstance(values, str):
        values = [values]
    seen: dict[str, str] = {}
    for value in values:
        if not isinstance(value, str):
            raise ValueError("Keywords must be text.")
        text = " ".join(value.split())[:MAX_KEYWORD_LENGTH]
        if text and tokens(text):
            seen.setdefault(" ".join(tokens(text)), text)
    if len(seen) > MAX_KEYWORDS:
        raise ValueError(f"Use at most {MAX_KEYWORDS} keywords in each list.")
    return list(seen.values())


def title_matches(title: str, include: list[str], exclude: list[str]) -> bool:
    title_tokens = tokens(title)
    for keyword in exclude:
        if _keyword_matches(tokens(keyword), title_tokens):
            return False
    if not include:
        return True
    return any(_keyword_matches(tokens(keyword), title_tokens) for keyword in include)


@lru_cache(maxsize=256)
def _parse_rule(rule: str) -> tuple[tuple[str, ...], tuple[str, ...]]:
    data = json.loads(rule)
    return tuple(data.get("include") or ()), tuple(data.get("exclude") or ())


def _sql_title_match(title: str, rule: str) -> int:
    include, exclude = _parse_rule(rule)
    return 1 if title_matches(title or "", list(include), list(exclude)) else 0


def register_sql_functions(conn: sqlite3.Connection) -> None:
    conn.create_function("discovery_title_match", 2, _sql_title_match, deterministic=True)
