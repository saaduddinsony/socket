"""OlmOCR over a real HTTP round trip to a local stand-in server.

No live OlmOCR model is available here or in the release environment, so this stands one up:
a tiny OpenAI-compatible ``/v1/chat/completions`` server on loopback. The call goes out through
``services/outbound`` over a real socket, which proves the wire shape (path, auth header, prompt,
inline image, token/temperature fields) and the client's handling of each answer end to end.

The outbound guard refuses loopback even with SOCKET_AGENT_PRIVATE_ADDRESSES on (127/8 is not in its
private list, and the container's own address is closed too), so the guard's allow-list is opened for
loopback here only — "private addresses allowed for the test". The guard itself is covered elsewhere.
"""

from __future__ import annotations

import base64
import json
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import pytest

from agentic_project_service.services import olmocr as olmocr_mod
from agentic_project_service.services import outbound

_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQDJ/pL"
    "vAAAAAElFTkSuQmCC"
)


class _Handler(BaseHTTPRequestHandler):
    def log_message(self, *a):  # quiet
        pass

    def do_POST(self):
        length = int(self.headers.get("Content-Length", "0"))
        raw = self.rfile.read(length)
        self.server.requests.append(
            {"path": self.path, "auth": self.headers.get("Authorization"), "body": json.loads(raw)}
        )
        status, payload = self.server.next_response
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(json.dumps(payload).encode())


@pytest.fixture
def olmocr_server(monkeypatch):
    srv = ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    srv.requests = []
    srv.next_response = (200, {})
    thread = threading.Thread(target=srv.serve_forever, daemon=True)
    thread.start()
    port = srv.server_address[1]

    monkeypatch.setattr(outbound, "address_allowed", lambda raw: True)  # allow loopback for the test
    monkeypatch.setattr(olmocr_mod, "get_setting", lambda *a, **k: None)  # env-only, no DB
    monkeypatch.setenv("OLMOCR_BASE_URL", f"http://127.0.0.1:{port}")
    monkeypatch.setenv("OLMOCR_API_KEY", "test-key-123")
    monkeypatch.delenv("OLMOCR_MODEL", raising=False)

    try:
        yield srv
    finally:
        srv.shutdown()
        srv.server_close()


def _ok_body(content: str, finish: str = "stop") -> dict:
    return {"choices": [{"finish_reason": finish, "message": {"content": content}}]}


def test_good_page_round_trip_and_wire_shape(olmocr_server):
    olmocr_server.next_response = (200, _ok_body("---\nprimary_language: en\n---\nHello, world."))

    text = olmocr_mod.extract_page(_PNG)

    assert text == "Hello, world."  # front matter stripped
    req = olmocr_server.requests[-1]
    assert req["path"] == "/v1/chat/completions"
    assert req["auth"] == "Bearer test-key-123"
    assert req["body"]["model"] == olmocr_mod.OLMOCR_DEFAULT_MODEL
    assert req["body"]["max_tokens"] == olmocr_mod.OLMOCR_MAX_TOKENS
    assert req["body"]["temperature"] == olmocr_mod.OLMOCR_TEMPERATURE
    content = req["body"]["messages"][0]["content"]
    assert content[0] == {"type": "text", "text": olmocr_mod.OLMOCR_PROMPT}
    assert content[1]["image_url"]["url"].startswith("data:image/png;base64,")


def test_cut_off_page_raises_truncated(olmocr_server):
    olmocr_server.next_response = (200, _ok_body("half a p", finish="length"))
    with pytest.raises(olmocr_mod.OlmOCRPageTruncated):
        olmocr_mod.extract_page(_PNG)


def test_endpoint_401_raises_auth_error(olmocr_server):
    olmocr_server.next_response = (401, {"error": "bad key"})
    with pytest.raises(olmocr_mod.OlmOCRAuthError) as exc:
        olmocr_mod.extract_page(_PNG)
    assert exc.value.status == 401


def test_server_gone_midway_raises_transient(olmocr_server):
    olmocr_server.next_response = (200, _ok_body("first page fine"))
    assert olmocr_mod.extract_page(_PNG) == "first page fine"  # one good round trip
    olmocr_server.shutdown()
    olmocr_server.server_close()  # server gone before the next page
    with pytest.raises(olmocr_mod.OlmOCRTransientError):
        olmocr_mod.extract_page(_PNG)
