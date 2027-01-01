"""Provider keys given for one run (Socket addition).

A run request may carry ``provider_keys``, a map of provider name to API key:

    {"message": "...", "provider_keys": {"openai": "sk-..."}}

For that run a given key is used instead of the project's stored key for the
same provider, for the agent, the orchestration's coordinator and every
sub-agent. This lets one project serve customers who each bring their own
model account.

Rules, enforced here:

- Only the service role key may send the field. An end user's token gets 403.
- The keys are never written anywhere: not to the database, not to the run's
  stored messages or events, not to logs. They live in the request and in the
  worker thread's context for the length of the run.
- They are not validated against the provider first; a wrong key fails the
  run with the provider's own error.
"""

from __future__ import annotations

import contextvars
from typing import Any

FIELD = "provider_keys"
ALLOWED_PROVIDERS = frozenset({"openai", "anthropic", "google", "openrouter"})
MAX_KEY_LENGTH = 512
_G_ATTR = "socket_run_provider_keys"

# Set inside the worker thread's copied context only (never in a request
# thread's own context, which outlives the request).
run_provider_keys_var: contextvars.ContextVar[dict[str, str] | None] = contextvars.ContextVar(
    "socket_run_provider_keys", default=None
)


def parse_run_provider_keys(data: Any) -> tuple[dict[str, str], str | None]:
    """Read and check the field. Returns ``(keys, error message or None)``."""
    if not isinstance(data, dict) or FIELD not in data or data[FIELD] is None:
        return {}, None
    raw = data[FIELD]
    if not isinstance(raw, dict):
        return {}, f"{FIELD} must be an object that maps a provider name to an API key"
    keys: dict[str, str] = {}
    for provider, value in raw.items():
        if provider not in ALLOWED_PROVIDERS:
            allowed = ", ".join(sorted(ALLOWED_PROVIDERS))
            return {}, f"{FIELD}: unknown provider {str(provider)[:40]!r}. Use one of: {allowed}"
        if not isinstance(value, str) or not value.strip():
            return {}, f"{FIELD}.{provider} must be a non-empty string"
        value = value.strip()
        if len(value) > MAX_KEY_LENGTH or any(ch.isspace() or ord(ch) < 32 for ch in value):
            return {}, f"{FIELD}.{provider} is not a valid API key"
        keys[provider] = value
    return keys, None


def bind_to_request(keys: dict[str, str]) -> None:
    """Keep the run's keys on the request, where the key resolver finds them."""
    from flask import g

    setattr(g, _G_ATTR, dict(keys) if keys else None)


def current_run_provider_keys() -> dict[str, str]:
    """The keys of the run this code is working for, or ``{}``."""
    from_context = run_provider_keys_var.get()
    if from_context:
        return from_context
    try:
        from flask import g, has_app_context

        if has_app_context():
            return getattr(g, _G_ATTR, None) or {}
    except Exception:
        pass
    return {}


def carry_into(context: contextvars.Context) -> None:
    """Make the request's run keys visible inside a worker thread's context."""
    keys = current_run_provider_keys()
    if keys:
        context.run(run_provider_keys_var.set, dict(keys))


def without_run_provider_keys(data: Any) -> Any:
    """A copy of a request body that is safe to store or log."""
    if isinstance(data, dict) and FIELD in data:
        return {k: v for k, v in data.items() if k != FIELD}
    return data


def accept_run_provider_keys(data: Any, *, is_service_role: bool) -> tuple[str, int] | None:
    """Check the field on a run request and bind it to the request.

    Returns ``None`` when the run may go on, else ``(error message, status)``.
    """
    if isinstance(data, dict) and data.get(FIELD) is not None and not is_service_role:
        return (
            f"{FIELD} may only be set with the project's service role key",
            403,
        )
    keys, error = parse_run_provider_keys(data)
    if error:
        return error, 400
    bind_to_request(keys)
    return None
