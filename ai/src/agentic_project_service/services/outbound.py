"""Socket: requests to addresses that a person, an agent or a model named.

Every such request goes through here. An address is looked up once, checked, and connected
to as it was checked. Each redirect is a new connection and is checked the same way. Only
http and https, with a limit on size and on time.

``SOCKET_AGENT_PRIVATE_ADDRESSES=on`` lets requests into a private network that the
operator runs. Loopback, link-local addresses and the networks this container itself is
on, where Socket's own services are, stay closed.

Requests to Socket's own services (storage, the database's API, this service itself) and
to providers whose address is fixed in the code don't belong here.
"""

from __future__ import annotations

import asyncio
import contextlib
import contextvars
import ipaddress
import os
import socket
import threading
import time
from typing import Any

import httpx
import requests
from requests.adapters import HTTPAdapter
from urllib3.connection import HTTPConnection, HTTPSConnection
from urllib3.connectionpool import HTTPConnectionPool, HTTPSConnectionPool
from urllib3.util import parse_url

SWITCH = "SOCKET_AGENT_PRIVATE_ADDRESSES"

MAX_BYTES = 10 * 1024 * 1024
MAX_SECONDS = 300
MAX_REDIRECTS = 10

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address

_PRIVATE = [
    ipaddress.ip_network(network)
    for network in ("10.0.0.0/8", "100.64.0.0/10", "172.16.0.0/12", "192.168.0.0/16", "fc00::/7")
]
# Closed even with the switch, and not all of them count as private: addresses that hosting
# companies use themselves, and IPv6 ranges that only wrap another address
_NEVER = [
    ipaddress.ip_network(network)
    for network in (
        "100.100.100.200/32",
        "168.63.129.16/32",
        "192.88.99.0/24",
        "fd00:ec2::/32",
        "fd20:ce::/32",
        "::/96",
        "::ffff:0:0:0/96",
        "64:ff9b:1::/48",
        "2001::/32",
        "2002::/16",
        "5f00::/16",
        "fec0::/10",
    )
]
# A network that has only IPv6 reaches the IPv4 internet through this prefix
_NAT64 = ipaddress.ip_network("64:ff9b::/96")


class AddressNotAllowed(ValueError):
    """The address leads to a place that a request from here may not reach."""


class RequestLimit(ValueError):
    """The answer was too large or took too long."""


def private_addresses_allowed() -> bool:
    return os.getenv(SWITCH, "").strip().lower() in ("on", "true", "1")


def _own_networks() -> list | None:
    """The networks this container is on, or None when they can't be read."""
    networks: list = []
    try:
        with open("/proc/net/route") as routes:
            for line in routes.readlines()[1:]:
                fields = line.split()
                destination, mask = (
                    ipaddress.IPv4Address(int(fields[column], 16).to_bytes(4, "little"))
                    for column in (1, 7)
                )
                if int(mask):  # not the way out of the network
                    networks.append(ipaddress.ip_network(f"{destination}/{mask}", strict=False))
    except (OSError, ValueError, IndexError):
        return None
    try:
        with open("/proc/net/if_inet6") as addresses:
            for line in addresses:
                fields = line.split()
                networks.append(
                    ipaddress.ip_network((int(fields[0], 16), int(fields[2], 16)), strict=False)
                )
    except FileNotFoundError:
        pass  # no IPv6 here
    except (OSError, ValueError, IndexError):
        return None
    return networks


def _plain(ip: IPAddress) -> IPAddress:
    """An IPv4 address written as IPv6 is still that IPv4 address."""
    if isinstance(ip, ipaddress.IPv6Address):
        if ip.ipv4_mapped:
            return ip.ipv4_mapped
        if ip in _NAT64:
            return ipaddress.IPv4Address(int(ip) & 0xFFFFFFFF)
    return ip


def address_allowed(raw: str) -> bool:
    try:
        ip = _plain(ipaddress.ip_address(raw))
    except ValueError:
        return False
    if ip.is_multicast or any(ip in network for network in _NEVER):
        return False
    if ip.is_global:
        return True
    if not private_addresses_allowed() or not any(ip in network for network in _PRIVATE):
        return False
    own = _own_networks()
    return own is not None and not any(ip in network for network in own)


def _look_up(host: str, port: int) -> list[tuple]:
    try:
        return _getaddrinfo(host, port, 0, socket.SOCK_STREAM)
    except (socket.gaierror, UnicodeError) as e:
        raise AddressNotAllowed(f"The address {host} could not be found") from e


def _refusal(host: str) -> AddressNotAllowed:
    return AddressNotAllowed(
        f"The address {host} is not allowed: it leads into a private network or to the server itself"
    )


def _allowed(host: str, port: int) -> list[tuple]:
    """Where a name leads. One place that is closed is enough to refuse all of it."""
    found = _look_up(host, port)
    if not found or not all(address_allowed(entry[4][0]) for entry in found):
        raise _refusal(host)
    return found


def check_url(url: str) -> None:
    """Refuse an address that is handed on to somebody else, who looks it up again."""
    try:
        parts = parse_url(url)
    except Exception as e:
        raise AddressNotAllowed("This is not a web address") from e
    if parts.scheme not in ("http", "https") or not parts.host:
        raise AddressNotAllowed("Only addresses with http:// or https:// can be used")
    host = parts.host.strip("[]")
    _allowed(host, parts.port or (443 if parts.scheme == "https" else 80))


# ---------------------------------------------------------------------------
# requests
# ---------------------------------------------------------------------------


class _Call:
    """The connections of one request, so that all of them can be ended when time is up."""

    def __init__(self, seconds: float):
        self.ends = time.monotonic() + seconds
        self.late = False
        self._lock = threading.Lock()
        self._sockets: list[socket.socket] = []
        self._timer = threading.Timer(seconds, self._end)
        self._timer.daemon = True
        self._timer.start()

    def _end(self) -> None:
        with self._lock:
            self.late = True
            for sock in self._sockets:
                with contextlib.suppress(OSError):
                    sock.shutdown(socket.SHUT_RDWR)

    def add(self, sock: socket.socket) -> None:
        # TLS takes the socket over, so the call holds a second handle on the connection
        with self._lock:
            self._sockets.append(sock.dup())
            late = self.late
        if late:
            self._end()

    def close(self) -> None:
        self._timer.cancel()
        with self._lock:
            for sock in self._sockets:
                sock.close()
            self._sockets.clear()


_call: contextvars.ContextVar[_Call | None] = contextvars.ContextVar("outbound_call", default=None)


def _connect(connection: HTTPConnection) -> socket.socket:
    host = connection.host.strip("[]")
    call = _call.get()
    found = _allowed(host, connection.port)
    problem: OSError | None = None
    for family, kind, protocol, _, address in found[:4]:
        sock = socket.socket(family, kind, protocol)
        try:
            timeout = connection.timeout
            left = call.ends - time.monotonic() if call else MAX_SECONDS
            if left <= 0:
                raise TimeoutError("The request took too long")
            sock.settimeout(min(timeout, left) if isinstance(timeout, (int, float)) else left)
            sock.connect(address)
            if _plain(ipaddress.ip_address(sock.getpeername()[0])) != _plain(
                ipaddress.ip_address(address[0])
            ):
                raise _refusal(host)
            sock.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            if call:
                call.add(sock)
            return sock
        except OSError as e:
            problem = e
            sock.close()
        except AddressNotAllowed:
            sock.close()
            raise
    raise problem or OSError(f"No connection to {host}")


class _Connection(HTTPConnection):
    def _new_conn(self) -> socket.socket:
        return _connect(self)


class _TlsConnection(HTTPSConnection):
    def _new_conn(self) -> socket.socket:
        return _connect(self)


class _Pool(HTTPConnectionPool):
    ConnectionCls = _Connection


class _TlsPool(HTTPSConnectionPool):
    ConnectionCls = _TlsConnection


class _Adapter(HTTPAdapter):
    def init_poolmanager(self, *args, **kwargs):
        super().init_poolmanager(*args, **kwargs)
        self.poolmanager.pool_classes_by_scheme = {"http": _Pool, "https": _TlsPool}

    def proxy_manager_for(self, *args, **kwargs):
        # A proxy would look the address up by itself
        raise AddressNotAllowed("A proxy can't be used here")


def _drop_body_of_redirect(response: requests.Response, *args, **kwargs) -> None:
    """requests reads what a redirect carries, however much it is, only to forget it."""
    if response.is_redirect:
        response._content = b""
        response._content_consumed = True
        response.close()


class _Session(requests.Session):
    def rebuild_auth(self, prepared_request, response):
        """Another host gets none of the headers meant for the first one: a key can be in any."""
        super().rebuild_auth(prepared_request, response)
        if self.should_strip_auth(response.request.url, prepared_request.url):
            for name in list(prepared_request.headers):
                if name.lower() not in _FOR_ANY_HOST:
                    del prepared_request.headers[name]


_FOR_ANY_HOST = ("accept", "accept-encoding", "content-length", "content-type", "user-agent")
# These say how the request itself is sent
_NOT_THEIRS = ("connection", "content-length", "host", "transfer-encoding")


def _headers(given: Any) -> dict | None:
    if not given:
        return None
    return {name: value for name, value in dict(given).items() if name.lower() not in _NOT_THEIRS}


def _session() -> requests.Session:
    session = _Session()
    # No proxy and no .netrc of the container
    session.trust_env = False
    session.verify = os.getenv("REQUESTS_CA_BUNDLE") or os.getenv("CURL_CA_BUNDLE") or True
    session.max_redirects = MAX_REDIRECTS
    session.adapters.clear()
    session.mount("https://", _Adapter())
    session.mount("http://", _Adapter())
    session.hooks["response"].append(_drop_body_of_redirect)
    return session


def request(
    method: str,
    url: str,
    *,
    timeout: float = 30,
    max_bytes: int = MAX_BYTES,
    max_seconds: float = MAX_SECONDS,
    cut: bool = False,
    **kwargs: Any,
) -> requests.Response:
    """``requests.request``, held to the rules above. The answer is read completely.

    A larger answer than ``max_bytes`` is an error, or ends there with ``cut``.
    """
    kwargs.pop("stream", None)
    kwargs["headers"] = _headers(kwargs.get("headers"))
    if kwargs.pop("proxies", None):
        raise AddressNotAllowed("A proxy can't be used here")
    call = _Call(max_seconds)
    token = _call.set(call)
    try:
        with _session() as session:
            response = session.request(method, url, timeout=timeout, stream=True, **kwargs)
            try:
                body = bytearray()
                for chunk in response.iter_content(65536):
                    body += chunk
                    if len(body) > max_bytes:
                        if not cut:
                            raise RequestLimit(
                                f"The answer is larger than {max_bytes // (1024 * 1024)} MB"
                            )
                        del body[max_bytes:]
                        break
                if call.late:
                    raise RequestLimit("The request took too long")
                response._content = bytes(body)
                response._content_consumed = True
            finally:
                response.close()
            return response
    except (requests.RequestException, OSError) as e:
        if call.late:
            raise RequestLimit("The request took too long") from e
        raise
    finally:
        _call.reset(token)
        call.close()


def get(url: str, **kwargs: Any) -> requests.Response:
    return request("GET", url, **kwargs)


def post(url: str, data: Any = None, json: Any = None, **kwargs: Any) -> requests.Response:
    return request("POST", url, data=data, json=json, **kwargs)


class _Requests:
    """What the agent library uses of ``requests``."""

    exceptions = requests.exceptions
    RequestException = requests.RequestException
    request = staticmethod(request)
    get = staticmethod(get)
    post = staticmethod(post)


class _AsyncClient:
    """What the API block of a workflow uses of ``httpx.AsyncClient``."""

    def __init__(self, timeout: float = 30):
        self.timeout = timeout

    async def __aenter__(self):
        return self

    async def __aexit__(self, *_):
        return None

    async def request(
        self, method, url, headers=None, params=None, json=None, content=None
    ) -> httpx.Response:
        answer = await asyncio.to_thread(
            request,
            method,
            url,
            headers=headers,
            params=params,
            json=json,
            data=content.encode() if isinstance(content, str) else content,
            timeout=self.timeout,
            max_seconds=max(MAX_SECONDS, self.timeout or 0),
            allow_redirects=False,
        )
        # The body is unpacked already
        kept = [
            (name, value)
            for name, value in answer.headers.items()
            if name.lower() not in ("content-encoding", "content-length", "transfer-encoding")
        ]
        return httpx.Response(answer.status_code, headers=kept, content=answer.content)


class _Httpx:
    AsyncClient = _AsyncClient


# ---------------------------------------------------------------------------
# Libraries that open their own connections
# ---------------------------------------------------------------------------

_getaddrinfo = socket.getaddrinfo
_guarded: contextvars.ContextVar[bool] = contextvars.ContextVar("outbound_guarded", default=False)


def _checked_getaddrinfo(host, port, *args, **kwargs):
    found = _getaddrinfo(host, port, *args, **kwargs)
    if not _guarded.get():
        return found
    if not found or not all(address_allowed(entry[4][0]) for entry in found):
        # Not an OSError: a library would try again
        raise _refusal(str(host))
    return found


socket.getaddrinfo = _checked_getaddrinfo


@contextlib.contextmanager
def guarded():
    """Every address looked up in here, by this thread, has to be allowed."""
    token = _guarded.set(True)
    try:
        yield
    finally:
        _guarded.reset(token)


def post_to_setting(url: str, **kwargs: Any) -> requests.Response:
    """A POST to a service whose address a person can change in the project's settings."""
    with guarded():
        return requests.post(url, **kwargs)


def install() -> None:
    """Send the requests of the agent library through here."""
    import agentic.agent.hooks
    import agentic.agent.tools
    import agentic.agent.url_validation
    import agentic.mcp.client
    import agentic.workflow.blocks.api_call

    def validate_url(url: str) -> None:
        try:
            check_url(url)
        except AddressNotAllowed as e:
            raise agentic.agent.url_validation.SSRFError(str(e)) from e

    agentic.agent.url_validation.validate_url = validate_url
    for module in (agentic.agent.hooks, agentic.agent.tools, agentic.mcp.client):
        if not hasattr(module, "requests"):
            raise RuntimeError(f"{module.__name__} no longer uses requests: check outbound.py")
        module.requests = _Requests
    if not hasattr(agentic.workflow.blocks.api_call, "httpx"):
        raise RuntimeError("The API block no longer uses httpx: check outbound.py")
    agentic.workflow.blocks.api_call.httpx = _Httpx
