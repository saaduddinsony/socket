"""An http hook that guards a tool call fails closed when it can't be reached or read.

Real engine: the repo executor installed over agentic's _execute_http_hook, driven through
the real run_hooks. The request goes through the outbound-guarded session on
agentic.agent.hooks.requests (the same guard services.outbound installs), so a hook endpoint
can't redirect to an inner address or rebind its DNS past the check — the guard enforces that
(see services/outbound.py and its own tests); here we prove the executor goes THROUGH it and
fails closed when it refuses, never making an unguarded call, plus a real refusal of a
link-local url.
"""

import types

import pytest
import requests as _real_requests

import agentic_project_service.models.tenant  # noqa: F401  (full ORM metadata for create_all)
import agentic.agent.hooks as hooks_mod
from agentic.agent.hooks import run_hooks
from agentic_project_service.services import hook_failclosed
from agentic_project_service.services.hook_failclosed import (
    _execute_http_hook_failclosed as guard,
)
from agentic_project_service.services.outbound import AddressNotAllowed

URL = "https://guard.example/check"


@pytest.fixture(autouse=True)
def _installed():
    hook_failclosed._installed = False
    hook_failclosed.install()  # asserts agentic.agent.hooks.requests is the guard
    yield


class _Resp:
    def __init__(self, code, body=None, raises=False):
        self.status_code = code
        self._body = body
        self._raises = raises

    def json(self):
        if self._raises:
            raise ValueError("no json")
        return self._body


def _post(result=None, exc=None, capture=None):
    def post(url, json=None, headers=None, timeout=None, max_seconds=None):
        if capture is not None:
            capture["called"] = True
            capture["json"] = json
            capture["timeout"] = timeout
            capture["max_seconds"] = max_seconds
        if exc is not None:
            raise exc
        return result

    return post


def _cfg(on_error=None, **extra):
    c = {"url": URL, "timeout_seconds": 1, **extra}
    if on_error is not None:
        c["on_error"] = on_error
    return c


def _run(monkeypatch, cfg, event="PreToolUse", post=None, ssrf=False, context=None):
    import agentic.agent.url_validation as uv

    if ssrf:
        def boom(u):
            raise uv.SSRFError("private address")

        monkeypatch.setattr(uv, "validate_url", boom)
    else:
        monkeypatch.setattr(uv, "validate_url", lambda u: None)
    if post is not None:
        # Patch the GUARDED session's post (what the executor calls), not plain requests.
        monkeypatch.setattr(hooks_mod.requests, "post", staticmethod(post))
    return guard(cfg, event, "run_sql", {"q": "select 1"}, None, context=context)


# --- the executor goes through the guard, never plain requests -----------------

def test_executor_uses_the_guarded_session(monkeypatch):
    cap = {}
    _run(monkeypatch, _cfg(on_error="block"), post=_post(result=_Resp(200, body={"action": "allow"}), capture=cap))
    assert cap.get("called") is True  # it called agentic.agent.hooks.requests.post


def test_total_time_is_capped_at_the_hook_timeout(monkeypatch):
    # An endpoint that trickles just under the read timeout must not hold the call for the outbound
    # guard's 300s default: the whole call is capped at the hook's own timeout.
    cap = {}
    _run(
        monkeypatch,
        _cfg(on_error="block", timeout_seconds=3),
        post=_post(result=_Resp(200, body={"action": "allow"}), capture=cap),
    )
    assert cap["timeout"] == 3  # per-socket connect/read
    assert cap["max_seconds"] == 3  # whole-call wall cap, not 300


def test_install_fails_loudly_without_the_guard(monkeypatch):
    # If the outbound guard isn't on the hooks module, install must refuse rather than let
    # http hooks reach an inner address.
    monkeypatch.setattr(hooks_mod, "requests", _real_requests)
    hook_failclosed._installed = False
    with pytest.raises(RuntimeError, match="outbound-guarded"):
        hook_failclosed.install()


def test_no_unguarded_call_when_guard_missing(monkeypatch):
    # Guard gone at call time: a strict hook denies and NO request is made.
    spy = {}
    monkeypatch.setattr(_real_requests, "post", _post(result=_Resp(200, body={"action": "allow"}), capture=spy))
    monkeypatch.setattr(hooks_mod, "requests", _real_requests)
    r = guard(_cfg(on_error="block"), "PreToolUse", "run_sql", {"q": "1"}, None)
    assert r.blocked is True
    assert spy.get("called") is not True  # never reached the unguarded module


# --- the guard refuses an inner address / rebind / size / time => deny ---------

@pytest.mark.parametrize(
    "label,exc",
    [
        ("inner_address_or_redirect", AddressNotAllowed("169.254.169.254 is not allowed")),
        ("dns_rebind_peer_mismatch", AddressNotAllowed("127.0.0.1 is not allowed")),
        ("never_ending", _real_requests.exceptions.Timeout("read timed out")),
        ("too_large", _real_requests.exceptions.RequestException("response too large")),
    ],
)
def test_strict_blocks_when_the_guard_refuses(monkeypatch, label, exc):
    r = _run(monkeypatch, _cfg(on_error="block"), post=_post(exc=exc))
    assert r.blocked is True, label
    assert "fail-closed" in (r.message or ""), label


def test_real_guard_denies_a_link_local_url():
    # A genuine run: no post stub, real validate_url. The guard rejects a link-local address
    # and the strict hook denies.
    r = guard(_cfg(on_error="block", url="http://169.254.169.254/"), "PreToolUse", "run_sql", {"q": "1"}, None)
    assert r.blocked is True
    assert "fail-closed" in (r.message or "")


# --- strict fails closed on every unclear answer ------------------------------

@pytest.mark.parametrize(
    "label,post,ssrf",
    [
        ("unreachable", _post(exc=_real_requests.exceptions.ConnectionError("x")), False),
        ("timeout", _post(exc=_real_requests.exceptions.Timeout("x")), False),
        ("http_500", _post(result=_Resp(500)), False),
        ("non_json", _post(result=_Resp(200, raises=True)), False),
        ("not_object", _post(result=_Resp(200, body=["x"])), False),
        ("no_decision", _post(result=_Resp(200, body={"foo": "bar"})), False),
        ("ssrf", _post(result=_Resp(200, body={"action": "deny"})), True),
    ],
)
def test_strict_blocking_fails_closed(monkeypatch, label, post, ssrf):
    r = _run(monkeypatch, _cfg(on_error="block"), post=post, ssrf=ssrf)
    assert r.blocked is True, label
    assert "fail-closed" in (r.message or ""), label


def test_strict_valid_allow_passes(monkeypatch):
    r = _run(monkeypatch, _cfg(on_error="block"), post=_post(result=_Resp(200, body={"action": "allow"})))
    assert r.blocked is False


def test_deny_always_wins_even_when_lenient(monkeypatch):
    r = _run(
        monkeypatch, _cfg(on_error="allow"),
        post=_post(result=_Resp(200, body={"action": "deny", "message": "policy: no"})),
    )
    assert r.blocked is True
    assert r.message == "policy: no"


# --- lenient (absent/allow) stays lenient, but records the exposure -----------

@pytest.mark.parametrize("on_error", [None, "allow"])
def test_lenient_blocking_fails_open_with_would_have_blocked(monkeypatch, on_error):
    r = _run(monkeypatch, _cfg(on_error=on_error), post=_post(exc=_real_requests.exceptions.ConnectionError("x")))
    assert r.blocked is False
    assert "WOULD have blocked" in (r.message or "")


def test_lenient_no_decision_gets_the_would_have_blocked_line(monkeypatch):
    # A 200 with no decision is let through (historic allow) but now carries the line, so the
    # owner who presses "Make blocking" is not surprised; modifications are still carried.
    body = {"modified_input": {"q": "redacted"}}
    r = _run(monkeypatch, _cfg(on_error="allow"), post=_post(result=_Resp(200, body=body)))
    assert r.blocked is False
    assert "WOULD have blocked" in (r.message or "")
    assert r.modified_input == {"q": "redacted"}


# --- a non-blocking event is never blocked ------------------------------------

@pytest.mark.parametrize("event", ["PostToolUse", "OnRunComplete"])
def test_non_blocking_never_blocks(monkeypatch, event):
    r = _run(monkeypatch, _cfg(on_error="block"), event=event, post=_post(exc=_real_requests.exceptions.ConnectionError("x")))
    assert r.blocked is False


def test_non_blocking_no_decision_is_plain_allow(monkeypatch):
    r = _run(monkeypatch, _cfg(on_error="block"), event="PostToolUse", post=_post(result=_Resp(200, body={})))
    assert r.blocked is False
    assert "WOULD have blocked" not in (r.message or "")


# --- the happy path is unchanged: modifications + run context -----------------

def test_allow_carries_modifications(monkeypatch):
    body = {"action": "allow", "modified_input": {"q": "redacted"}, "modified_output": "x"}
    r = _run(monkeypatch, _cfg(on_error="block"), post=_post(result=_Resp(200, body=body)))
    assert r.blocked is False
    assert r.modified_input == {"q": "redacted"} and r.modified_output == "x"


def test_include_run_context_payload(monkeypatch):
    cap = {}
    ctx = types.SimpleNamespace(orchestration_run_id="orc1", execution_id="ex1")
    _run(
        monkeypatch, _cfg(on_error="block", include_run_context=True),
        post=_post(result=_Resp(200, body={"action": "allow"}), capture=cap), context=ctx,
    )
    assert cap["json"]["run"] == {"orchestration_run_id": "orc1", "execution_id": "ex1"}


# --- install() swaps the vendored executor; run_hooks uses it -----------------

def test_install_makes_run_hooks_fail_closed(monkeypatch):
    assert hooks_mod._execute_http_hook is guard
    monkeypatch.setattr(
        hooks_mod.requests, "post",
        staticmethod(_post(exc=_real_requests.exceptions.ConnectionError("down"))),
    )
    import agentic.agent.url_validation as uv

    monkeypatch.setattr(uv, "validate_url", lambda u: None)
    hook = hooks_mod.HookConfig(
        event="PreToolUse", type="http", config=_cfg(on_error="block"),
        matcher=None, enabled=True, id="h1", position=0,
    )
    result = run_hooks("PreToolUse", "run_sql", {"q": "select 1"}, None, [hook])
    assert result.blocked is True
    assert "fail-closed" in (result.message or "")
