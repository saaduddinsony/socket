"""Runs gateways/storage/socket-storage.php under PHP's built-in server and checks
that it verifies AWS Signature V4 instead of only comparing the access key."""
import datetime
import hashlib
import hmac
import os
import pathlib
import shutil
import socket
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

import pytest

OSS = pathlib.Path(__file__).resolve().parents[1]
GATEWAY = OSS / "gateways/storage/socket-storage.php"
ACCESS, SECRET = "test-access", "test-secret"

pytestmark = pytest.mark.skipif(shutil.which("php") is None, reason="php is not installed")


def _start(tmp_path, env):
    script = tmp_path / "index.php"
    shutil.copy(GATEWAY, script)
    # PHP's built-in server reports the requested path as SCRIPT_NAME when it looks
    # like a file. Apache and nginx always report the script itself.
    router = tmp_path / "router.php"
    router.write_text("<?php $_SERVER['SCRIPT_NAME'] = '/index.php'; require __DIR__ . '/index.php';")
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
    process = subprocess.Popen(
        ["php", "-S", f"127.0.0.1:{port}", str(router)],
        cwd=tmp_path, env={**os.environ, **env}, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
    )
    for _ in range(50):
        try:
            socket.create_connection(("127.0.0.1", port), 0.1).close()
            break
        except OSError:
            time.sleep(0.1)
    return process, f"127.0.0.1:{port}"


@pytest.fixture
def host(tmp_path):
    process, address = _start(tmp_path, {"STORAGE_ACCESS_KEY": ACCESS, "STORAGE_SECRET_KEY": SECRET})
    yield address
    process.kill()


def _presign(host, method, path, secret=SECRET, age=0, expires=60):
    now = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(seconds=age)
    amz_date, day = now.strftime("%Y%m%dT%H%M%SZ"), now.strftime("%Y%m%d")
    scope = f"{day}/us-east-1/s3/aws4_request"
    query = urllib.parse.urlencode(sorted({
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256", "X-Amz-Credential": f"{ACCESS}/{scope}",
        "X-Amz-Date": amz_date, "X-Amz-Expires": str(expires), "X-Amz-SignedHeaders": "host",
    }.items()), quote_via=urllib.parse.quote, safe="")
    request = "\n".join([method, path, query, f"host:{host}\n", "host", "UNSIGNED-PAYLOAD"])
    to_sign = "\n".join(["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(request.encode()).hexdigest()])
    key = f"AWS4{secret}".encode()
    for part in (day, "us-east-1", "s3", "aws4_request"):
        key = hmac.new(key, part.encode(), hashlib.sha256).digest()
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    return f"http://{host}{path}?{query}&X-Amz-Signature={signature}"


def _status(url, method="GET", headers=None, data=None):
    request = urllib.request.Request(url, method=method, headers=headers or {}, data=data)
    try:
        return urllib.request.urlopen(request).status
    except urllib.error.HTTPError as error:
        return error.code


def _put(host, path, **kwargs):
    return _status(_presign(host, "PUT", path, **kwargs), "PUT", data=b"x")


def test_accepts_valid_presigned_urls(host):
    assert _status(_presign(host, "PUT", "/files"), "PUT") == 200
    assert _put(host, "/files/a.txt") == 200
    assert _put(host, "/files/a%20b.txt") == 200
    assert _status(_presign(host, "GET", "/files/a.txt")) == 200


def test_rejects_forged_and_reused_signatures(host):
    assert _status(_presign(host, "PUT", "/files"), "PUT") == 200
    assert _put(host, "/files/a.txt", secret="wrong") == 403
    assert _put(host, "/files/a.txt", age=120) == 403
    # A link to read one file must not allow writing it, or touching another one
    read_url = _presign(host, "GET", "/files/a.txt")
    assert _status(read_url, "PUT", data=b"x") == 403
    assert _status(read_url, "DELETE") == 403
    write_url = _presign(host, "PUT", "/files/a.txt")
    assert _status(write_url.replace("a.txt", "b.txt"), "PUT", data=b"x") == 403
    # The access key alone, which every presigned URL reveals
    forged = (f"AWS4-HMAC-SHA256 Credential={ACCESS}/20260101/us-east-1/s3/aws4_request, "
              f"SignedHeaders=host, Signature={'0' * 64}")
    assert _status(f"http://{host}/files/a.txt", "PUT", {"Authorization": forged}, b"x") == 403


def test_dashboard_requires_login(host):
    assert _status(f"http://{host}/", headers={"Accept": "text/html"}) == 401


def test_default_secret_grants_nothing(tmp_path):
    process, address = _start(tmp_path, {"STORAGE_SECRET_KEY": "", "STORAGE_ACCESS_KEY": ""})
    try:
        bearer = {"Authorization": "Bearer socket_secret_key_change_me_in_prod"}
        assert _status(f"http://{address}/files", "PUT", bearer) == 503
        assert _status(f"http://{address}/", headers={"Accept": "text/html"}) == 503
    finally:
        process.kill()


def test_studio_download_is_the_same_file():
    copy = OSS / "frontend/apps/studio/public/download/socket-storage.php"
    assert copy.read_text() == GATEWAY.read_text()
