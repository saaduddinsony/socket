"""Symmetric encryption for API keys using Fernet."""

import json
import logging
import os

from cryptography.fernet import Fernet, InvalidToken

logger = logging.getLogger(__name__)
_fernet: Fernet | None = None


def _is_truthy(value: str | None) -> bool:
    return (value or "").strip().lower() in ("1", "true", "yes", "on")


def _get_fernet() -> Fernet:
    global _fernet
    if _fernet is not None:
        return _fernet

    key = os.getenv("API_KEY_ENCRYPTION_KEY")
    if key:
        # Wrap the Fernet ctor: it natively raises ValueError on a malformed
        # key (wrong length, not base64, truncated). Re-raise as RuntimeError
        # so the resolver's narrow ``except ValueError`` does NOT catch it
        # and treat every row as a per-row decrypt failure — which would
        # wipe the table on any pod with a typo'd env var.
        try:
            _fernet = Fernet(key.encode() if isinstance(key, str) else key)
        except ValueError as exc:
            raise RuntimeError(
                f"API_KEY_ENCRYPTION_KEY is malformed ({exc}). It must be a "
                f"32-byte url-safe base64-encoded key. Run 'make gen-keys' to "
                f"generate a valid one."
            ) from exc
        return _fernet

    # No env var. Fail hard by default — the previous implementation silently
    # generated a process-local temp key, which produced rows that became
    # permanently undecryptable on the next pod restart (issue #246). Local
    # dev that genuinely needs ephemeral encryption can opt in with
    # ALLOW_TEMP_ENCRYPTION_KEY=1.
    if not _is_truthy(os.getenv("ALLOW_TEMP_ENCRYPTION_KEY")):
        raise RuntimeError(
            "API_KEY_ENCRYPTION_KEY is not set. Refusing to encrypt/decrypt: "
            "a temporary in-process key would silently produce undecryptable "
            "rows on the next restart. Run 'make gen-keys' (or set "
            "API_KEY_ENCRYPTION_KEY in .env). For ephemeral local-dev use "
            "only, set ALLOW_TEMP_ENCRYPTION_KEY=1 to opt in."
        )

    temp = Fernet.generate_key().decode()
    logger.warning(
        "ALLOW_TEMP_ENCRYPTION_KEY is set — using a process-local Fernet key. "
        "Saved API keys will be lost on restart. NEVER use this in production."
    )
    _fernet = Fernet(temp.encode())
    return _fernet


def encryption_available() -> bool:
    """Whether a usable encryption key is configured, without raising. Lets a caller decide to fail
    closed (refuse) rather than fall back to plaintext when the key is missing."""
    try:
        _get_fernet()
        return True
    except Exception:
        return False


def encrypt_api_key(plaintext: str) -> str:
    return _get_fernet().encrypt(plaintext.encode()).decode()


def decrypt_api_key(ciphertext: str) -> str:
    try:
        return _get_fernet().decrypt(ciphertext.encode()).decode()
    except InvalidToken:
        raise ValueError("Failed to decrypt API key — encryption key may have changed")


def mask_api_key(key: str) -> str:
    if len(key) <= 8:
        return "***"
    return f"{key[:3]}...{key[-4:]}"


# The value the API/dashboard shows for a header that is set, in place of its real value, and the
# value the form sends back unchanged to mean "keep what is stored". A caller could, in theory, set a
# header to this literal string; that is harmless (the worst case is that header keeping its old
# value on the next unrelated save), and no real header value looks like this.
HEADER_SET_MASK = "__SOCKET_SECRET_SET__"


def origin_of(url: str | None) -> str:
    """Normalized scheme://host:port of a url, for binding a header ciphertext to the address it was
    entered for. Lowercased host, explicit default port, no userinfo/path/query. Empty string for a
    url with no host (so a tool with no endpoint still binds consistently)."""
    from urllib.parse import urlsplit

    try:
        p = urlsplit((url or "").strip())
    except ValueError:
        return ""
    if not p.hostname:
        return ""
    scheme = (p.scheme or "").lower()
    try:
        port = p.port
    except ValueError:
        port = None
    if port is None:
        port = {"https": 443, "http": 80}.get(scheme, 0)
    return f"{scheme}://{p.hostname.lower()}:{port}"


def encrypt_headers(headers: dict | None, *, context: str) -> str | None:
    """Encrypt a headers dict (name -> value) to one ciphertext string, or None when there is nothing
    to store. ``context`` binds the ciphertext to its row and address (e.g. ``mcp:<id>:<origin>``): it
    is sealed inside the payload and checked on decrypt, so a value moved to another row or an address
    changed by direct SQL (by an actor who does not hold the key) makes the headers refuse to decrypt
    rather than be re-sent to a new host. The whole payload is sealed, so no value or name is left in
    a readable column. Reuses the API-key Fernet (env ``API_KEY_ENCRYPTION_KEY``, outside the DB), so a
    missing or malformed key fails closed here exactly as it does for provider keys.

    Refuses a value that still carries the mask placeholder: the mask is a display token, never a
    real header value, so a route that forgets to drop it (a duplicate/re-save echoing the masked
    view) fails loudly here instead of silently storing the placeholder as the value."""
    if not headers:
        return None
    for name, value in headers.items():
        if isinstance(value, str) and HEADER_SET_MASK in value:
            raise ValueError(
                f"refusing to store the masked placeholder as the value of header {name!r}; "
                "drop masked headers before sealing"
            )
    payload = {"c": context, "h": headers}
    return _get_fernet().encrypt(json.dumps(payload).encode()).decode()


def drop_masked_headers(config: dict | None) -> dict:
    """Return ``config`` with any ``headers`` entry whose value still carries the mask removed. For a
    create/duplicate path that has no stored value to merge back: a masked header has no real value,
    so it is dropped and must be re-entered rather than stored as the placeholder."""
    if not config or not isinstance(config.get("headers"), dict):
        return dict(config or {})
    cfg = dict(config)
    cfg["headers"] = {
        k: v
        for k, v in config["headers"].items()
        if not (isinstance(v, str) and HEADER_SET_MASK in v)
    }
    return cfg


def decrypt_headers(ciphertext: str | None, *, context: str) -> dict:
    """Decrypt a headers ciphertext back to its dict, verifying it was sealed for ``context`` (the
    row + address it belongs to). ``{}`` for an empty/None value. Raises ``ValueError`` when the
    ciphertext does not decrypt with the current key OR was sealed for a different context — so the
    call path fails closed (no auth header sent) on a changed key, a row copy, or a direct-SQL address
    change, rather than sending the secret to wherever the row now points."""
    if not ciphertext:
        return {}
    try:
        raw = _get_fernet().decrypt(ciphertext.encode()).decode()
    except InvalidToken:
        raise ValueError("Failed to decrypt headers — encryption key may have changed")
    payload = json.loads(raw)
    if not isinstance(payload, dict) or "h" not in payload:
        raise ValueError("Header ciphertext is not in the expected sealed form")
    if payload.get("c") != context:
        raise ValueError("Header ciphertext is bound to a different row or address")
    return payload["h"]


def masked_header_names(headers: dict | None) -> dict:
    """The safe view of a headers dict for the API/dashboard: every name kept, every value replaced
    by ``HEADER_SET_MASK`` so a client sees which headers are set but never their values."""
    if not headers:
        return {}
    return {name: HEADER_SET_MASK for name in headers}
