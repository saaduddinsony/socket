"""Store and resolve workflow-block header secrets out of the graph.

A general_api/api_call/response block's typed header secrets live here, encrypted, instead of in
``ai.workflow_blocks.config`` — so the snapshots, diffs, logs and exports built from the graph never
carry a value. One row per (workflow_id, block_id); the value is the whole name->value map of that
block's sealed headers, encrypted with the same ``services.encryption`` key as the rest of this
series and bound to the block and its address, so a moved address or a row copied under another id
fails to decrypt and surfaces as "needs its headers again" rather than being sent anywhere.
"""

from __future__ import annotations

import logging

from sqlalchemy import text

from ..db import AI_SCHEMA, db
from .encryption import HEADER_SET_MASK, decrypt_headers, encrypt_headers, origin_of
from .workflow_block_sealing import (
    BLOCK_TYPES_WITH_HEADERS,
    map_headers,
    merge_headers_for_save,
)

logger = logging.getLogger(__name__)

_ADDRESS_FIELDS = ("url", "endpoint")


def address_key(block_type: str, config: dict) -> str:
    """The address a block's headers are bound to. A response block sends its headers as the served
    response, not to an outbound host, so it binds to a constant. For a request block the key is the
    origin (scheme/host/port) of its url/endpoint; if that address is itself or contains a reference
    (``https://<Start.host>/…``) we bind to the address text as written, because the headers are sent
    wherever it resolves to at run time."""
    if block_type == "response":
        return "response"
    raw = ""
    for field in _ADDRESS_FIELDS:
        val = config.get(field)
        if isinstance(val, str) and val.strip():
            raw = val.strip()
            break
    if "<" in raw and ">" in raw:  # reference in the address
        return f"ref:{raw}"
    return origin_of(raw)


def _context(workflow_id: str, block_id: str, addr: str) -> str:
    return f"block:{workflow_id}:{block_id}:{addr}"


def _load_row(workflow_id: str, block_id: str):
    return db.session.execute(
        text(
            f'SELECT value_encrypted, address_origin FROM "{AI_SCHEMA}".workflow_block_secrets '
            f"WHERE workflow_id = :wid AND block_id = :bid"
        ),
        {"wid": workflow_id, "bid": block_id},
    ).fetchone()


def _prior_secrets(workflow_id: str, block_id: str, addr: str) -> dict:
    """The block's currently stored secrets, decrypted for the *current* address. Empty when there is
    no row, the key/address no longer matches (fail closed), or the address moved — so a resubmit of
    a masked header after an address change is treated as needing re-entry."""
    row = _load_row(workflow_id, block_id)
    if not row or not row[0]:
        return {}
    if (row[1] or "") != addr:  # address moved -> drop, force re-entry
        return {}
    try:
        return decrypt_headers(row[0], context=_context(workflow_id, block_id, addr))
    except ValueError:
        return {}


def seal_block_config(workflow_id: str, block_id: str, block_type: str, config: dict) -> dict:
    """Save path: pull the block's header secrets out of ``config`` into the secrets table and leave
    masked names in the returned config. References and never-secret headers stay in the graph. A
    resubmitted mask keeps the stored value unless the block's address changed. No-op for a block
    type that has no headers. Never deletes another block's row; keyed strictly by (wid, block_id)."""
    if block_type not in BLOCK_TYPES_WITH_HEADERS:
        return config
    headers = (config or {}).get("headers")
    if headers in (None, "", [], {}):
        return config
    addr = address_key(block_type, config or {})
    prior = _prior_secrets(workflow_id, block_id, addr)
    masked, secrets = merge_headers_for_save(headers, prior)

    if secrets:
        ciphertext = encrypt_headers(secrets, context=_context(workflow_id, block_id, addr))
        db.session.execute(
            text(
                f'INSERT INTO "{AI_SCHEMA}".workflow_block_secrets '
                f"(workflow_id, block_id, value_encrypted, address_origin, updated_at) "
                f"VALUES (:wid, :bid, :val, :addr, NOW()) "
                f"ON CONFLICT (workflow_id, block_id) DO UPDATE "
                f"SET value_encrypted = EXCLUDED.value_encrypted, "
                f"address_origin = EXCLUDED.address_origin, updated_at = NOW()"
            ),
            {"wid": workflow_id, "bid": block_id, "val": ciphertext, "addr": addr},
        )
    else:
        # No secret left for this block (all headers visible, or a mask with nothing behind it).
        # Drop any stale row so the graph and the store agree; re-entry is then by construction.
        db.session.execute(
            text(
                f'DELETE FROM "{AI_SCHEMA}".workflow_block_secrets '
                f"WHERE workflow_id = :wid AND block_id = :bid"
            ),
            {"wid": workflow_id, "bid": block_id},
        )
    new_config = dict(config)
    new_config["headers"] = masked
    return new_config


def _strip_unresolved_masks(headers: object) -> object:
    """Remove any header whose value still carries the mask after overlay — its secret couldn't be
    read, so the block runs without that header rather than sending the literal mask as a credential.
    """

    def _drop(_name, value):
        if isinstance(value, str) and HEADER_SET_MASK in value:
            return None, None  # sentinel: caller removes
        return value, None

    # map_headers can't remove entries, so filter by shape here.
    if isinstance(headers, list):
        return [
            row
            for row in headers
            if not (
                isinstance(row, dict)
                and isinstance(row.get("cells"), dict)
                and isinstance(row["cells"].get("Value"), str)
                and HEADER_SET_MASK in row["cells"]["Value"]
            )
        ]
    if isinstance(headers, dict):
        return {
            n: v for n, v in headers.items() if not (isinstance(v, str) and HEADER_SET_MASK in v)
        }
    if isinstance(headers, str) and HEADER_SET_MASK in headers:
        return ""
    return headers


def resolve_block_headers(
    workflow_id: str, block_id: str, block_type: str, config: dict
) -> tuple[dict, dict, bool]:
    """Runner path: return ``(config_with_real_headers, resolved_secrets, unreadable)``.

    Overlays the decrypted secrets onto the masked graph headers. Fails closed: if the stored value
    can't be read (no/changed key, address moved, row copied under another id), the sealed headers
    are dropped (never sent as the literal mask) and ``unreadable`` is True so the caller can record
    that the block needs its headers again. ``resolved_secrets`` maps header name -> real value, for
    name-scoped output redaction."""
    from .workflow_block_sealing import overlay_secrets  # local import avoids a cycle at import time

    if block_type not in BLOCK_TYPES_WITH_HEADERS:
        return config, set(), False
    headers = (config or {}).get("headers")
    if headers in (None, "", [], {}):
        return config, set(), False

    addr = address_key(block_type, config or {})
    row = _load_row(workflow_id, block_id)
    secrets: dict = {}
    unreadable = False
    if row and row[0]:
        stored_addr = row[1] or ""
        try:
            if stored_addr != addr:
                raise ValueError("address moved")
            secrets = decrypt_headers(row[0], context=_context(workflow_id, block_id, addr))
        except ValueError:
            unreadable = True
            secrets = {}

    # Are there masked (sealed) headers in the graph that we could not fill?
    _, masked_in_graph = map_headers(
        headers,
        lambda _n, v: (v, v if isinstance(v, str) and HEADER_SET_MASK in v else None),
    )
    real = overlay_secrets(headers, secrets)
    missing = [n for n in masked_in_graph if n not in secrets]
    if missing:
        unreadable = True
        real = _strip_unresolved_masks(real)

    new_config = dict(config)
    new_config["headers"] = real
    resolved = {n: v for n, v in secrets.items() if isinstance(v, str) and v}
    return new_config, resolved, unreadable


def header_status_for_editor(
    workflow_id: str, block_id: str, block_type: str, config: dict
) -> dict | None:
    """What the Studio editor shows about a block's sealed headers, WITHOUT running the block.

    Returns ``None`` for a block that carries no sealed header (nothing to hint). Otherwise a dict:

    - ``has_sealed_headers``: the graph holds at least one header stored encrypted off the graph.
    - ``needs_reentry``: the block has sealed headers whose stored value can't be read right now —
      no row, the encryption key changed, or the block's address moved since it was entered. This is
      the same fail-closed signal the runner uses (``resolve_block_headers`` unreadable), so the
      editor can warn at the block instead of leaving it to surface only in a run's log.
    - ``address_is_reference``: the block's address is, or contains, a reference to another block's
      output (e.g. ``https://<Start.host>/…``), so a sealed header is sent to whatever address that
      reference resolves to at run time. The editor surfaces this next to the header.

    Read-only: one indexed lookup per block that actually has a sealed header; blocks without one
    cost nothing. Not called on the run path.
    """
    if block_type not in BLOCK_TYPES_WITH_HEADERS:
        return None
    headers = (config or {}).get("headers")
    if headers in (None, "", [], {}):
        return None
    _, masked_in_graph = map_headers(
        headers,
        lambda _n, v: (v, v if isinstance(v, str) and HEADER_SET_MASK in v else None),
    )
    if not masked_in_graph:
        return None  # headers are all visible references / never-secret names: nothing sealed
    _, _, unreadable = resolve_block_headers(workflow_id, block_id, block_type, config)
    return {
        "has_sealed_headers": True,
        "needs_reentry": bool(unreadable),
        "address_is_reference": address_key(block_type, config or {}).startswith("ref:"),
    }


# --- start-up self-heal: seal headers already saved in graphs -------------------------------------
# Like services.mcp_header_migration: runs on every start, idempotent, fails closed (leaves plaintext
# in place if the key is missing — the runner refuses to send an unreadable header meanwhile).

class _ConcurrentChange(Exception):
    """A block was saved between our read and write, so the sweep rolls back and leaves it to that
    save (which seals on its own); the block is re-checked next start."""


_SWEEP_SELECT = text(
    "SELECT id, workflow_id, type, config FROM ai.workflow_blocks "
    "WHERE type IN ('general_api','api_call','response') AND config ? 'headers'"
)


def sweep_existing_workflow_block_headers(engine) -> None:
    """Move typed header secrets out of saved ``workflow_blocks.config`` into workflow_block_secrets,
    leaving masked names + references in the graph. Never raises."""
    try:
        with engine.connect() as conn:
            rows = conn.execute(_SWEEP_SELECT).fetchall()
    except Exception:
        logger.debug("Workflow block header sweep: could not read workflow_blocks", exc_info=True)
        return
    if not rows:
        return

    sealed = failed = skipped = 0
    for row in rows:
        block_id, workflow_id, block_type, config = row[0], row[1], row[2], (row[3] or {})
        headers = config.get("headers")
        if headers in (None, "", [], {}):
            continue
        masked, secrets = merge_headers_for_save(headers, {})  # prior={} -> only new typed secrets
        if not secrets:
            continue  # already masked, or nothing secret
        addr = address_key(block_type, config)
        try:
            import json as _json

            ciphertext = encrypt_headers(
                secrets, context=_context(str(workflow_id), str(block_id), addr)
            )
            new_config = {**config, "headers": masked}
            with engine.begin() as conn:
                # Update the graph FIRST, guarded so a save that landed since we read this block is
                # left alone. Only if that update takes effect do we write the secret, so a
                # concurrent save can never have its newer secret overwritten with this old one.
                result = conn.execute(
                    text(
                        "UPDATE ai.workflow_blocks SET config = CAST(:cfg AS jsonb) "
                        "WHERE workflow_id = :wid AND id = :bid "
                        "AND config->'headers' = CAST(:orig AS jsonb)"
                    ),
                    {
                        "cfg": _json.dumps(new_config),
                        "wid": workflow_id,
                        "bid": block_id,
                        "orig": _json.dumps(headers),
                    },
                )
                if result.rowcount != 1:
                    # The block changed under us (a concurrent save_graph, which seals on its own).
                    # Roll back the whole transaction so no secret row is written; re-sweep next start.
                    raise _ConcurrentChange
                conn.execute(
                    text(
                        "INSERT INTO ai.workflow_block_secrets "
                        "(workflow_id, block_id, value_encrypted, address_origin, updated_at) "
                        "VALUES (:wid, :bid, :val, :addr, NOW()) "
                        "ON CONFLICT (workflow_id, block_id) DO UPDATE "
                        "SET value_encrypted = EXCLUDED.value_encrypted, "
                        "address_origin = EXCLUDED.address_origin, updated_at = NOW()"
                    ),
                    {"wid": workflow_id, "bid": block_id, "val": ciphertext, "addr": addr},
                )
            sealed += 1
        except _ConcurrentChange:
            skipped += 1
        except RuntimeError:
            logger.error(
                "Workflow block header sweep: encryption key missing or malformed — leaving saved "
                "graph headers unsealed; the runner fails closed on them until the key is set"
            )
            return
        except Exception:
            failed += 1
            logger.warning(
                "Workflow block header sweep: could not seal block %s", block_id, exc_info=True
            )
    if sealed or failed or skipped:
        logger.info(
            "Workflow block header sweep: sealed %d, %d failed, %d skipped (saved concurrently)",
            sealed,
            failed,
            skipped,
        )


# --- background scrub of header values saved in old snapshots/diffs/logs/executions ---------------
# Data-preserving: a workflow result such as {"headers": {"Name": "Anna"}} must survive. We match by
# value against the secrets we actually hold (decrypted from workflow_block_secrets), plus values that
# sit under a clear credential header name; everything else is left. It records where it got to so a
# restart resumes instead of re-scanning, pauses between batches, and is idempotent.

# columns to scrub: (table, pk, jsonb columns)
_SCRUB_TARGETS = (
    ("ai.copilot_messages", "id", ("pre_snapshot", "workflow_diff")),
    ("ai.workflow_block_logs", "id", ("config_snapshot", "output")),
    ("ai.workflow_executions", "id", ("output", "block_outputs")),
)

# Header names whose value is a credential wherever it appears; masked even when we don't hold the
# value. Deliberately narrow, so an ordinary result field is never hit.
_CREDENTIAL_NAMES = frozenset(
    {
        "authorization",
        "proxy-authorization",
        "cookie",
        "set-cookie",
        "x-api-key",
        "api-key",
        "apikey",
        "x-auth-token",
        "x-amz-security-token",
        "x-goog-api-key",
        "x-functions-key",
        "private-token",
    }
)


def _collect_known_secrets(engine) -> dict:
    """Decrypt every stored block secret into the resolved-set shape (distinctive values to match
    anywhere, all values keyed by header name) so the scrub masks exactly the values we hold."""
    from .workflow_block_sealing import is_strong_value

    strong: set[str] = set()
    by_name: dict[str, set[str]] = {}
    try:
        with engine.connect() as conn:
            rows = conn.execute(
                text(
                    "SELECT workflow_id, block_id, value_encrypted, address_origin "
                    "FROM ai.workflow_block_secrets"
                )
            ).fetchall()
    except Exception:
        logger.debug("Scrub: could not read workflow_block_secrets", exc_info=True)
        return {"strong": frozenset(), "by_name": {}}
    for wid, bid, ciphertext, addr in rows:
        try:
            secrets = decrypt_headers(
                ciphertext, context=_context(str(wid), str(bid), addr or "")
            )
        except ValueError:
            continue
        for name, value in secrets.items():
            if not (isinstance(value, str) and value):
                continue
            by_name.setdefault(str(name).strip().lower(), set()).add(value)
            if is_strong_value(value):
                strong.add(value)
    return {"strong": frozenset(strong), "by_name": {k: frozenset(v) for k, v in by_name.items()}}


def _mask_credential_named(obj):
    """Mask any value that sits under a clear credential header name, in a dict or a table row. Leaves
    every other field. Returns the new object (a plain copy when nothing matched)."""
    from .workflow_block_sealing import HEADER_SET_MASK as MASK

    if isinstance(obj, dict):
        cells = obj.get("cells")
        if isinstance(cells, dict) and isinstance(cells.get("Key"), str):
            key = cells["Key"].strip().lower()
            val = cells.get("Value")
            if key in _CREDENTIAL_NAMES and isinstance(val, str) and val and MASK not in val:
                new_cells = {**cells, "Value": MASK}
                return {**obj, "cells": new_cells}
        out = {}
        for k, v in obj.items():
            if (
                isinstance(k, str)
                and k.strip().lower() in _CREDENTIAL_NAMES
                and isinstance(v, str)
                and v
                and MASK not in v
            ):
                out[k] = MASK
            else:
                out[k] = _mask_credential_named(v)
        return out
    if isinstance(obj, list):
        return [_mask_credential_named(v) for v in obj]
    return obj


def scrub_historical_block_secrets(
    engine, batch_size: int = 200, max_batches: int = 100000, pause_s: float = 0.2
) -> int:
    """Remove stored header values from old snapshots/diffs/logs/executions, in small batches, by
    value and by credential name. Never raises. Resumes from recorded progress and pauses between
    batches. Returns the number of rows changed."""
    import json as _json
    import time

    from .workflow_block_sealing import redact_secret_values

    resolved = _collect_known_secrets(engine)
    have_values = bool(resolved["strong"] or resolved["by_name"])

    total_changed = 0
    for table, pk, cols in _SCRUB_TARGETS:
        if _scrub_done(engine, table):
            continue
        last_id = _scrub_progress(engine, table)
        batches = 0
        while batches < max_batches:
            batches += 1
            where = f"WHERE {pk} > :last" if last_id is not None else ""
            sel = f"SELECT {pk}, {', '.join(cols)} FROM {table} {where} ORDER BY {pk} LIMIT :lim"
            try:
                with engine.connect() as conn:
                    params = {"lim": batch_size}
                    if last_id is not None:
                        params["last"] = last_id
                    rows = conn.execute(text(sel), params).fetchall()
            except Exception:
                logger.debug("Scrub: could not read %s", table, exc_info=True)
                break
            if not rows:
                _mark_scrub_done(engine, table)
                break
            for row in rows:
                last_id = row[0]
                updates = {}
                for i, col in enumerate(cols, start=1):
                    val = row[i]
                    if val is None:
                        continue
                    new_val = val
                    if have_values:
                        new_val = redact_secret_values(new_val, resolved)
                    new_val = _mask_credential_named(new_val)
                    if new_val != val:
                        updates[col] = new_val
                if updates:
                    sets = ", ".join(f"{c} = CAST(:{c} AS jsonb)" for c in updates)
                    p = {c: _json.dumps(v) for c, v in updates.items()}
                    p["pk"] = last_id
                    try:
                        with engine.begin() as conn:
                            conn.execute(text(f"UPDATE {table} SET {sets} WHERE {pk} = :pk"), p)
                        total_changed += 1
                    except Exception:
                        logger.warning(
                            "Scrub: could not update %s row %s", table, last_id, exc_info=True
                        )
            _save_scrub_progress(engine, table, last_id)
            if len(rows) < batch_size:
                _mark_scrub_done(engine, table)
                break
            if pause_s:
                time.sleep(pause_s)
    if total_changed:
        logger.info("Workflow block-header scrub: masked values in %d row(s)", total_changed)
    return total_changed


# progress so a restart resumes instead of re-scanning whole tables every start
def _scrub_done(engine, table: str) -> bool:
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text("SELECT done FROM ai.workflow_block_scrub_progress WHERE table_name = :t"),
                {"t": table},
            ).fetchone()
        return bool(row and row[0])
    except Exception:
        return False


def _scrub_progress(engine, table: str):
    try:
        with engine.connect() as conn:
            row = conn.execute(
                text("SELECT last_id FROM ai.workflow_block_scrub_progress WHERE table_name = :t"),
                {"t": table},
            ).fetchone()
        return row[0] if row else None
    except Exception:
        return None


def _save_scrub_progress(engine, table: str, last_id) -> None:
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO ai.workflow_block_scrub_progress (table_name, last_id, done) "
                    "VALUES (:t, :l, false) ON CONFLICT (table_name) DO UPDATE "
                    "SET last_id = EXCLUDED.last_id"
                ),
                {"t": table, "l": last_id},
            )
    except Exception:
        logger.debug("Scrub: could not save progress for %s", table, exc_info=True)


def _mark_scrub_done(engine, table: str) -> None:
    try:
        with engine.begin() as conn:
            conn.execute(
                text(
                    "INSERT INTO ai.workflow_block_scrub_progress (table_name, last_id, done) "
                    "VALUES (:t, NULL, true) ON CONFLICT (table_name) DO UPDATE SET done = true"
                ),
                {"t": table},
            )
    except Exception:
        logger.debug("Scrub: could not mark %s done", table, exc_info=True)
