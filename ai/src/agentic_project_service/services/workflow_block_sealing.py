"""Classify and mask workflow-block header values for sealing.

A general_api/response block keeps its request/response ``headers`` in the workflow graph. A value the
user *typed* (an API key, a bearer token) is a secret and must be sealed out of the graph; a value
that is only a *reference* to another block's output (``Bearer <Start.token>``) holds no secret and
the editor must keep showing it; a few header *names* are never secret (Content-Type, …) and also
stay visible. This module decides which is which, and builds the masked form kept in the graph —
references preserved, only typed secrets replaced by the mask.

It is pure (no DB, no crypto); the caller seals the real values elsewhere (services.encryption) and
stores them keyed by (workflow_id, block_id).
"""

from __future__ import annotations

import contextvars
import re
from typing import Any

from .encryption import HEADER_SET_MASK

# A variable reference, exactly as the engine's resolver matches it: <blockId.output>,
# <Block Name.output.nested.field>. Kept in sync with agentic.workflow.variable_resolver._VAR_PATTERN.
_REF = re.compile(r"<[\w -]+\.[\w.]+>")

# Header names whose value is structural, never a credential — keep visible so response blocks and
# ordinary requests stay editable.
NEVER_SECRET_HEADERS = frozenset(
    {"content-type", "accept", "cache-control", "accept-encoding", "accept-language"}
)

# Auth-scheme words that sit in front of a reference or a secret; on their own they are not a secret,
# so "Bearer <Start.token>" is a pure reference and stays visible.
_SCHEME_WORDS = frozenset({"bearer", "basic", "token", "apikey", "api-key", "key"})

# Separators that carry no secret on their own.
_SEPARATORS = frozenset({"", ":", "=", ",", ";", "-", "_", "."})


def _non_reference_remainder(value: str) -> str:
    """The value with every ``<ref>`` removed, for deciding whether a typed secret is left."""
    return _REF.sub(" ", value)


def header_value_is_secret(name: str, value: object) -> bool:
    """True when ``value`` contains a user-typed secret that must be sealed.

    False for a never-secret header name, a pure reference (only ``<ref>`` tokens, scheme words and
    separators), and an empty/whitespace value. A non-string value (e.g. a table/list form) counts as
    a secret to be safe — the caller seals it whole rather than risk sending a typed entry."""
    if name and name.strip().lower() in NEVER_SECRET_HEADERS:
        return False
    if not isinstance(value, str):
        # dict/list "table" forms can hold a typed entry; seal to be safe.
        return bool(value)
    remainder = _non_reference_remainder(value)
    for tok in remainder.split():
        t = tok.strip().lower()
        if t in _SCHEME_WORDS or t in _SEPARATORS:
            continue
        # Strip leading/trailing separators (so "Bearer:" or a lone "-" doesn't count).
        if t.strip("".join(s for s in _SEPARATORS if s)):
            return True
    return False


def masked_header_value(value: object) -> str:
    """The form kept in the graph for a sealed header: references preserved verbatim, every other
    run (the typed secret and anything around it) replaced by one mask token, so the editor still
    shows which reference is used but never the secret."""
    if not isinstance(value, str):
        return HEADER_SET_MASK
    refs = _REF.findall(value)
    if not refs:
        return HEADER_SET_MASK
    # Rebuild: keep each reference, collapse the literal gaps around them to the mask when the gap
    # holds anything other than whitespace/scheme/separator.
    out = []
    last = 0
    for m in _REF.finditer(value):
        gap = value[last : m.start()]
        out.append(_mask_gap(gap))
        out.append(m.group(0))
        last = m.end()
    out.append(_mask_gap(value[last:]))
    return "".join(out).strip()


def _mask_gap(gap: str) -> str:
    """A literal gap between references: keep a scheme word + trailing space, else mask a real token."""
    if not gap.strip():
        return gap  # pure whitespace — keep spacing
    meaningful = [
        tok for tok in gap.split()
        if tok.strip().lower() not in _SCHEME_WORDS
        and tok.strip("".join(s for s in _SEPARATORS if s))
    ]
    if not meaningful:
        return gap  # only scheme words / separators — keep them visible
    # Replace the meaningful (secret) token(s) with a single mask, preserving a leading scheme word.
    lead = ""
    stripped = gap.lstrip()
    leadspace = gap[: len(gap) - len(stripped)]
    first = stripped.split(" ", 1)[0] if stripped else ""
    if first.strip().lower() in _SCHEME_WORDS:
        lead = leadspace + first + " "
    else:
        lead = leadspace
    return f"{lead}{HEADER_SET_MASK} "


def classify_headers(headers: object) -> tuple[dict, dict]:
    """Split a block's ``headers`` into (visible, to_seal).

    ``visible`` stays in the graph as-is (pure references + never-secret names). ``to_seal`` maps each
    secret-bearing header name to its real value; the caller encrypts those and replaces them in the
    graph with ``masked_header_value``. A non-dict ``headers`` (a table/list form) is returned as
    (that form, {}) unchanged when it holds no secret, else ({}, {"__table__": <form>}) so the caller
    seals the whole form; table forms are handled by the caller.
    """
    if not isinstance(headers, dict):
        return (headers if not headers else {}, {} if not headers else {"__table__": headers})
    visible, to_seal = {}, {}
    for name, value in headers.items():
        if header_value_is_secret(name, value):
            to_seal[name] = value
        else:
            visible[name] = value
    return visible, to_seal


# --- table (list-of-rows) form, as the editor and the engine use it -------------------------------
# A header table is [{"cells": {"Key": "Authorization", "Value": "Bearer xyz"}}, ...] (see the
# engine's ResponseBlock / APICallBlock._table_to_dict). We classify each row by its Value so a
# table keeps its reference rows and never-secret rows visible and seals only the typed ones.

BLOCK_TYPES_WITH_HEADERS = frozenset({"general_api", "api_call", "response"})


def _row_key_value(row: object) -> tuple[str | None, object]:
    if isinstance(row, dict) and isinstance(row.get("cells"), dict):
        return row["cells"].get("Key"), row["cells"].get("Value")
    return None, None


def map_headers(headers: object, fn) -> tuple[object, dict]:
    """Walk a block's ``headers`` in either the dict form or the table (list-of-rows) form, calling
    ``fn(name, value) -> (new_value, secret_or_None)`` on each header. Returns
    ``(new_headers, secrets)`` where ``new_headers`` has the same shape with each value replaced by
    ``new_value`` and ``secrets`` maps name -> value for every header ``fn`` marked secret (i.e.
    returned a non-None second element). One walker so dict and table forms never drift apart."""
    if isinstance(headers, list):  # table form [{"cells": {"Key": k, "Value": v}}, ...]
        out_rows: list = []
        secrets: dict = {}
        for row in headers:
            key, value = _row_key_value(row)
            if key is None:
                out_rows.append(row)
                continue
            new_value, secret = fn(key, value)
            out_rows.append({**row, "cells": {**row["cells"], "Value": new_value}})
            if secret is not None:
                secrets[key] = secret
        return out_rows, secrets
    if isinstance(headers, dict):
        out: dict = {}
        secrets = {}
        for name, value in headers.items():
            new_value, secret = fn(name, value)
            out[name] = new_value
            if secret is not None:
                secrets[name] = secret
        return out, secrets
    # scalar / other form
    new_value, secret = fn("", headers)
    return new_value, ({"": secret} if secret is not None else {})


def seal_headers(headers: object) -> tuple[object, dict]:
    """Split a block's ``headers`` into (masked_for_graph, to_seal): typed secrets masked in the graph
    and collected for encryption; references and never-secret headers left untouched."""

    def _seal(name, value):
        if header_value_is_secret(name, value):
            return masked_header_value(value), value
        return value, None

    return map_headers(headers, _seal)


def merge_headers_for_save(headers: object, prior_secrets: dict) -> tuple[object, dict]:
    """Save-path classification that is aware of the mask the editor sends back.

    For each header: a value that still carries the mask (``HEADER_SET_MASK``) is a *resubmit* of a
    sealed header — keep the mask in the graph and carry the previously stored value from
    ``prior_secrets`` (if it is there; if not, it is left unsealed and the runner will treat it as
    needing re-entry). A newly typed secret is masked in the graph and sealed. A reference or
    never-secret header stays visible. Returns ``(masked_for_graph, secrets_to_store)`` — the merged
    real values to encrypt, so a resubmit never overwrites the stored secret with the mask string."""

    def _merge(name, value):
        if isinstance(value, str) and HEADER_SET_MASK in value:
            if name in prior_secrets:
                return value, prior_secrets[name]  # keep mask in graph, keep stored secret
            return value, None  # mask with nothing behind it -> runner drops (re-entry)
        if header_value_is_secret(name, value):
            return masked_header_value(value), value  # newly typed secret
        return value, None  # reference / never-secret -> visible

    return map_headers(headers, _merge)


def overlay_secrets(masked: object, secrets: dict) -> object:
    """Runner side: put the real values back onto the masked graph headers for the in-memory engine
    block. Matches by name/Key; a name missing from ``secrets`` (unreadable → not resolved) keeps its
    mask, so a block whose secret can't be read does not send the literal mask as a credential only
    where the caller has already dropped it — see the runner's fail-closed handling."""
    if isinstance(masked, list):
        out = []
        for row in masked:
            key, _ = _row_key_value(row)
            if key in secrets:
                out.append({**row, "cells": {**row["cells"], "Value": secrets[key]}})
            else:
                out.append(row)
        return out
    if isinstance(masked, dict):
        return {name: (secrets[name] if name in secrets else value) for name, value in masked.items()}
    if "" in secrets:
        return secrets[""]
    return masked


# --- output redaction at the serialize boundary ---------------------------------------------------
# The engine copies configured headers into block outputs (ResponseBlock), echoes the request on an
# error (APICallBlock), and a remote can echo a header back anywhere in a body. So block outputs are
# redacted against the resolved header values. A long, distinctive value is replaced wherever it
# appears; a short or ordinary value (a version "1", "true", "en", "no-cache") is replaced only where
# it sits under its own header name, so an unrelated "1" elsewhere in the output is left alone.

_TOKEN = re.compile(r"[A-Za-z0-9]+")
_STRONG_MIN = 8


def is_strong_value(value: object) -> bool:
    """A value distinctive enough to replace wherever it appears without a realistic chance of a false
    match: at least 8 characters, and not a plain word or number (or a few of those joined by the
    usual separators, like ``no-cache`` or ``application/json``). A token mixing letters and digits,
    a character outside the ordinary joiners, or sheer length marks it distinctive."""
    if not isinstance(value, str):
        return False
    s = value.strip()
    if len(s) < _STRONG_MIN:
        return False
    if re.search(r"[^A-Za-z0-9 \-_./]", s):  # a symbol a credential uses (= + % : etc.)
        return True
    for tok in _TOKEN.findall(s):
        if any(c.isalpha() for c in tok) and any(c.isdigit() for c in tok):
            return True
    return len(s) >= 20


def _empty_resolved() -> dict:
    return {"strong": frozenset(), "by_name": {}}


_RESOLVED_SECRETS: contextvars.ContextVar[dict] = contextvars.ContextVar(
    "workflow_resolved_secrets", default=_empty_resolved()
)


def publish_resolved_secrets(name_to_values) -> None:
    """Add a block's resolved header secrets to the current execution's set, keyed by header name.
    Accumulates rather than replaces, so a block never wipes an earlier block's set and a workflow
    that runs another adds to it instead of shrinking it. The runner calls this per block; the
    execution path resets it when the run ends."""
    cur = _RESOLVED_SECRETS.get()
    strong = set(cur["strong"])
    by_name = {k: set(v) for k, v in cur["by_name"].items()}
    for name, values in (name_to_values or {}).items():
        lname = str(name).strip().lower()
        for v in values if isinstance(values, (list, set, frozenset, tuple)) else [values]:
            if not (isinstance(v, str) and v):
                continue
            by_name.setdefault(lname, set()).add(v)
            if is_strong_value(v):
                strong.add(v)
    _RESOLVED_SECRETS.set(
        {"strong": frozenset(strong), "by_name": {k: frozenset(v) for k, v in by_name.items()}}
    )


def set_resolved_secret_values(values) -> None:
    """Replace the current set with these values, unkeyed (used by tests and simple callers). Only
    distinctive values redact globally; a short unkeyed value redacts nowhere, since there is no
    header name to scope it to."""
    reset_resolved_secrets()
    publish_resolved_secrets({"": list(values)})


def reset_resolved_secrets() -> None:
    _RESOLVED_SECRETS.set(_empty_resolved())


def current_resolved_secrets() -> dict:
    return _RESOLVED_SECRETS.get()


def redact_secret_values(obj: Any, resolved: dict | None = None) -> Any:
    """Deep-copy ``obj`` masking resolved header values: distinctive values anywhere, short/ordinary
    values only under their own header name. Defaults to the current execution's resolved set."""
    r = resolved if resolved is not None else current_resolved_secrets()
    strong = r.get("strong") or frozenset()
    by_name = r.get("by_name") or {}
    if not strong and not by_name:
        return obj
    return _walk_redact(obj, strong, by_name, None)


def _mask_substrings(s: str, values) -> str:
    for secret in values:
        if secret and secret in s:
            s = s.replace(secret, HEADER_SET_MASK)
    return s


def _walk_redact(obj: Any, strong, by_name, under_name) -> Any:
    if isinstance(obj, str):
        s = _mask_substrings(obj, strong)  # distinctive values, anywhere
        if under_name is not None and under_name in by_name:
            s = _mask_substrings(s, by_name[under_name])  # short values, only under their name
        return s
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            key = _mask_substrings(k, strong) if isinstance(k, str) else k
            child_name = k.strip().lower() if isinstance(k, str) else None
            out[key] = _walk_redact(v, strong, by_name, child_name)
        return out
    if isinstance(obj, list):
        return [_walk_redact(v, strong, by_name, under_name) for v in obj]
    if isinstance(obj, tuple):
        return tuple(_walk_redact(v, strong, by_name, under_name) for v in obj)
    return obj


class StreamRedactor:
    """Redacts a value that is streamed to the caller in pieces. A distinctive header value can be
    split across two chunks, so redacting each chunk on its own would miss it. This holds back the
    last ``maxlen-1`` characters (maxlen = the longest value it knows) until more arrives or the
    stream for that block ends, and redacts the whole run so far, so a value that straddles a chunk
    boundary is still masked. Only distinctive (strong) values are matched — a short chunk delta has
    no header name to scope it to. One per block_id; flush() at the block's completion."""

    def __init__(self, resolved: dict | None = None):
        r = resolved if resolved is not None else current_resolved_secrets()
        self._strong = [s for s in (r.get("strong") or frozenset()) if s]
        self._maxlen = max((len(s) for s in self._strong), default=0)
        self._raw = ""
        self._emitted = 0  # characters of the redacted stream already returned

    def _redact(self, s: str) -> str:
        for secret in self._strong:
            if secret in s:
                s = s.replace(secret, HEADER_SET_MASK)
        return s

    def feed(self, text: str) -> str:
        if not self._strong or not isinstance(text, str):
            return text
        self._raw += text
        red = self._redact(self._raw)
        # never release the last maxlen-1 chars: they might be the start of a value that completes in
        # the next chunk. A char this far back can't be part of any future match, so it is final.
        release_to = max(self._emitted, len(red) - (self._maxlen - 1))
        out = red[self._emitted : release_to]
        self._emitted = release_to
        return out

    def flush(self) -> str:
        if not self._strong:
            return ""
        red = self._redact(self._raw)
        out = red[self._emitted :]
        self._emitted = len(red)
        return out
