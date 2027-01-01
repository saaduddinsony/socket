"""The litellm shim keeps the vendored library importable.

Fails if importing the package no longer makes ``agentic`` import — e.g. a later litellm moves the
reasoning-effort module to a path ``_litellm_compat`` does not know, so the pin needs a new entry.
This is the guard the coordinator asked for: it runs on whatever litellm the lock resolves (1.114.2
in CI), and the old import path must resolve through the shim.
"""

import importlib
import sys

import pytest


def test_install_raises_clearly_at_start_when_no_path_works(monkeypatch):
    # Q5: if litellm is present but the module is at neither the old nor any known new path, the
    # shim must fail loudly here (at import/start), not leave the vendored library to crash later.
    from agentic_project_service import _litellm_compat as compat

    real_import = importlib.import_module
    gone = {compat._OLD_PATH, *compat._NEW_PATHS}

    def fake_import(name, *args, **kwargs):
        if name in gone:
            raise ModuleNotFoundError(name)
        return real_import(name, *args, **kwargs)

    monkeypatch.setattr(compat.importlib, "import_module", fake_import)
    monkeypatch.delitem(sys.modules, compat._OLD_PATH, raising=False)
    with pytest.raises(RuntimeError, match="reasoning_effort"):
        compat.install()


def test_importing_the_package_runs_the_shim_and_agentic_imports():
    # Importing the package runs _litellm_compat.install() in its __init__.
    import agentic_project_service  # noqa: F401

    # The vendored module that does the old-path import must load.
    routing = importlib.import_module("agentic.llm.routing")
    assert routing is not None

    # Both names the vendored library needs resolve through the (possibly aliased) old path.
    mod = importlib.import_module("litellm.router_utils.reasoning_effort_capability")
    assert hasattr(mod, "nearest_declared_reasoning_effort")
    assert hasattr(mod, "resolve_supported_reasoning_efforts")


def test_install_is_idempotent_and_safe_to_call_again():
    from agentic_project_service import _litellm_compat

    _litellm_compat.install()
    _litellm_compat.install()
    assert "litellm.router_utils.reasoning_effort_capability" in __import__("sys").modules
