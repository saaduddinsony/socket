"""Start-up sweep: move any header values still in a plaintext column into the encrypted column.

MCP-server, custom-tool and http-hook auth headers are stored encrypted in ``headers_encrypted``
(see ``models.tenant`` and ``services.encryption``). New writes go only to the encrypted column, but
a row written by an older release — or brought back by a restored backup — can still carry a value
in the old plaintext column. This sweep moves it into the encrypted column and empties the plaintext.

Runs on every start (under the migration advisory lock, so one worker at a time), not once, so a
restored backup is re-encrypted at the next start whatever its ``alembic_version`` says. It is
idempotent (a row with nothing in the plaintext column is skipped), crash-safe (one row per
transaction, so a kill leaves the rest for the next start), and loses nothing. It fails closed: when
the encryption key is missing or malformed it writes nothing, logs how many plaintext rows are left,
and leaves them in place — the call path then refuses a call it cannot decrypt rather than any value
being written back in the clear.
"""

import json
import logging

from sqlalchemy import text

from .encryption import encrypt_headers, origin_of

logger = logging.getLogger(__name__)

# Rows whose plaintext column still holds something. '{}'::jsonb and NULL are already clean.
_SELECT_PLAINTEXT = text(
    "SELECT id, headers, headers_encrypted, url FROM ai.agent_mcp_servers "
    "WHERE headers IS NOT NULL AND headers <> '{}'::jsonb"
)
# Conditional on the plaintext being unchanged since the read, so a concurrent write (it would have
# already encrypted and emptied the column) is never clobbered.
_ENCRYPT_ROW = text(
    "UPDATE ai.agent_mcp_servers SET headers_encrypted = :ct, headers = '{}'::jsonb "
    "WHERE id = :id AND headers = CAST(:orig AS jsonb)"
)
_CLEAR_ROW = text(
    "UPDATE ai.agent_mcp_servers SET headers = '{}'::jsonb "
    "WHERE id = :id AND headers = CAST(:orig AS jsonb)"
)


def encrypt_existing_mcp_headers(engine) -> None:
    """Encrypt any plaintext ``agent_mcp_servers.headers`` into ``headers_encrypted``. Never raises."""
    try:
        with engine.connect() as conn:
            rows = conn.execute(_SELECT_PLAINTEXT).fetchall()
    except Exception:
        # The column may not exist yet on a db the migration has not reached, or the table may be
        # absent on a fresh stack. Nothing to do; the migration/ db-init will create it.
        logger.debug("MCP header sweep: could not read agent_mcp_servers", exc_info=True)
        return

    if not rows:
        return

    encrypted = 0
    cleared = 0
    failed = 0
    for row in rows:
        row_id, plaintext, already_encrypted, url = row[0], row[1], row[2], row[3]
        orig = json.dumps(plaintext)
        try:
            with engine.begin() as conn:
                if already_encrypted:
                    # A value is already sealed for this row; just drop the stray plaintext.
                    conn.execute(_CLEAR_ROW, {"id": row_id, "orig": orig})
                    cleared += 1
                else:
                    # Bind to this row + the url it has right now (the coordinator's rule: existing
                    # rows bind to the address they have at sweep time).
                    ciphertext = encrypt_headers(
                        plaintext, context=f"mcp:{row_id}:{origin_of(url)}"
                    )
                    conn.execute(_ENCRYPT_ROW, {"ct": ciphertext, "id": row_id, "orig": orig})
                    encrypted += 1
        except RuntimeError:
            # Missing/malformed encryption key (encrypt_headers -> _get_fernet). Fail closed: stop,
            # write nothing, leave the plaintext for a start that has the key. The call path refuses
            # to use an undecryptable row, so no call runs on it meanwhile.
            logger.error(
                "MCP header sweep: encryption key missing or malformed — leaving %d plaintext "
                "header row(s) unencrypted; MCP calls on them will fail closed until the key is set",
                len(rows) - encrypted - cleared,
            )
            return
        except Exception:
            failed += 1
            logger.warning("MCP header sweep: could not encrypt row %s", row_id, exc_info=True)

    if encrypted or cleared or failed:
        logger.info(
            "MCP header sweep: encrypted %d, cleared %d stray plaintext, %d failed (still plaintext)",
            encrypted,
            cleared,
            failed,
        )


# Custom HTTP tools keep their auth headers under config['headers'] (services.tool_registry). Same
# sweep, on ai.tools: move config['headers'] into the encrypted column and strip it from config.
_SELECT_TOOL_PLAINTEXT = text(
    "SELECT id, config, headers_encrypted FROM ai.tools "
    "WHERE config ? 'headers' AND config->'headers' <> '{}'::jsonb"
)
_ENCRYPT_TOOL_ROW = text(
    "UPDATE ai.tools SET headers_encrypted = :ct, config = config - 'headers' "
    "WHERE id = :id AND config->'headers' = CAST(:orig AS jsonb)"
)
_CLEAR_TOOL_ROW = text(
    "UPDATE ai.tools SET config = config - 'headers' "
    "WHERE id = :id AND config->'headers' = CAST(:orig AS jsonb)"
)


def encrypt_existing_tool_headers(engine) -> None:
    """Encrypt any plaintext ``tools.config['headers']`` into ``headers_encrypted``. Never raises."""
    try:
        with engine.connect() as conn:
            rows = conn.execute(_SELECT_TOOL_PLAINTEXT).fetchall()
    except Exception:
        logger.debug("Tool header sweep: could not read ai.tools", exc_info=True)
        return

    if not rows:
        return

    encrypted = 0
    cleared = 0
    failed = 0
    for row in rows:
        row_id, config, already_encrypted = row[0], row[1], row[2]
        headers = (config or {}).get("headers") or {}
        orig = json.dumps(headers)
        try:
            with engine.begin() as conn:
                if already_encrypted:
                    conn.execute(_CLEAR_TOOL_ROW, {"id": row_id, "orig": orig})
                    cleared += 1
                else:
                    ciphertext = encrypt_headers(
                        headers,
                        context=f"tool:{row_id}:{origin_of((config or {}).get('endpoint'))}",
                    )
                    conn.execute(_ENCRYPT_TOOL_ROW, {"ct": ciphertext, "id": row_id, "orig": orig})
                    encrypted += 1
        except RuntimeError:
            logger.error(
                "Tool header sweep: encryption key missing or malformed — leaving %d plaintext "
                "tool header row(s); custom-tool calls on them will fail closed until the key is set",
                len(rows) - encrypted - cleared,
            )
            return
        except Exception:
            failed += 1
            logger.warning("Tool header sweep: could not encrypt row %s", row_id, exc_info=True)

    if encrypted or cleared or failed:
        logger.info(
            "Tool header sweep: encrypted %d, cleared %d stray plaintext, %d failed (still plaintext)",
            encrypted,
            cleared,
            failed,
        )


# http hooks keep their auth headers under config['headers'] (agentic.agent.hooks._execute_http_hook
# reads config['headers']). Same sweep, on ai.hooks: move config['headers'] into the encrypted column
# and strip it from config. rule/approval hooks have no headers, so they never match this select.
_SELECT_HOOK_PLAINTEXT = text(
    "SELECT id, config, headers_encrypted FROM ai.hooks "
    "WHERE config ? 'headers' AND config->'headers' <> '{}'::jsonb"
)
_ENCRYPT_HOOK_ROW = text(
    "UPDATE ai.hooks SET headers_encrypted = :ct, config = config - 'headers' "
    "WHERE id = :id AND config->'headers' = CAST(:orig AS jsonb)"
)
_CLEAR_HOOK_ROW = text(
    "UPDATE ai.hooks SET config = config - 'headers' "
    "WHERE id = :id AND config->'headers' = CAST(:orig AS jsonb)"
)


def encrypt_existing_hook_headers(engine) -> None:
    """Encrypt any plaintext ``hooks.config['headers']`` into ``headers_encrypted``. Never raises."""
    try:
        with engine.connect() as conn:
            rows = conn.execute(_SELECT_HOOK_PLAINTEXT).fetchall()
    except Exception:
        logger.debug("Hook header sweep: could not read ai.hooks", exc_info=True)
        return

    if not rows:
        return

    encrypted = 0
    cleared = 0
    failed = 0
    for row in rows:
        row_id, config, already_encrypted = row[0], row[1], row[2]
        headers = (config or {}).get("headers") or {}
        orig = json.dumps(headers)
        try:
            with engine.begin() as conn:
                if already_encrypted:
                    conn.execute(_CLEAR_HOOK_ROW, {"id": row_id, "orig": orig})
                    cleared += 1
                else:
                    ciphertext = encrypt_headers(
                        headers, context=f"hook:{row_id}:{origin_of((config or {}).get('url'))}"
                    )
                    conn.execute(_ENCRYPT_HOOK_ROW, {"ct": ciphertext, "id": row_id, "orig": orig})
                    encrypted += 1
        except RuntimeError:
            logger.error(
                "Hook header sweep: encryption key missing or malformed — leaving %d plaintext "
                "hook header row(s); http hooks on them will fail closed until the key is set",
                len(rows) - encrypted - cleared,
            )
            return
        except Exception:
            failed += 1
            logger.warning("Hook header sweep: could not encrypt row %s", row_id, exc_info=True)

    if encrypted or cleared or failed:
        logger.info(
            "Hook header sweep: encrypted %d, cleared %d stray plaintext, %d failed (still plaintext)",
            encrypted,
            cleared,
            failed,
        )
