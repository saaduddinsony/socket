"""Socket: keep the vendored AI library importable on litellm >= 1.114.

powabase-agentic 0.6.2 imports ``litellm.router_utils.reasoning_effort_capability``, which litellm
moved to ``litellm.litellm_core_utils.reasoning_effort_capability`` after 1.103.2. This aliases the
old import path to the new module in ``sys.modules`` before the library is imported. ``install()``
runs from the package ``__init__``, so it is in place before any submodule imports ``agentic``.
"""

from __future__ import annotations

import importlib
import sys

_OLD_PATH = "litellm.router_utils.reasoning_effort_capability"
# Where litellm moved it (newest first). Add a path here if a later litellm moves it again.
_NEW_PATHS = ("litellm.litellm_core_utils.reasoning_effort_capability",)

# Prices (and context) from litellm 1.103.2's cost map for the five models whose entries 1.114.2
# dropped or zeroed. After the bump litellm has no known price for them, where it had one on 1.103.2.
# We re-register the price so get_model_info resolves one again, but ONLY where the installed litellm
# has no entry or a zero price, so a real price in a later litellm always wins. (kimi-k3 lost both
# its price and its function-calling flag on 1.114.2; we restore only the price here — tools still
# reach the provider.)
_FALLBACK_MODEL_COST = {
    "openrouter/moonshotai/kimi-k3": {
        "input_cost_per_token": 1.7e-06, "output_cost_per_token": 8.5e-06,
        "max_tokens": 943718, "max_input_tokens": 1048576, "max_output_tokens": 943718,
        "litellm_provider": "openrouter", "mode": "chat",
    },
    "openrouter/qwen/qwen3-235b-a22b-2507": {
        "input_cost_per_token": 8.75e-08, "output_cost_per_token": 3.5e-07,
        "max_tokens": 235929, "max_input_tokens": 262144, "max_output_tokens": 235929,
        "litellm_provider": "openrouter", "mode": "chat",
    },
    "openrouter/mistralai/mistral-large-2512": {
        "input_cost_per_token": 5.5e-07, "output_cost_per_token": 1.65e-06,
        "max_tokens": 209715, "max_input_tokens": 262144, "max_output_tokens": 209715,
        "litellm_provider": "openrouter", "mode": "chat",
    },
    "claude-opus-4-20250514": {
        "input_cost_per_token": 1.5e-05, "output_cost_per_token": 7.5e-05,
        "max_tokens": 32000, "max_input_tokens": 200000, "max_output_tokens": 32000,
        "litellm_provider": "anthropic", "mode": "chat",
    },
    "claude-sonnet-4-20250514": {
        "input_cost_per_token": 3e-06, "output_cost_per_token": 1.5e-05,
        "max_tokens": 64000, "max_input_tokens": 1000000, "max_output_tokens": 64000,
        "litellm_provider": "anthropic", "mode": "chat",
    },
}


def register_fallback_prices() -> None:
    """Give the five models a known price again where the installed litellm prices them at zero or
    not at all, so get_model_info resolves a price for them. A real (non-zero) price in litellm
    always wins, so this is a no-op on a litellm that prices them. Never raises."""
    try:
        import litellm
    except Exception:
        return
    # register_model logs a benign per-model WARNING for a model not in litellm's built-in cost map
    # (cache tokens fall back to the input rate, which is fine for us). Silence just our own known
    # registrations so boot isn't spammed; the pricing is unchanged. Restored in finally.
    import logging

    litellm_logger = logging.getLogger("LiteLLM")
    previous_level = litellm_logger.level
    litellm_logger.setLevel(logging.ERROR)
    try:
        for model, data in _FALLBACK_MODEL_COST.items():
            try:
                info = litellm.get_model_info(model)
                if info and info.get("input_cost_per_token"):
                    continue  # litellm prices it; its price wins.
            except Exception:
                pass  # unmapped in this litellm: register the fallback below.
            try:
                litellm.register_model({model: data})
            except Exception:
                pass
    finally:
        litellm_logger.setLevel(previous_level)


def install() -> None:
    """Alias the moved litellm module so the vendored library's old import path resolves.

    A no-op when litellm still ships the old path (<= 1.103.x) or when litellm itself cannot be
    imported (its own import error then surfaces normally). But when litellm IS importable and the
    old path is gone AND no known new path works, this raises at import time — i.e. at service
    start, where the operator sees it — rather than letting the vendored library fail later at the
    first agent run with a bare ModuleNotFoundError. With the pinned litellm this never fires; it is
    the guard for a future litellm that moves the module again (add its path to ``_NEW_PATHS``).
    """
    if _OLD_PATH in sys.modules:
        return
    try:
        import litellm  # noqa: F401
    except Exception:
        return  # litellm not importable at all; let its own error surface where it is used.
    try:
        importlib.import_module(_OLD_PATH)
        return  # litellm still exposes the old path; nothing to alias.
    except ModuleNotFoundError:
        pass
    for candidate in _NEW_PATHS:
        try:
            module = importlib.import_module(candidate)
        except ModuleNotFoundError:
            continue
        sys.modules[_OLD_PATH] = module
        try:
            router_utils = importlib.import_module("litellm.router_utils")
            router_utils.reasoning_effort_capability = module
        except Exception:
            pass
        return
    try:
        import importlib.metadata as _md

        version = _md.version("litellm")
    except Exception:
        version = "?"
    raise RuntimeError(
        f"litellm {version} exposes neither {_OLD_PATH} nor any known new location "
        f"({', '.join(_NEW_PATHS)}); the vendored AI library cannot import reasoning_effort_"
        "capability. Add litellm's current path for it to _litellm_compat._NEW_PATHS."
    )
