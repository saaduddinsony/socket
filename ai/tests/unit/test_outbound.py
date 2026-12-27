"""Requests to addresses that a person, an agent or a model named (services/outbound.py)."""

import asyncio
import json
import socket
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

import httpx
import pytest
import requests

from agentic_project_service.services import outbound

SEEN = "127.0.0.1"  # the test's own server, allowed in here as if it were a public address
CLOSED = "127.0.0.2"  # the same server at an address that stays refused


class Handler(BaseHTTPRequestHandler):
    def _answer(self):
        self.server.asked.append((self.command, self.headers.get("Host"), self.path))
        self.server.headers.append(dict(self.headers))
        size = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(size)
        if self.path.startswith("/to?"):
            self.send_response(307)
            self.send_header("Location", self.path[4:])
            self.end_headers()
            return
        if self.path == "/large":
            self.send_response(200)
            self.end_headers()
            for _ in range(64):
                self.wfile.write(b"x" * 65536)
            return
        if self.path == "/slow":
            self.wfile.write(b"HTTP/1.1 200 OK\r\n")
            for number in range(100):
                self.wfile.write(b"X-%d: 1\r\n" % number)
                time.sleep(0.1)
            return
        said = json.dumps({"path": self.path, "sent": body.decode()}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(said)))
        self.end_headers()
        self.wfile.write(said)

    do_GET = do_POST = do_PUT = do_DELETE = _answer

    def log_message(self, *_):
        pass


@pytest.fixture
def server(monkeypatch):
    here = ThreadingHTTPServer(("0.0.0.0", 0), Handler)
    here.asked = []
    here.headers = []
    here.handle_error = lambda *_: None
    here.names = {"open.test": [SEEN], "inner.test": [CLOSED]}
    threading.Thread(target=here.serve_forever, daemon=True).start()
    real = outbound.address_allowed

    def look_up(host, port, *args, **kwargs):
        host = host.decode() if isinstance(host, bytes) else host
        if host in here.names:
            addresses = here.names[host]
        else:
            addresses = [
                entry[4][0] for entry in socket_getaddrinfo(host, port, 0, socket.SOCK_STREAM, 0)
            ]
        return [
            (
                socket.AF_INET6 if ":" in address else socket.AF_INET,
                socket.SOCK_STREAM,
                6,
                "",
                (address, port),
            )
            for address in addresses
        ]

    socket_getaddrinfo = outbound._getaddrinfo
    monkeypatch.setattr(outbound, "_getaddrinfo", look_up)
    monkeypatch.setattr(outbound, "address_allowed", lambda raw: raw == SEEN or real(raw))
    here.at = lambda name: f"http://{name}:{here.server_port}"
    yield here
    here.shutdown()
    here.server_close()


@pytest.mark.parametrize(
    "address",
    [
        "127.0.0.1",
        "127.9.9.9",
        "0.0.0.0",
        "10.0.0.1",
        "172.16.0.1",
        "172.31.255.255",
        "192.168.1.1",
        "100.64.0.1",
        "100.100.100.200",
        "169.254.169.254",
        "168.63.129.16",
        "192.0.0.192",
        "192.0.2.1",
        "198.18.0.1",
        "224.0.0.1",
        "240.0.0.1",
        "255.255.255.255",
        "::",
        "::1",
        "::7f00:1",
        "::ffff:127.0.0.1",
        "::ffff:10.0.0.1",
        "::ffff:0:10.0.0.1",
        "64:ff9b::7f00:1",
        "64:ff9b::a9fe:a9fe",
        "64:ff9b:1::1",
        "2001::1",
        "2002:7f00:1::",
        "fc00::1",
        "fd00:ec2::254",
        "fe80::1",
        "fe80::1%eth0",
        "fec0::1",
        "ff02::1",
        "not an address",
    ],
)
def test_address_is_refused(address, monkeypatch):
    monkeypatch.delenv(outbound.SWITCH, raising=False)
    assert not outbound.address_allowed(address)


@pytest.mark.parametrize(
    "address", ["1.1.1.1", "8.8.8.8", "2606:4700:4700::1111", "64:ff9b::101:101", "::ffff:1.1.1.1"]
)
def test_public_address_is_allowed(address):
    assert outbound.address_allowed(address)


def test_the_switch_opens_private_networks_only(monkeypatch):
    monkeypatch.setenv(outbound.SWITCH, "on")
    own = outbound.ipaddress.ip_network("172.20.0.0/16")
    monkeypatch.setattr(outbound, "_own_networks", lambda: [own])
    for address in ("10.0.0.1", "192.168.1.1", "100.64.0.1", "172.21.0.1", "fd12::1"):
        assert outbound.address_allowed(address), address
    # Socket's own services, this machine, and addresses that hosting companies use themselves
    for address in ("172.20.0.5", "::ffff:172.20.0.5", "127.0.0.1", "169.254.169.254"):
        assert not outbound.address_allowed(address), address
    for address in ("100.100.100.200", "fd00:ec2::254", "fe80::1", "0.0.0.0"):
        assert not outbound.address_allowed(address), address
    # Without knowing the own networks, none of them is open
    monkeypatch.setattr(outbound, "_own_networks", lambda: None)
    assert not outbound.address_allowed("10.0.0.1")


def test_own_networks_are_found():
    networks = outbound._own_networks()
    assert networks is not None
    mine = {entry[4][0] for entry in outbound._getaddrinfo(socket.gethostname(), 1)}
    for address in mine:
        ip = outbound.ipaddress.ip_address(address)
        if not ip.is_loopback:
            assert any(ip in network for network in networks), address


@pytest.mark.parametrize("host", ["127.0.0.2", "2130706434", "0x7f000002", "127.2", "0177.0.0.2"])
def test_every_spelling_of_an_address_is_refused(server, host):
    with pytest.raises(outbound.AddressNotAllowed):
        outbound.get(f"http://{host}:{server.server_port}/")
    assert server.asked == []


@pytest.mark.parametrize("url", ["file:///etc/passwd", "ftp://open.test/", "gopher://x/", "", "x"])
def test_only_web_addresses(url):
    with pytest.raises((outbound.AddressNotAllowed, requests.RequestException)):
        outbound.get(url)
    with pytest.raises(outbound.AddressNotAllowed):
        outbound.check_url(url)


def test_a_request_goes_through(server):
    answer = outbound.post(f"{server.at('open.test')}/x", json={"a": 1})
    assert answer.json() == {"path": "/x", "sent": '{"a": 1}'}
    assert server.asked == [("POST", f"open.test:{server.server_port}", "/x")]


def test_a_refused_name_is_never_asked(server):
    with pytest.raises(outbound.AddressNotAllowed, match="inner.test is not allowed"):
        outbound.get(f"{server.at('inner.test')}/")
    assert server.asked == []


def test_a_redirect_is_checked_again(server):
    outbound.get(f"{server.at('open.test')}/to?{server.at('open.test')}/end")
    assert [path for _, _, path in server.asked][-1] == "/end"
    server.asked.clear()
    for target in (server.at("inner.test"), f"http://{CLOSED}:{server.server_port}"):
        with pytest.raises(outbound.AddressNotAllowed):
            outbound.get(f"{server.at('open.test')}/to?{target}/end")
    assert "/end" not in [path for _, _, path in server.asked]


def test_keys_stay_with_the_host_they_are_for(server):
    server.names["other.test"] = [SEEN]
    sent = {"Authorization": "Bearer k", "X-Api-Key": "k", "Cookie": "k", "Accept": "a/b"}
    outbound.get(f"{server.at('open.test')}/to?{server.at('open.test')}/end", headers=sent)
    assert server.headers[-1]["X-Api-Key"] == "k"
    outbound.get(f"{server.at('open.test')}/to?{server.at('other.test')}/end", headers=sent)
    assert server.headers[-2]["X-Api-Key"] == "k"
    assert server.headers[-1]["Accept"] == "a/b"
    assert not {"Authorization", "X-Api-Key", "Cookie"} & set(server.headers[-1])


def test_a_caller_cannot_change_how_a_request_is_sent(server):
    outbound.post(
        server.at("open.test"),
        json={},
        headers={"Host": "inner.test", "Transfer-Encoding": "chunked", "Content-Length": "99"},
    )
    assert server.asked[0][1] == f"open.test:{server.server_port}"
    assert server.headers[0]["Content-Length"] == "2"
    assert "Transfer-Encoding" not in server.headers[0]
    with pytest.raises(requests.exceptions.InvalidHeader):
        outbound.get(server.at("open.test"), headers={"X-A": "1\r\nX-B: 2"})


def test_a_name_is_looked_up_once_for_a_connection(server, monkeypatch):
    """Each connection goes to the address that was checked for it."""
    answers = [[SEEN], [CLOSED]]
    look_up = outbound._getaddrinfo

    def changing(host, *args, **kwargs):
        if host == "changing.test":
            server.names[host] = answers.pop(0)
        return look_up(host, *args, **kwargs)

    monkeypatch.setattr(outbound, "_getaddrinfo", changing)
    outbound.get(f"{server.at('changing.test')}/")
    with pytest.raises(outbound.AddressNotAllowed):
        outbound.get(f"{server.at('changing.test')}/")
    assert len(server.asked) == 1


def test_a_name_with_one_refused_address_is_refused(server):
    server.names["both.test"] = [SEEN, CLOSED]
    with pytest.raises(outbound.AddressNotAllowed):
        outbound.get(f"{server.at('both.test')}/")
    assert server.asked == []
    with pytest.raises(outbound.AddressNotAllowed):
        outbound.check_url(server.at("both.test"))


def test_a_proxy_of_the_container_is_not_used(server, monkeypatch):
    for name in ("http_proxy", "HTTP_PROXY", "ALL_PROXY"):
        monkeypatch.setenv(name, f"http://{CLOSED}:{server.server_port}")
    outbound.get(f"{server.at('open.test')}/")
    assert server.asked[0][2] == "/"
    with pytest.raises(outbound.AddressNotAllowed):
        outbound.get(server.at("open.test"), proxies={"http": server.at("open.test")})


def test_a_large_answer_ends(server):
    url = f"{server.at('open.test')}/large"
    with pytest.raises(outbound.RequestLimit):
        outbound.get(url, max_bytes=100_000)
    assert len(outbound.get(url, max_bytes=100_000, cut=True).content) == 100_000


def test_an_answer_that_never_ends_ends(server):
    started = time.monotonic()
    with pytest.raises(outbound.RequestLimit):
        outbound.get(f"{server.at('open.test')}/slow", timeout=5, max_seconds=0.5)
    assert time.monotonic() - started < 3


def test_guarded_holds_other_libraries_to_the_same(server):
    url = server.at("inner.test")
    for ask in (requests.get, httpx.get):
        with outbound.guarded(), pytest.raises(outbound.AddressNotAllowed):
            ask(url)
    with outbound.guarded():
        assert httpx.get(server.at("open.test")).status_code == 200
    server.names["inner.test"] = [SEEN]
    assert requests.get(url).status_code == 200


class TestEveryWayOut:
    """Each place that asks an address somebody named."""

    @pytest.fixture(autouse=True)
    def installed(self):
        outbound.install()

    def test_http_request(self, server):
        from agentic_project_service.tools.builtin import http_request_handler

        said = http_request_handler({"url": f"{server.at('open.test')}/a"}, None)
        assert json.loads(said)["path"] == "/a"
        said = http_request_handler({"url": f"{server.at('inner.test')}/a"}, None)
        assert "is not allowed" in json.loads(said)["error"]
        assert len(server.asked) == 1

    def test_mcp_servers(self, server):
        from agentic.mcp import McpError, discover_mcp_tools
        from agentic.mcp.client import call_mcp_tool

        with pytest.raises(McpError, match="is not allowed"):
            discover_mcp_tools(server.at("inner.test"))
        assert "is not allowed" in call_mcp_tool(server.at("inner.test"), {}, "x", {})
        assert server.asked == []

    def test_hooks(self, server):
        from agentic.agent.hooks import HookConfig, run_hooks

        for name, asked in (("inner.test", 0), ("open.test", 1)):
            hook = HookConfig(event="PreToolUse", type="http", config={"url": server.at(name)})
            run_hooks("PreToolUse", "x", {"a": 1}, None, [hook])
            assert len(server.asked) == asked

    def test_custom_tools(self, server):
        from agentic.agent.tools import CustomTool

        tool = CustomTool(name="x", description="x", input_schema={})
        tool.endpoint = server.at("inner.test")
        assert "is not allowed" in tool.execute({}, None)
        tool.endpoint = f"{server.at('open.test')}/tool"
        assert json.loads(tool.execute({}, None))["path"] == "/tool"
        assert len(server.asked) == 1

    def test_the_api_block_of_a_workflow(self, server):
        from agentic.workflow.block import BlockInput
        from agentic.workflow.blocks.api_call import APICallBlock

        def ask(url, **config):
            block = APICallBlock(config={"url": url, **config})
            return asyncio.run(block.execute(BlockInput(block_outputs={}, services={})))

        assert "is not allowed" in ask(server.at("inner.test")).error
        done = ask(f"{server.at('open.test')}/b", method="POST", body="plain", params={"q": "1"})
        assert done.data["output"] == {"path": "/b?q=1", "sent": "plain"}
        # It never followed a redirect
        moved = ask(f"{server.at('open.test')}/to?{server.at('open.test')}/end")
        assert moved.data["status_code"] == 307

    def test_a_picture_handed_to_a_model(self, server, monkeypatch):
        from agentic_project_service.tools import builtin

        monkeypatch.setattr(builtin.litellm, "completion", lambda **_: pytest.fail("asked"))
        said = builtin._analyze_single_image(f"{server.at('inner.test')}/a.png", "m", 5)
        assert said == "[Image could not be analyzed]"

    def test_the_address_of_a_reranker(self, server, monkeypatch):
        from agentic_project_service.services.knowledge_search import (
            RetrievedItem,
            _apply_reranking,
        )

        items = [
            RetrievedItem(
                item_id=str(n), text=str(n), score=n, source_id="s", knowledge_base_id="k"
            )
            for n in range(3)
        ]
        config = {"model": "cohere/x", "api_key": "k", "api_base": server.at("inner.test")}
        asked = []
        look_up = outbound._getaddrinfo
        monkeypatch.setattr(
            outbound, "_getaddrinfo", lambda h, *a, **k: asked.append(h) or look_up(h, *a, **k)
        )
        assert len(_apply_reranking("q", items, config, 2)) == 2
        assert "inner.test" in asked
        assert server.asked == []

    def test_import_of_web_pages(self, server):
        from agentic_project_service.routes import sources

        assert sources._validate_url(server.at("open.test"))
        assert not sources._validate_url(server.at("inner.test"))
        assert sources._discover_urls_sitemap(server.at("inner.test"), 5) == []
        assert server.asked == []
