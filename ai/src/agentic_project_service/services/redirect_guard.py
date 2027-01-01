"""Strip request headers on a cross-origin redirect, for every plain ``requests`` call.

The MCP client, custom HTTP tools and http hooks call ``requests.post``/``requests.request`` directly
(in the agentic dependency, which this repo does not vendor in source), so they use a plain
``requests.Session`` that follows redirects. This installs, on the base session, the same stripping
the repo's own ``outbound._Session`` already does: on a redirect that crosses origin
(scheme/host/port) every header except the handful safe for any host is removed, so an auth header is
never carried to another origin. A same-origin redirect is unchanged. Fails closed: when the two urls
can't be compared, the redirect is treated as cross-origin and the headers are stripped. Idempotent;
install once at start-up.
"""

from __future__ import annotations

import logging
from urllib.parse import urlsplit

import requests

from .outbound import _FOR_ANY_HOST

logger = logging.getLogger(__name__)

_DEFAULT_PORT = {"https": 443, "http": 80}

_installed = False


def _origin(url: str | None) -> tuple:
    """(scheme, host, port) of a url, raising on a malformed one (e.g. a non-numeric port) so the
    caller can fail closed rather than guess."""
    p = urlsplit(url or "")
    port = p.port  # raises ValueError on a bad port
    if port is None:
        port = _DEFAULT_PORT.get((p.scheme or "").lower())
    return ((p.scheme or "").lower(), (p.hostname or "").lower(), port)


def _crosses_origin(old_url: str, new_url: str) -> bool:
    """True when the redirect target is a different origin — OR when either url can't be parsed, so
    an unparseable Location (the answering server chooses it) is treated as cross-origin and stripped
    rather than trusted."""
    try:
        return _origin(old_url) != _origin(new_url)
    except ValueError:
        return True


def install_redirect_header_guard() -> None:
    """Monkeypatch ``requests.sessions.Session.rebuild_auth`` so a cross-origin redirect drops every
    header except the handful safe for any host. The repo's ``outbound._Session`` has its own
    ``rebuild_auth`` and is unaffected; only the base session (used by plain ``requests.post``) gains
    this. Safe to call more than once."""
    global _installed
    if _installed:
        return
    original = requests.sessions.Session.rebuild_auth

    def rebuild_auth(self, prepared_request, response):  # noqa: ANN001
        original(self, prepared_request, response)  # keep requests' own redirect handling, then add:
        # Not wrapped in a swallowing try: if the comparison can't be made we strip (see
        # _crosses_origin), and if the strip itself were to fail the error propagates so the request
        # is not sent — never let a header reach another origin because a check errored.
        if _crosses_origin(response.request.url, prepared_request.url):
            for name in list(prepared_request.headers):
                if name.lower() not in _FOR_ANY_HOST:
                    del prepared_request.headers[name]

    rebuild_auth.__wrapped__ = original  # type: ignore[attr-defined]
    requests.sessions.Session.rebuild_auth = rebuild_auth
    _installed = True
    logger.info("Installed cross-origin redirect header guard on requests.Session")
