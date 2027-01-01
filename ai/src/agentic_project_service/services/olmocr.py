"""OlmOCR: an operator-configured OCR endpoint for document text extraction.

This was built and checked against olmOCR's published serving contract (its own client code and
docs), not a live server — none was available here or in the release environment. The request and
response shape, the prompt, the image size and the token-limit handling match that contract; the
first operator to point it at a real olmOCR endpoint confirms it end to end.

OlmOCR is off until the operator points the service at an OlmOCR endpoint and gives it a key
(``OLMOCR_BASE_URL`` + ``OLMOCR_API_KEY`` in the service's environment). Until both are set, the
method is simply unavailable — selecting it falls through to the ordinary extraction fallback chain,
exactly as an unconfigured LightOn or Mistral key does.

Mirrors the Firecrawl pattern (``services/firecrawl.py``): the operator's key goes only to the
operator's own endpoint; a project that overrides the base in Project Settings must supply its own
key in ``OLMOCR_API_KEY_SELF``, and the operator's key is never sent to an address a project chose.

Every call to an OlmOCR endpoint goes through ``services/outbound`` so an operator- or
project-supplied URL can only reach a public address — never the container's own network, a private
range, or a cloud metadata address — unless the operator has turned private addresses on
(``SOCKET_AGENT_PRIVATE_ADDRESSES``). The hosted endpoint itself, its billing and its licence are
the operator's to provide; this module only configures, guards and calls it.
"""

from __future__ import annotations

import base64
import os
import re
from urllib.parse import urlsplit

from . import outbound
from .settings_registry import get_setting

# The result-method name the engine reports for an OlmOCR extraction; billed as ocr_pages.
OLMOCR_RESULT_METHOD = "olmocr_ocr"

# How long to wait on the endpoint, seconds. Operators serving a slow model can raise it.
OLMOCR_TIMEOUT = float(os.environ.get("OLMOCR_TIMEOUT_SECONDS", "120"))

# The model name the endpoint serves. OlmOCR's own release; the operator may serve a different build
# or point at a provider that hosts it, so it is configurable (OLMOCR_MODEL), defaulting to the
# published release. See https://huggingface.co/allenai/olmOCR-2-7B-1025-FP8 (`vllm serve "<model>"`).
OLMOCR_DEFAULT_MODEL = "allenai/olmOCR-2-7B-1025-FP8"

# The instruction OlmOCR is trained to answer, copied VERBATIM from olmocr's own
# build_no_anchoring_v4_yaml_prompt() (olmocr>=0.4.0). The model is tuned for this exact prompt and
# returns YAML front matter (primary_language, is_rotation_valid, rotation_correction, is_table,
# is_diagram) followed by the page's text, so it is sent word for word for any server or provider
# that hosts the model. Longest image side should be 1288px (the renderer's job, in the caller).
#
# Source and licence: this string comes from the olmocr project by the Allen Institute for AI (Ai2),
# https://github.com/allenai/olmocr, under the Apache License, Version 2.0. Only the prompt text is
# used; no olmocr code is included. Recorded in the repository's NOTICE file.
OLMOCR_PROMPT = (
    "Attached is one page of a document that you must process. Just return the plain text "
    "representation of this document as if you were reading it naturally. Convert equations to "
    "LateX and tables to HTML. If there are any figures or charts, label them with the following "
    "markdown syntax ![Alt text describing the contents of the figure]"
    "(page_startx_starty_width_height.png) Return your output as markdown, with a front matter "
    "section on top specifying values for the primary_language, is_rotation_valid, "
    "rotation_correction, is_table, and is_diagram parameters."
)

# Sampling OlmOCR documents for this model.
OLMOCR_TEMPERATURE = 0.1
OLMOCR_MAX_TOKENS = int(os.environ.get("OLMOCR_MAX_TOKENS", "8192"))

_FRONT_MATTER = re.compile(r"\A\s*---\s*\n.*?\n---\s*\n?", re.DOTALL)


def model_name() -> str:
    """The served model name; a project may override it in settings, else the operator env/default."""
    return (
        (get_setting("OLMOCR_MODEL") or "").strip()
        or (os.environ.get("OLMOCR_MODEL") or "").strip()
        or OLMOCR_DEFAULT_MODEL
    )


def strip_front_matter(text: str) -> str:
    """Return the page text with OlmOCR's leading YAML front matter block removed, if present."""
    return _FRONT_MATTER.sub("", text, count=1).strip()


class OlmOCRNotConfigured(Exception):
    """OlmOCR has no endpoint+key to use (for the address this project points at)."""


class OlmOCRPageTruncated(Exception):
    """The model's answer for a page was cut off by the token limit (finish_reason "length"),
    so the page text is incomplete. Raised rather than returning half a page silently; the
    caller records which page and, if it recurs, OLMOCR_MAX_TOKENS can be raised."""


class OlmOCRAuthError(Exception):
    """The endpoint refused the request in a way retrying won't fix (401/403/404): a wrong key,
    no access, or the wrong path. The caller stops the whole document at once."""

    def __init__(self, status: int, message: str = ""):
        self.status = status
        super().__init__(message or f"OlmOCR endpoint returned {status}")


class OlmOCRTransientError(Exception):
    """A failure that may pass: a connection error, a timeout, 429, or a 5xx. Carries the
    server's Retry-After in seconds when it gave one. The caller retries briefly, then counts
    it toward the consecutive-failure limit that stops a document."""

    def __init__(self, message: str, *, retry_after: float | None = None):
        self.retry_after = retry_after
        super().__init__(message)


def _retry_after_seconds(resp) -> float | None:
    """Parse a Retry-After header (delta-seconds form) into seconds, or None."""
    try:
        value = resp.headers.get("Retry-After") if resp is not None else None
    except Exception:
        return None
    if not value:
        return None
    try:
        return max(0.0, float(value))
    except (TypeError, ValueError):
        return None  # HTTP-date form is not honoured; a bounded backoff is used instead


def operator_base() -> str | None:
    """The operator's own OlmOCR endpoint from the service's environment, or None when unset."""
    base = (os.environ.get("OLMOCR_BASE_URL") or "").strip()
    return base.rstrip("/") or None


def _origin(url: str) -> tuple[str, str, int]:
    parts = urlsplit(url if "://" in url else f"https://{url}")
    scheme = (parts.scheme or "https").lower()
    return scheme, (parts.hostname or "").lower(), parts.port or (443 if scheme == "https" else 80)


def is_configured() -> bool:
    """Whether OlmOCR can run for this project (an endpoint and a key are both set)."""
    try:
        olmocr_target()
        return True
    except OlmOCRNotConfigured:
        return False


def olmocr_target() -> tuple[str, str]:
    """The base to call and the key to send, or raise OlmOCRNotConfigured.

    The operator's key (``OLMOCR_API_KEY``) goes only to the operator's own endpoint
    (``OLMOCR_BASE_URL``). A project may point ``OLMOCR_BASE_URL`` at a different endpoint in Project
    Settings; that endpoint uses the project's own ``OLMOCR_API_KEY_SELF`` and nothing is sent there
    without it.
    """
    own = operator_base()
    project_base = (get_setting("OLMOCR_BASE_URL") or "").strip().rstrip("/") or None
    base = project_base or own
    if not base:
        raise OlmOCRNotConfigured(
            "OlmOCR is off: set OLMOCR_BASE_URL and OLMOCR_API_KEY in the service's environment."
        )
    if own is not None and _origin(base) == _origin(own):
        key = (os.environ.get("OLMOCR_API_KEY") or "").strip()
        if not key:
            raise OlmOCRNotConfigured("OLMOCR_API_KEY missing from the service's environment")
        return own, key
    key = (get_setting("OLMOCR_API_KEY_SELF") or "").strip()
    if not key:
        raise OlmOCRNotConfigured(
            "This project points OLMOCR_BASE_URL at an endpoint other than the operator's, so it "
            "needs its own key in OLMOCR_API_KEY_SELF under Project Settings. The operator's key is "
            "not sent there."
        )
    return base, key


def check_base(base: str) -> None:
    """Refuse an endpoint that is not a public web address (see services/outbound.check_url).

    Raises outbound.AddressNotAllowed when the endpoint resolves to the container's own network, a
    private range, or a cloud metadata address — unless the operator has turned private addresses on.
    """
    outbound.check_url(base)


def _chat_url(base: str) -> str:
    """The chat-completions URL for an OpenAI-compatible base (vLLM serves /v1/chat/completions)."""
    b = base.rstrip("/")
    if b.endswith("/chat/completions"):
        return b
    if not b.endswith("/v1"):
        b = f"{b}/v1"
    return f"{b}/chat/completions"


def extract_page(image_png: bytes, *, mime: str = "image/png") -> str:
    """OCR ONE already-rendered page image and return its text (front matter removed).

    This is the documented OlmOCR serving contract: an OpenAI-compatible ``/v1/chat/completions``
    call with a single user turn carrying the prompt and exactly one page image, passed inline as a
    base64 data URL. OlmOCR is a vision-language model served (e.g.) with ``vllm serve``, so any
    server or provider that hosts the model answers this shape. The caller renders the page to PNG
    with its longest side at 1288px (what the model expects) and bills per page.

    The call is SSRF-guarded: the base is checked first and the POST goes through ``outbound`` so the
    address is re-checked at connect time. The operator's key reaches only the operator's own
    endpoint (see ``olmocr_target``).
    """
    base, key = olmocr_target()
    check_base(base)
    data_uri = f"data:{mime};base64,{base64.b64encode(image_png).decode()}"
    payload = {
        "model": model_name(),
        "messages": [
            {
                "role": "user",
                "content": [
                    {"type": "text", "text": OLMOCR_PROMPT},
                    {"type": "image_url", "image_url": {"url": data_uri}},
                ],
            }
        ],
        "temperature": OLMOCR_TEMPERATURE,
        "max_tokens": OLMOCR_MAX_TOKENS,
    }
    import requests

    from .outbound import RequestLimit

    try:
        resp = outbound.post(
            _chat_url(base),
            json=payload,
            headers={"Authorization": f"Bearer {key}"},
            timeout=OLMOCR_TIMEOUT,
        )
    except (requests.Timeout, requests.ConnectionError) as e:
        raise OlmOCRTransientError(f"OlmOCR endpoint unreachable: {type(e).__name__}") from e
    except RequestLimit as e:
        raise OlmOCRTransientError(f"OlmOCR response exceeded a limit: {e}") from e
    try:
        resp.raise_for_status()
    except requests.HTTPError as e:
        status = getattr(e.response, "status_code", None)
        if status in (401, 403, 404):
            raise OlmOCRAuthError(status) from e
        if status == 429 or (status is not None and 500 <= status < 600):
            raise OlmOCRTransientError(
                f"OlmOCR endpoint returned {status}", retry_after=_retry_after_seconds(e.response)
            ) from e
        raise  # other 4xx (e.g. 400/422): a per-page failure, not a whole-document stop
    body = resp.json()
    try:
        choice = body["choices"][0]
        content = choice["message"]["content"]
    except (KeyError, IndexError, TypeError) as e:
        raise ValueError("OlmOCR endpoint returned no chat completion content") from e
    # A "length" finish means max_tokens stopped the model mid-page: the text is cut off, so
    # signal it rather than return a half page that reads as complete.
    if isinstance(choice, dict) and choice.get("finish_reason") == "length":
        raise OlmOCRPageTruncated(
            "the model's answer was cut off by the token limit (finish_reason 'length')"
        )
    if isinstance(content, list):  # some servers return content as a list of parts
        content = "".join(
            part.get("text", "") for part in content if isinstance(part, dict)
        )
    return strip_front_matter(str(content))
