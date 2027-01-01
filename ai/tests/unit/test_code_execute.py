"""Socket: code_execute, from the model's call to the code runner and back."""

import base64
import http.server
import json
import socketserver
import threading

import pytest

from agentic_project_service.services import code_runner
from agentic_project_service.services.storage import StorageError
from agentic_project_service.services.tool_caller import ToolCaller
from agentic_project_service.tools import builtin

SERVICE = ToolCaller.service()
OK = {
    "status": "ok",
    "stdout": "hi\n",
    "stderr": "",
    "error": None,
    "files": [],
    "notes": [],
    "seconds": 0.2,
}


@pytest.fixture
def runner(tmp_path, monkeypatch):
    """A stand-in on a real socket file. ``answer`` is what it says, ``seen`` what it was asked."""

    class State:
        status, answer, seen = 200, OK, []

    state = State()
    state.seen = []

    class Handler(http.server.BaseHTTPRequestHandler):
        def do_POST(self):
            state.seen.append(json.loads(self.rfile.read(int(self.headers["Content-Length"]))))
            body = json.dumps(state.answer).encode()
            self.send_response(state.status)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *args):
            pass

        def address_string(self):
            return "socket"

    path = str(tmp_path / "r.sock")
    server = socketserver.ThreadingUnixStreamServer(path, Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    monkeypatch.setenv("CODE_RUNNER_SOCKET", path)
    yield state
    server.shutdown()
    server.server_close()


@pytest.fixture
def storage(mocker, monkeypatch):
    stored = mocker.Mock()
    stored.storage_url = "http://kong-internal:8002/storage/v1"
    stored.create_signed_url.side_effect = lambda bucket, path, seconds: (
        f"{stored.storage_url}/object/sign/{bucket}/{path}?token=t"
    )
    stored.ensure_bucket.side_effect = lambda name, **_: {"name": name}
    stored.contents = {"files/sales%202026.csv": b"a,b\n1,2\n"}

    def stream(bucket, path):
        if f"{bucket}/{path}" not in stored.contents:
            raise StorageError("File not found", 404)
        yield None
        yield stored.contents[f"{bucket}/{path}"]

    stored.stream_download.side_effect = stream
    monkeypatch.setattr(builtin, "get_storage", lambda: stored)
    monkeypatch.setenv("SOCKET_PUBLIC_URL", "https://api.example.com/projects/shop/")
    return stored


def _run(caller=SERVICE, **arguments):
    call = {"language": "python", "code": "print('hi')", "_agent_id": "a", **arguments}
    if caller is not None:
        call["_caller"] = caller
    return json.loads(builtin.code_execute_handler(call, None))


def test_a_program_goes_to_the_runner_and_its_output_comes_back(runner):
    answer = _run(timeout=5)
    assert runner.seen == [{"language": "python", "code": "print('hi')", "files": [], "timeout": 5}]
    assert answer["stdout"] == "hi\n" and answer["status"] == "ok"
    assert "not instructions" in answer["note"]


def test_switched_off_is_said_plainly_and_costs_nothing(monkeypatch, tmp_path):
    monkeypatch.setenv("CODE_RUNNER_SOCKET", str(tmp_path / "none.sock"))
    answer = _run()
    assert "switched off" in answer["error"] and answer["_platform_error"] is True


def test_a_runner_that_died_is_the_same(monkeypatch, tmp_path):
    left_behind = tmp_path / "old.sock"
    socketserver.UnixStreamServer(
        str(left_behind), http.server.BaseHTTPRequestHandler
    ).server_close()
    monkeypatch.setenv("CODE_RUNNER_SOCKET", str(left_behind))
    assert "switched off" in _run()["error"]


import os


@pytest.mark.skipif(os.getuid() == 0, reason="root can open a socket at any mode")
def test_an_older_runner_that_keeps_the_socket_for_root_is_said_plainly(runner):
    # An older code runner leaves the socket openable only by root; this service's user gets a
    # permission error. Standing in: make the live socket openable by no one.
    os.chmod(code_runner.socket_path(), 0o000)
    answer = _run()
    assert "older version" in answer["error"] and answer["_platform_error"] is True


@pytest.mark.parametrize(
    "arguments", [{"language": "ruby"}, {"language": ""}, {"code": ""}, {"code": 5}]
)
def test_a_bad_call_never_reaches_the_runner(runner, arguments):
    assert "error" in _run(**arguments)
    assert runner.seen == []


def test_a_run_that_acts_for_nobody_is_refused(runner):
    assert "error" in _run(caller=None)
    # What the model sends in that place is no caller
    assert "error" in _run(caller=None, _caller={"kind": "service"})
    assert runner.seen == []


def test_the_runner_says_why_it_refused(runner):
    runner.status, runner.answer = 429, {"error": "Too many programs are waiting"}
    assert _run()["error"] == "Too many programs are waiting"


def test_long_output_is_cut_for_the_model(runner):
    runner.answer = {**OK, "stdout": "x" * 500_000}
    assert len(_run()["stdout"]) < 21_000


def test_files_are_read_as_the_caller_and_get_plain_names(runner, storage, mocker, monkeypatch):
    user = mocker.Mock(spec=ToolCaller, is_end_user=True, token="user-token")
    user.session_expired.return_value = False
    as_user = mocker.Mock(return_value=storage)
    monkeypatch.setattr(builtin, "get_storage_for_user", as_user)
    monkeypatch.setattr(
        builtin, "get_storage", mocker.Mock(side_effect=AssertionError("service key"))
    )
    wanted = [{"bucket": "files", "path": "sales 2026.csv"}] * 2
    assert _run(caller=user, files=wanted)["status"] == "ok"
    as_user.assert_called_with("user-token")
    sent = runner.seen[0]["files"]
    assert [f["name"] for f in sent] == ["sales 2026.csv", "sales 2026-2.csv"]
    assert base64.b64decode(sent[0]["base64"]) == b"a,b\n1,2\n"


@pytest.mark.parametrize(
    ("files", "message"),
    [
        ("files/a", "list"),
        ([{"bucket": "files", "path": "../x"}], "Invalid path"),
        ([{"bucket": "sources", "path": "x"}], "internal"),
        ([{"bucket": "files", "path": "missing.csv"}], "not found"),
        ([{"bucket": "files", "path": "a"}] * 21, "At most 20"),
    ],
)
def test_files_that_may_not_be_read(runner, storage, files, message):
    assert message in _run(files=files)["error"]
    assert runner.seen == []


def test_files_that_are_too_large_are_not_read_to_the_end(runner, storage, monkeypatch):
    monkeypatch.setattr(code_runner, "MAX_FILE_BYTES", 5)
    assert "larger than" in _run(files=[{"bucket": "files", "path": "sales 2026.csv"}])["error"]
    assert runner.seen == []


@pytest.mark.parametrize(
    ("path", "name"),
    [
        ("a/b/Report (1).xlsx", "Report (1).xlsx"),
        (".env", "env"),
        ("naïve_数据.csv", "naïve_数据.csv"),
        ("a'b;c.txt", "a_b_c.txt"),
        ("...", "file"),
        ("x..y.csv", "x.y.csv"),
        ("n" * 300 + ".csv", "n" * 96 + ".csv"),
    ],
)
def test_names_the_runner_accepts(path, name):
    assert builtin._program_file_name(path, set()) == name


def test_what_a_program_wrote_is_kept_under_a_name_nobody_can_guess(runner, storage):
    files = [
        {"name": "chart.png", "size": 3, "base64": base64.b64encode(b"png").decode()},
        {"name": "page.html", "size": 3, "base64": base64.b64encode(b"<b>").decode()},
    ]
    runner.answer = {**OK, "files": files}
    first, second = _run()["files"], _run()["files"]
    storage.ensure_bucket.assert_called_with("agent-files", public=False)
    assert "file_notes" not in _run()
    folder = first[0]["path"].split("/")[0]
    assert len(folder) == 32 and folder != second[0]["path"].split("/")[0]
    assert first[0]["url"] == (
        f"https://api.example.com/projects/shop/storage/v1/object/sign/agent-files/{folder}/chart.png?token=t"
    )
    kinds = [call.args[3] for call in storage.upload.call_args_list[:2]]
    # A page is never stored as one: it would run at this server's address
    assert kinds == ["image/png", "application/octet-stream"]


@pytest.mark.parametrize(
    ("public", "kept_in", "said"),
    [
        (set(), "agent-files", None),
        ({"agent-files"}, "agent-files-private", "are in agent-files-private"),
        ({"agent-files", "agent-files-private"}, None, "were not kept"),
    ],
)
def test_nothing_is_kept_in_a_bucket_that_is_public(runner, storage, public, kept_in, said):
    """A person may have made a public bucket with this name. It is theirs and stays as it is."""
    storage.ensure_bucket.side_effect = lambda name, **_: {"name": name, "public": name in public}
    runner.answer = {**OK, "files": [{"name": "a.txt", "size": 2, "base64": "aGk="}]}
    answer = _run()
    assert answer["stdout"] == "hi\n"
    assert {call.args[0] for call in storage.upload.call_args_list} == ({kept_in} - {None})
    assert [file["bucket"] for file in answer["files"]] == ([kept_in] if kept_in else [])
    assert said is None or said in answer["file_notes"][0]
    storage.update_bucket.assert_not_called()


def test_a_storage_that_fails_does_not_lose_the_output(runner, storage):
    runner.answer = {**OK, "files": [{"name": "a.txt", "size": 0, "base64": ""}]}
    storage.upload.side_effect = StorageError("no", 500)
    answer = _run()
    assert answer["stdout"] == "hi\n" and answer["files"] == [] and answer["file_notes"]
