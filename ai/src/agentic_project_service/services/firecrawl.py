"""Which Firecrawl a request goes to, and whose key it carries.

The operator's key (``FIRECRAWL_API_KEY`` in the service's environment) goes to the operator's own
Firecrawl: Firecrawl's public API by default, or the address the operator sets in the service's
environment (``FIRECRAWL_API_BASE``). An operator who already runs their own Firecrawl, with both in
the environment, keeps working after an update without doing anything.

A *project* may point at a different Firecrawl by overriding ``FIRECRAWL_API_BASE`` in Project
Settings. Only then does it need its own key in ``FIRECRAWL_API_KEY_SELF``; the operator's key is
never sent to an address a project chose.
"""

from __future__ import annotations

import os
from urllib.parse import urlsplit

from .settings_registry import get_setting

# Firecrawl's public API, used when the operator sets no base of their own
FIRECRAWL_PUBLIC_API = "https://api.firecrawl.dev/v1"


def operator_base() -> str:
    """The operator's own Firecrawl: their ``FIRECRAWL_API_BASE`` from the environment, or the
    public API. The operator's key is only ever sent here."""
    return (os.environ.get("FIRECRAWL_API_BASE") or FIRECRAWL_PUBLIC_API).rstrip("/")


class FirecrawlNotConfigured(Exception):
    """No key to use for the Firecrawl address this project points at."""


def _origin(url: str) -> tuple[str, str, int]:
    parts = urlsplit(url if "://" in url else f"https://{url}")
    scheme = (parts.scheme or "https").lower()
    return scheme, (parts.hostname or "").lower(), parts.port or (443 if scheme == "https" else 80)


def firecrawl_target() -> tuple[str, str]:
    """The base to call and the key to send. Raises when a project's own base has no key of its own.

    The operator's key goes only to the operator's own Firecrawl (``operator_base()``, set in the
    service's environment). When a project overrides the base to a different address, that address
    uses the project's own ``FIRECRAWL_API_KEY_SELF``, and nothing is sent there without it.
    """
    own = operator_base()
    base = (get_setting("FIRECRAWL_API_BASE") or own).rstrip("/")
    if _origin(base) == _origin(own):
        key = os.environ.get("FIRECRAWL_API_KEY", "")
        if not key:
            raise FirecrawlNotConfigured("FIRECRAWL_API_KEY missing from pod env")
        return own, key
    key = (get_setting("FIRECRAWL_API_KEY_SELF") or "").strip()
    if not key:
        raise FirecrawlNotConfigured(
            "This project points FIRECRAWL_API_BASE at a Firecrawl other than the operator's, so it "
            "needs its own key in FIRECRAWL_API_KEY_SELF under Project Settings. The operator's key "
            "is not sent there."
        )
    return base, key
