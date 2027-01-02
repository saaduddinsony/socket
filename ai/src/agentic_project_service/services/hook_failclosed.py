"""Fail-closed execution for http hooks that guard a tool call.

An http hook is a guard the tenant points at their own endpoint: on a blocking event
(PreToolUse, OnRunStart, OnDelegation, PreResponse) the endpoint answers ``{"action":
"deny"}`` to stop the call or ``{"action": "allow"}`` to let it through. The upstream
executor lets the call through whenever the guard can't be reached or read — unreachable,
a timeout, a non-200, a body that isn't a JSON object, or a 200 that carries no decision.
For a guard meant to block, that lets the call through: a guard that is down stops guarding.

This installs a repo executor (the same way the outbound guard swaps ``validate_url``)
that fails CLOSED. The happy path is unchanged: a valid ``deny`` blocks, a valid ``allow``
passes, and modifications and the run-context payload behave exactly as before. What
changes is every way the guard fails to give a clear answer on a blocking event:

  * A hook carries a per-hook ``on_error`` choice in its (plaintext) config: ``"block"``
    fails closed, ``"allow"`` keeps the historic let-through. A hook with no ``on_error``
    is an existing one and stays ``"allow"`` until its owner switches it — new hooks are
    stored ``"block"`` at create, so they fail closed by default.
  * A valid ``deny`` ALWAYS blocks, on any hook, whatever ``on_error`` says.
  * A 200 with no ``allow``/``deny`` decision is a failure for a fail-closed hook. Nothing
    in Socket's docs or the hook form ever said a missing decision means allow, so a
    strict hook refuses it; a lenient hook keeps the historic "no decision = allow".
  * A non-blocking event is never blocked (the engine treats a block there as inert), so
    those hooks are left lenient regardless of ``on_error``.
  * While a hook is still lenient, a real failure on a blocking event records that it
    WOULD have blocked — the exposure its owner sees before switching it on.
"""

import logging

logger = logging.getLogger(__name__)

_installed = False


def install() -> None:
    """Replace ``agentic.agent.hooks._execute_http_hook`` with the fail-closed executor.

    ``run_hooks`` calls ``_execute_http_hook`` by module global, so swapping the module
    attribute takes effect with no change to the vendored package. Idempotent.

    Fails loudly if the outbound guard is not already on ``agentic.agent.hooks.requests``:
    the hook request must go through that guard (connect-time address checks, per-redirect
    checks, size and time caps), or a hook endpoint could redirect to an inner address or
    rebind its DNS after the url check. main.py installs the outbound guard first, so at
    this point it must be in place."""
    global _installed
    if _installed:
        return
    import agentic.agent.hooks as hooks_mod

    if not _is_guarded_requests(getattr(hooks_mod, "requests", None)):
        raise RuntimeError(
            "agentic.agent.hooks.requests is not the outbound-guarded session; install "
            "services.outbound before hook_failclosed so http hooks can't reach an inner "
            "address. Refusing to install the http hook executor."
        )
    hooks_mod._execute_http_hook = _execute_http_hook_failclosed
    _installed = True
    logger.info("Installed fail-closed http hook executor")


def _is_guarded_requests(rq) -> bool:
    """True only for the outbound guard (services.outbound._Requests), never the plain
    ``requests`` module. Identity, so a regression that leaves the raw module in place is
    caught rather than trusted."""
    if rq is None:
        return False
    from .outbound import _Requests

    return rq is _Requests


def _execute_http_hook_failclosed(
    config: dict,
    event: str,
    tool_name: str,
    data: dict,
    output: str | None,
    context=None,
):
    """Drop-in for the vendored http hook executor, failing closed on a blocking event.

    Must never raise: the engine's own dispatch treats an http raise as letting it through, so every
    path here returns a HookResult instead."""
    import agentic.agent.hooks as hooks_mod
    from agentic.agent.hooks import NON_BLOCKING_HOOK_EVENTS, HookResult

    # Take requests from the hooks module at call time, so the outbound-guarded session is
    # used whatever order the two installs ran in. The guard checks the address it actually
    # connects to (DNS rebind can't slip past) and every redirect, and caps size and time.
    requests = getattr(hooks_mod, "requests", None)

    on_error = str(config.get("on_error") or "allow").lower()
    blocking = event not in NON_BLOCKING_HOOK_EVENTS
    strict = blocking and on_error == "block"

    def _no_clear_answer(
        status: str, reason: str, *, modified_input=None, modified_output=None
    ) -> HookResult:
        """The guard gave no usable allow/deny. Fail closed when strict; otherwise let the
        call through, but on a blocking event note that a fail-closed guard WOULD have
        blocked, so the owner sees the exposure before switching it on. Any modifications a
        lenient hook returned are still carried (a block discards them)."""
        if strict:
            return HookResult(
                blocked=True,
                status=status,
                message=f"Guardrail unavailable — call blocked (fail-closed): {reason}",
            )
        if blocking:
            return HookResult(
                blocked=False,
                status=status,
                message=(
                    f"{reason} — this guard let the call through; it WOULD have blocked if "
                    "set to fail closed. Switch it to blocking once the endpoint is reliable."
                ),
                modified_input=modified_input,
                modified_output=modified_output,
            )
        return HookResult(
            blocked=False,
            status=status,
            message=reason,
            modified_input=modified_input,
            modified_output=modified_output,
        )

    # Never make the request through anything but the outbound guard. If the guard is not in
    # place (a regression, or installs out of order), fail closed rather than reach an inner
    # address: a strict hook denies, a lenient one is let through WITHOUT an unguarded call.
    if not _is_guarded_requests(requests):
        return _no_clear_answer("failed", "outbound guard not installed; request not made")

    url = config.get("url")
    if not url:
        return _no_clear_answer("failed", "hook url not configured")

    timeout = config.get("timeout_seconds", 5)
    headers = config.get("headers", {})
    payload = {"event": event, "tool_name": tool_name, "data": data}
    if output is not None:
        payload["output"] = output
    if config.get("include_run_context") is True and context is not None:
        payload["run"] = {
            "orchestration_run_id": getattr(context, "orchestration_run_id", None),
            "execution_id": getattr(context, "execution_id", None),
        }

    try:
        from agentic.agent.url_validation import SSRFError, validate_url

        try:
            validate_url(url)
        except SSRFError as e:
            # The SSRF guard already stopped the request. A strict guard still can't vet the
            # call, so it denies; a lenient one keeps today's let-through.
            return _no_clear_answer("failed", f"Hook URL blocked: {e}")

        # timeout bounds the connect/read of a single socket; max_seconds bounds the WHOLE call so an
        # endpoint that trickles bytes just under the read timeout can't hold the agent for the
        # outbound guard's 300s default. The guarded session (asserted at install) forwards
        # max_seconds to services.outbound; cap it at the hook's own timeout.
        response = requests.post(
            url, json=payload, headers=headers, timeout=timeout, max_seconds=timeout
        )
        if response.status_code != 200:
            return _no_clear_answer("failed", f"HTTP {response.status_code}")
        try:
            body = response.json()
        except Exception as e:
            return _no_clear_answer("failed", f"response body was not JSON ({type(e).__name__})")
        if not isinstance(body, dict):
            return _no_clear_answer("failed", "response body was not a JSON object")

        action = body.get("action")
        if action == "deny":
            # A deny always wins, on any hook, whatever on_error says.
            return HookResult(
                blocked=True,
                message=body.get("message", "Blocked by webhook"),
                modified_input=body.get("modified_input"),
                modified_output=body.get("modified_output"),
                status="succeeded",
            )
        if action == "allow":
            return HookResult(
                modified_input=body.get("modified_input"),
                modified_output=body.get("modified_output"),
                status="succeeded",
            )
        # A 200 with no explicit decision. Strict hooks refuse it (undocumented as allow);
        # lenient hooks keep the historic "no decision = allow", with any modifications — but
        # on a blocking event they still get the "would have blocked" line, so the owner who
        # presses "Make blocking" is not surprised.
        if strict or blocking:
            return _no_clear_answer(
                "succeeded",
                "200 with no allow/deny decision",
                modified_input=body.get("modified_input"),
                modified_output=body.get("modified_output"),
            )
        return HookResult(
            modified_input=body.get("modified_input"),
            modified_output=body.get("modified_output"),
            status="succeeded",
        )
    except requests.exceptions.Timeout as e:
        return _no_clear_answer("timed_out", f"{type(e).__name__}: {e}")
    except Exception as e:
        return _no_clear_answer("failed", f"{type(e).__name__}: {e}")
