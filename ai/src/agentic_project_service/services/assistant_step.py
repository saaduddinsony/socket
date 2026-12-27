"""One step of an assistant whose tools run somewhere else.

Socket's dashboard has an assistant, Project Copilot. What it may read and change depends on
the person who asks, and only the dashboard knows that person and their role. So the dashboard
holds the conversation and runs the tools, and this service does the one thing it alone can do:
call the model with the project's own provider key. The key never leaves this service.

A step is one call of the model: messages and tool definitions in, text and tool calls out.
"""

from __future__ import annotations

import json
import logging
from collections.abc import Iterator
from typing import Any

import litellm

from .ai_provider_keys_resolver import _BYOK_PROVIDER_ALIAS
from .copilot_config import COPILOT_MODEL_OPTIONS
from .llm_availability import list_byok_providers, platform_supports
from .llm_call import with_llm_key

logger = logging.getLogger(__name__)

# What `auto` stands for: the first of these that the project has a key for. Good at calling
# tools, and not the most expensive one of its provider.
AUTO_ORDER = (
    "claude-sonnet-5-5",
    "gpt-5.2",
    "gemini/gemini-2.5-pro",
)

MAX_MESSAGES = 200
MAX_TOOLS = 32
MAX_CHARS = 600_000
MAX_OUTPUT_TOKENS = 8_000
TIMEOUT_SECONDS = 120

_ROLES = {"system", "user", "assistant", "tool"}


class StepRefused(Exception):
    """A request that never reaches a model. ``code`` is for the dashboard to act on."""

    def __init__(self, status: int, code: str, message: str):
        self.status = status
        self.code = code
        super().__init__(message)


def _has_key(model: str, with_key: frozenset[str]) -> bool:
    try:
        _, provider, _, _ = litellm.get_llm_provider(model)
    except Exception:
        return False
    saved_as = _BYOK_PROVIDER_ALIAS.get(provider, provider)
    return saved_as in with_key or platform_supports(provider)


def list_models() -> dict[str, Any]:
    """The models an assistant can use, which of them have a key, and what `auto` means now."""
    with_key = list_byok_providers()

    models = [
        {"id": model, "label": label, "available": _has_key(model, with_key)}
        for label, model in COPILOT_MODEL_OPTIONS
    ]
    usable = [m["id"] for m in models if m["available"]]
    auto = next((m for m in AUTO_ORDER if m in usable), usable[0] if usable else None)
    return {"models": models, "auto": auto}


def choose_model(wanted: str | None) -> str:
    """The model to call, or a refusal that says what is missing."""
    known = list_models()
    if not wanted or wanted == "auto":
        if known["auto"] is None:
            raise StepRefused(409, "no_model", "This project has no key of an AI provider yet.")
        return known["auto"]
    for model in known["models"]:
        if model["id"] == wanted:
            if model["available"]:
                return wanted
            raise StepRefused(
                409, "no_key_for_model", f"This project has no key for {model['label']}."
            )
    raise StepRefused(400, "unknown_model", "This model is not in the list.")


def check_request(data: Any) -> tuple[list[dict], list[dict]]:
    """The messages and tools of a request, or a refusal."""

    def refuse(message: str):
        raise StepRefused(400, "bad_request", message)

    if not isinstance(data, dict):
        refuse("The body must be an object")
    messages, tools = data.get("messages"), data.get("tools") or []
    if not isinstance(messages, list) or not messages:
        refuse("'messages' must be a list that is not empty")
    if len(messages) > MAX_MESSAGES:
        refuse(f"At most {MAX_MESSAGES} messages")
    if any(not isinstance(m, dict) or m.get("role") not in _ROLES for m in messages):
        refuse("Every message needs a role: system, user, assistant or tool")
    if not isinstance(tools, list) or len(tools) > MAX_TOOLS:
        refuse(f"'tools' must be a list of at most {MAX_TOOLS}")
    if any(not isinstance(t, dict) or t.get("type") != "function" for t in tools):
        refuse("Every tool must be of the type 'function'")
    if len(json.dumps([messages, tools])) > MAX_CHARS:
        refuse("The conversation is too long")
    return messages, tools


def _why(error: Exception) -> tuple[str, str]:
    """A code and a sentence for a failed call. Never the provider's own text: it can hold a key."""
    if isinstance(error, (litellm.AuthenticationError, litellm.PermissionDeniedError)):
        return "key_refused", "The AI provider refused the key of this project."
    if isinstance(error, litellm.RateLimitError):
        return "rate_limited", "The AI provider's limit or credit for this key is used up for now."
    if isinstance(error, litellm.ContextWindowExceededError):
        return "too_long", "This chat is too long for the model. Start a new one."
    if isinstance(error, litellm.NotFoundError):
        return "model_not_found", "The AI provider does not offer this model for this key."
    if isinstance(error, (litellm.Timeout, litellm.APIConnectionError)):
        return "unreachable", "The AI provider did not answer."
    return "failed", "The AI provider could not answer this."


def run_step(model: str, messages: list[dict], tools: list[dict]) -> Iterator[dict[str, Any]]:
    """Calls the model and yields `delta`, then `tool_calls` if there are any, then `done`.

    A failure is an `error` event, because the answer has started by then.
    """
    calls: dict[int, dict[str, str]] = {}
    finish = None
    try:
        with with_llm_key(model) as api_key:
            stream = litellm.completion(
                model=model,
                messages=messages,
                tools=tools or None,
                stream=True,
                max_tokens=MAX_OUTPUT_TOKENS,
                timeout=TIMEOUT_SECONDS,
                api_key=api_key,
                drop_params=True,
            )
            for chunk in stream:
                if not chunk.choices:
                    continue
                choice = chunk.choices[0]
                finish = choice.finish_reason or finish
                if choice.delta.content:
                    yield {"event": "delta", "text": choice.delta.content}
                for part in choice.delta.tool_calls or []:
                    call = calls.setdefault(
                        part.index or 0, {"id": "", "name": "", "arguments": ""}
                    )
                    call["id"] = part.id or call["id"]
                    if part.function:
                        call["name"] = part.function.name or call["name"]
                        call["arguments"] += part.function.arguments or ""
    except Exception as error:
        code, message = _why(error)
        logger.warning("assistant step failed: %s (%s)", code, type(error).__name__)
        yield {"event": "error", "code": code, "error": message}
        return
    if calls:
        yield {"event": "tool_calls", "calls": [calls[index] for index in sorted(calls)]}
    yield {"event": "done", "model": model, "finish": finish}
