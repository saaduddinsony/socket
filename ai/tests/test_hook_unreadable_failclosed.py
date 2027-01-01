"""A blocking hook whose stored header can't be read denies the call.

Real Fernet encryption, the real Hook model's get_config, the real hook_loader and the real
agentic run_hooks engine. Cases: key missing, another key, row moved to another url, and a hook
with no secret header (loads unchanged).
"""

import os

import pytest
from cryptography.fernet import Fernet

from agentic.agent.hooks import run_hooks
from agentic_project_service.models.tenant import Hook
from agentic_project_service.services import encryption
from agentic_project_service.services.hook_loader import _hook_config_for_row

BLOCKING = ("PreToolUse", "OnRunStart", "OnDelegation", "PreResponse")
NON_BLOCKING = ("PostToolUse", "OnRunComplete")


@pytest.fixture
def key_a(monkeypatch):
    k = Fernet.generate_key().decode()
    monkeypatch.setenv("API_KEY_ENCRYPTION_KEY", k)
    encryption._fernet = None
    yield k
    encryption._fernet = None


def _http_hook(event="PreToolUse", url="https://guard.example/check", header="secret-token"):
    h = Hook()
    h.id = "hk-seal-1"
    h.event = event
    h.type = "http"
    h.matcher = None
    h.enabled = True
    h.position = 0
    h.set_config({"url": url, "headers": {"Authorization": header}})
    return h


def _rotate_key(monkeypatch, new_key):
    if new_key is None:
        monkeypatch.delenv("API_KEY_ENCRYPTION_KEY", raising=False)
    else:
        monkeypatch.setenv("API_KEY_ENCRYPTION_KEY", new_key)
    encryption._fernet = None


def _run(hook_cfg, event, tool="run_sql"):
    return run_hooks(event, tool, {"q": "select 1"}, None, [hook_cfg])


# --- the control: a readable hook still loads unchanged -----------------------

def test_readable_http_hook_loads_unchanged(key_a):
    row = _http_hook()
    cfg = _hook_config_for_row(row)
    assert cfg.type == "http"
    assert cfg.config["url"] == "https://guard.example/check"
    assert cfg.config["headers"] == {"Authorization": "secret-token"}
    assert cfg.id == "hk-seal-1"


def test_hook_with_no_secret_header_loads_unchanged(key_a):
    # A hook that carries no header decrypts fine and must go on exactly as before —
    # it is not broken data, so it is never turned into a denier.
    row = Hook()
    row.id = "hk-plain"
    row.event = "PreToolUse"
    row.type = "http"
    row.matcher = None
    row.enabled = True
    row.position = 0
    row.set_config({"url": "https://guard.example/check"})  # no headers
    cfg = _hook_config_for_row(row)
    assert cfg.type == "http"
    assert cfg.config["url"] == "https://guard.example/check"
    assert "headers" not in cfg.config or not cfg.config["headers"]


# --- the fix: unreadable header => deny on blocking, inert line on non-blocking

def _assert_denies(cfg, row_id="hk-seal-1"):
    assert cfg.type == "rule", "an unreadable hook must become a deny, not be dropped"
    assert cfg.id == row_id
    for ev in BLOCKING:
        cfg.event = ev
        r = _run(cfg, ev)
        assert r.blocked is True, f"{ev} must fail closed"
        assert row_id in (r.message or ""), "the run message names the hook"
        assert "re-enter" in (r.message or "").lower()
    for ev in NON_BLOCKING:
        cfg.event = ev
        r = _run(cfg, ev)
        assert r.blocked is False, f"{ev} is non-blocking; a block there is inert"
        assert r.executions and r.executions[0].message == cfg.config["message"], (
            "the skip is still recorded as a line in the run"
        )


def test_key_missing_denies(key_a, monkeypatch):
    row = _http_hook(event="PreToolUse")
    _rotate_key(monkeypatch, None)  # the key is gone after the header was sealed
    cfg = _hook_config_for_row(row)
    _assert_denies(cfg)


def test_wrong_key_denies(key_a, monkeypatch):
    row = _http_hook(event="PreToolUse")
    _rotate_key(monkeypatch, Fernet.generate_key().decode())  # a different key now
    cfg = _hook_config_for_row(row)
    _assert_denies(cfg)


def test_row_moved_to_another_url_denies(key_a):
    # Sealed under one url; the ciphertext binds to hook:id:origin. A direct-SQL move to
    # another url breaks the binding under the SAME key, so it must deny, not open.
    row = _http_hook(event="PreToolUse", url="https://guard-a.example/check")
    row.config = dict(row.config, url="https://guard-b.example/check")  # moved address
    with pytest.raises(Exception):
        row.get_config()  # the binding really is broken (sanity: same key, new origin)
    cfg = _hook_config_for_row(row)
    _assert_denies(cfg)


def test_denier_is_scoped_to_the_hooks_matcher(key_a, monkeypatch):
    # A guard that only gated run_sql must, when broken, still only block run_sql —
    # every other tool goes on.
    row = _http_hook(event="PreToolUse")
    row.matcher = "run_sql"
    _rotate_key(monkeypatch, None)
    cfg = _hook_config_for_row(row)
    assert cfg.matcher == "run_sql"
