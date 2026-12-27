"""Provider keys sent with one run. Part of Socket, not of powabase-ai 0.15.0.

A run may carry its own model provider keys (``provider_keys`` in the request
body). They replace the project's saved keys for that run and nothing else:

* They live in a context variable of the run, never in a table, a queue or a
  background task. When the run ends they are gone.
* They are never written to a log, a table, an event or an answer. Whatever a
  run logs, stores or sends while keys are bound goes through :func:`redact`,
  because providers and HTTP libraries repeat a key in their error texts
  (services/run_request.py has the three places).
* Only the service role may send them. A provider shows the owner of a key
  every request made with it, so an end user who could bring a key would read
  the agent's instructions and the documents it searched.
"""

from __future__ import annotations

import contextvars
import re
from contextlib import contextmanager
from typing import Any

# The names the project's saved keys use (routes/ai_provider_keys.py).
RUN_KEY_PROVIDERS = ("openai", "anthropic", "google", "openrouter")
# What provider keys are made of. Anything else is a paste gone wrong.
_KEY = re.compile(r"[A-Za-z0-9._~+/=:@-]{8,512}")
_ALIASES = {"gemini": "google"}
REDACTED = "[provider key]"

_run_keys: contextvars.ContextVar[dict[str, str] | None] = contextvars.ContextVar(
    "run_provider_keys", default=None
)


def parse_run_provider_keys(data: dict) -> tuple[dict[str, str], str | None]:
    """Read ``provider_keys`` from a run body. Returns (keys, error).

    No error text repeats a value the caller sent: a key put in the wrong
    place must not come back in a response or end up in a log.
    """
    raw = data.get("provider_keys")
    if raw is None:
        return {}, None
    if not isinstance(raw, dict) or not raw:
        return {}, "'provider_keys' must be an object of provider names and keys"
    keys: dict[str, str] = {}
    for name, value in raw.items():
        provider = _ALIASES.get(name, name)
        if provider not in RUN_KEY_PROVIDERS:
            return {}, "'provider_keys' accepts only: " + ", ".join(RUN_KEY_PROVIDERS)
        if provider in keys:
            return {}, f"'provider_keys' names {provider} twice"
        if not isinstance(value, str) or not value.strip():
            return {}, f"the key for {provider} must be a non-empty string"
        value = value.strip()
        if not _KEY.fullmatch(value):
            return {}, f"the key for {provider} is not a valid key"
        keys[provider] = value
    return keys, None


def get_run_provider_keys() -> dict[str, str]:
    return _run_keys.get() or {}


def set_run_provider_keys(keys: dict[str, str] | None) -> contextvars.Token:
    return _run_keys.set(dict(keys) if keys else None)


def reset_run_provider_keys(token: contextvars.Token) -> None:
    """Undo :func:`set_run_provider_keys`.

    A streamed response is a generator that the server may close from another
    context, where the token does not belong; there is nothing to undo there.
    """
    try:
        _run_keys.reset(token)
    except ValueError:
        pass


@contextmanager
def run_provider_keys(keys: dict[str, str] | None):
    token = set_run_provider_keys(keys)
    try:
        yield
    finally:
        reset_run_provider_keys(token)


def redact(value: Any, keys: dict[str, str] | None = None) -> Any:
    """``value`` without any key of this run, at any depth.

    Returns the value itself when the run brought no keys, so runs without
    keys pay nothing.
    """
    secrets = list((get_run_provider_keys() if keys is None else keys).values())
    if not secrets:
        return value
    return _redact(value, sorted(secrets, key=len, reverse=True))


def _redact(value: Any, secrets: list[str]) -> Any:
    if isinstance(value, str):
        for secret in secrets:
            if secret in value:
                value = value.replace(secret, REDACTED)
        return value
    if isinstance(value, dict):
        return {_redact(k, secrets): _redact(v, secrets) for k, v in value.items()}
    if isinstance(value, list):
        return [_redact(v, secrets) for v in value]
    if isinstance(value, tuple):
        return tuple(_redact(v, secrets) for v in value)
    return value


def redact_statement_values(values: Any) -> Any:
    """The values of a database statement without the keys of this run.

    psycopg gets JSON columns as a wrapper around the value.
    """
    if not get_run_provider_keys():
        return values

    def clean(value: Any) -> Any:
        if isinstance(value, dict):
            return {name: clean(item) for name, item in value.items()}
        if isinstance(value, (list, tuple)):
            return type(value)(clean(item) for item in value)
        if type(value).__module__ == "psycopg.types.json" and hasattr(value, "obj"):
            return type(value)(redact(value.obj), dumps=value.dumps)
        return redact(value)

    return clean(values)
