"""A workflow's code block runs in the code runner, not next to the AI service."""

import base64

import pytest
from agentic.workflow.block import BlockInput, BlockRegistry

from agentic_project_service.services import code_runner, workflow_code
from agentic_project_service.services.workflow_code import (
    CodeBlockRefused,
    SocketCodeBlock,
    check_on_save,
    install,
    missing_packages,
    uses_network,
)


def run(block, outputs=None):
    import asyncio

    return asyncio.run(block.execute(BlockInput(block_outputs=outputs or {})))


@pytest.fixture
def runner(monkeypatch):
    """Stand in for the code runner. Its ANSWER SHAPE is taken from the runner's own code
    (code-runner/src/supervisor.js): status ``"ok"`` on success, with stdout/stderr/error/files/
    seconds/start_seconds, each file ``{name, size, base64}``. It runs the program with plain Python
    to exercise Socket's glue (inputs file in, socket_output.json out). It is NOT the real Pyodide
    runner — there is no Deno/Pyodide here — so a real-runner check is still owed before release."""
    import subprocess
    import sys
    import tempfile
    from pathlib import Path

    monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
    seen = {}

    def fake(language, code, files, timeout):
        seen["language"] = language
        seen["program"] = code
        with tempfile.TemporaryDirectory() as d:
            inp = Path(d, "input")
            out = Path(d, "output")
            inp.mkdir()
            out.mkdir()
            for f in files:
                (inp / f["name"]).write_bytes(base64.b64decode(f["base64"]))
            prog = code.replace("/input/", f"{inp}/").replace("/output/", f"{out}/")
            r = subprocess.run(
                [sys.executable, "-I", "-c", prog], capture_output=True, text=True, timeout=timeout, check=False
            )
            answer = {
                "status": "ok" if r.returncode == 0 else "error",  # the runner's own success status
                "stdout": r.stdout,
                "stderr": r.stderr,
                "error": None if r.returncode == 0 else r.stderr,
                "notes": [],
                "seconds": 0,
                "start_seconds": 0,
                "files": [],
            }
            for path in out.iterdir():
                answer["files"].append(
                    {
                        "name": path.name,
                        "size": path.stat().st_size,
                        "base64": base64.b64encode(path.read_bytes()).decode(),
                    }
                )
        return answer

    monkeypatch.setattr(code_runner, "run_program", fake)
    return seen


def test_a_compute_block_runs_in_the_runner_with_its_inputs(runner):
    block = SocketCodeBlock(config={"code": "output = first_block['n'] * 2 + len(input_data)"})
    result = run(block, {"first-block": {"n": 21}})
    assert result.data == {"output": 43}
    assert runner["language"] == "python"


def test_result_variable_and_no_output(runner):
    assert run(SocketCodeBlock(config={"code": "result = 7"})).data == {"output": 7}
    assert run(SocketCodeBlock(config={"code": "x = 1"})).data == {"output": None}
    assert run(SocketCodeBlock(config={"code": "   "})).data == {"output": None}


def test_the_runner_answer_status_is_ok_not_success(runner, monkeypatch):
    """A regression guard for the real contract: the runner says "ok", not "success"."""
    monkeypatch.setattr(
        code_runner,
        "run_program",
        lambda *a, **k: {"status": "ok", "stdout": "", "stderr": "", "error": None, "files": [
            {"name": "socket_output.json", "base64": base64.b64encode(b'{"output": 5}').decode()}
        ]},
    )
    assert run(SocketCodeBlock(config={"code": "output = 5"})).data == {"output": 5}


def test_a_failing_program_is_an_error_not_a_crash(runner):
    out = run(SocketCodeBlock(config={"code": "raise ValueError('boom')"}))
    assert out.status == "error"
    assert "boom" in out.error


def test_the_runner_being_off_is_a_clear_error(monkeypatch):
    monkeypatch.setattr(workflow_code, "runner_on", lambda: False)
    out = run(SocketCodeBlock(config={"code": "output = 1"}))
    assert out.status == "error"
    assert "switched off" in out.error


def test_a_block_preloads_its_configured_imports(runner):
    """A block written in the old style (config `imports`, using `np` with no import) gets the names
    preloaded, so it does not NameError in the runner."""
    block = SocketCodeBlock(config={"code": "output = 1", "imports": ["numpy", "pandas", "json"]})
    run(block)
    program = runner["program"]
    assert "import numpy as np" in program
    assert "import pandas as pd" in program
    assert "import json" in program


def test_preload_skips_packages_the_runner_lacks():
    # scipy/sklearn are not in the runner; they are never preloaded (and are refused at save).
    lines = workflow_code._preload_lines({"imports": ["numpy", "scipy", "sklearn"]})
    assert "import numpy as np" in lines
    assert "scipy" not in lines and "sklearn" not in lines


def test_a_legacy_block_runs_the_old_way_only_while_the_old_way_is_on(monkeypatch):
    calls = []

    class FakeFunction:
        def __init__(self, config):
            calls.append(config)

        async def execute(self, block_input):
            from agentic.workflow.block import BlockOutput

            return BlockOutput(data={"output": "from the old way"})

    import agentic.workflow.blocks.function as fn

    monkeypatch.setattr(fn, "FunctionBlock", FakeFunction)
    monkeypatch.setattr(workflow_code, "runner_on", lambda: True)

    block = SocketCodeBlock(config={"code": "import requests", "socket_legacy": True})
    monkeypatch.setenv("SOCKET_WORKFLOW_CODE_LEGACY", "on")
    assert run(block).data == {"output": "from the old way"}
    assert calls  # the old block was used

    # With the old way off, even a legacy block goes to the runner (its network import fails there).
    monkeypatch.setenv("SOCKET_WORKFLOW_CODE_LEGACY", "off")
    calls.clear()
    monkeypatch.setattr(
        code_runner,
        "run_program",
        lambda *a, **k: {"status": "error", "error": "no requests", "stderr": "", "files": []},
    )
    out = run(block)
    assert calls == []
    assert out.status == "error"


def test_install_registers_the_block():
    install()
    assert BlockRegistry.get("code") is SocketCodeBlock


class TestNetworkDetection:
    def test_the_networking_modules_are_caught(self):
        for code in ("import requests", "from httpx import get", "import socket", "import urllib.request",
                     "from urllib import request", "import http.client", "from http.client import x"):
            assert uses_network(code) is True, code

    def test_string_and_enum_helpers_are_allowed(self):
        for code in ("from urllib.parse import quote", "import urllib.parse",
                     "from http import HTTPStatus", "import http"):
            assert uses_network(code) is False, code


class TestMissingPackages:
    def test_a_package_the_runner_lacks_is_named(self):
        assert "scipy" in missing_packages({"code": "import scipy.stats as s\nx=1"})
        assert set(missing_packages({"code": "import sklearn\nimport seaborn"})) == {"sklearn", "seaborn"}

    def test_the_runners_own_packages_and_stdlib_are_fine(self):
        assert missing_packages({"code": "import numpy\nimport pandas\nimport json\nimport datetime"}) == []

    def test_imports_config_and_custom_packages_are_checked(self):
        assert "tiktoken" in missing_packages({"code": "x=1", "imports": ["tiktoken"]})
        assert "cv2" in missing_packages({"code": "x=1", "custom_packages": "opencv-python"})


class TestSave:
    def test_a_new_network_block_is_refused_toward_the_api_block(self):
        with pytest.raises(CodeBlockRefused, match="API block"):
            check_on_save("code", {"code": "import httpx\nx=1"}, None)

    def test_a_new_block_with_a_missing_package_is_refused_by_name(self):
        with pytest.raises(CodeBlockRefused, match="scipy"):
            check_on_save("code", {"code": "import scipy\nx=1"}, None)

    def test_urllib_parse_and_http_status_are_allowed_in_a_new_block(self, monkeypatch):
        monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
        assert check_on_save("code", {"code": "from urllib.parse import quote\noutput=quote('a b')"}, None) == {
            "code": "from urllib.parse import quote\noutput=quote('a b')"
        }
        assert check_on_save("code", {"code": "from http import HTTPStatus\noutput=int(HTTPStatus.OK)"}, None) == {
            "code": "from http import HTTPStatus\noutput=int(HTTPStatus.OK)"
        }

    def test_a_premove_block_saved_untouched_keeps_the_old_way(self):
        # A stored block already marked legacy (migration 0035), saved untouched, keeps the mark —
        # both a network block and a plain compute one.
        net = {"code": "import requests\nx=1", "socket_legacy": True}
        assert check_on_save("code", {"code": "import requests\nx=1"}, net) == {
            "code": "import requests\nx=1",
            "socket_legacy": True,
        }
        plain = {"code": "x=1", "socket_legacy": True}
        assert check_on_save("code", {"code": "x=1"}, plain) == {"code": "x=1", "socket_legacy": True}

    def test_a_new_block_saved_twice_stays_in_the_runner(self, monkeypatch):
        # The second-save bug: a block made AFTER the move (no stored mark), saved again untouched,
        # must NOT pick up socket_legacy — it stays a runner block.
        monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
        stored = {"code": "output = 1"}  # a runner block already stored, no mark
        assert check_on_save("code", {"code": "output = 1"}, stored) == {"code": "output = 1"}

    def test_a_client_sent_mark_never_counts(self, monkeypatch):
        # socket_legacy in the request is dropped: a stored runner block re-saved with the mark
        # injected stays a runner block, and a brand-new block with the mark injected does too.
        monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
        stored = {"code": "output = 1"}
        assert check_on_save("code", {"code": "output = 1", "socket_legacy": True}, stored) == {
            "code": "output = 1"
        }
        assert check_on_save("code", {"code": "output = 2", "socket_legacy": True}, None) == {
            "code": "output = 2"
        }

    def test_changing_a_network_block_is_refused(self):
        stored = {"code": "import requests\nx=1", "socket_legacy": True}
        with pytest.raises(CodeBlockRefused):
            check_on_save("code", {"code": "import requests\ny=2"}, stored)

    def test_a_changed_compute_block_needs_the_runner_on_and_loses_the_mark(self, monkeypatch):
        stored = {"code": "import pandas\nx=1", "socket_legacy": True}
        monkeypatch.setattr(workflow_code, "runner_on", lambda: False)
        with pytest.raises(CodeBlockRefused, match="[Ss]witch it on"):
            check_on_save("code", {"code": "import pandas\ny=2"}, stored)
        monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
        out = check_on_save("code", {"code": "x=2", "socket_legacy": True}, stored)
        assert out == {"code": "x=2"}  # changed → runner-only, mark gone

    def test_changing_only_custom_packages_loses_the_mark(self, monkeypatch):
        # A marked block whose custom_packages change is a change, so it moves into the runner.
        monkeypatch.setattr(workflow_code, "runner_on", lambda: True)
        stored = {"code": "x=1", "custom_packages": "numpy", "socket_legacy": True}
        out = check_on_save("code", {"code": "x=1", "custom_packages": "pandas"}, stored)
        assert out == {"code": "x=1", "custom_packages": "pandas"}

    def test_other_blocks_are_untouched(self):
        assert check_on_save("api_call", {"url": "x"}, None) == {"url": "x"}


class TestNeedsLegacyMark:
    """The predicate the startup migration uses to mark every pre-existing code block."""

    def test_a_network_block_needs_the_mark(self):
        assert workflow_code.needs_legacy_mark({"code": "import requests\nx=1"}) is True

    def test_a_compute_block_also_needs_the_mark_now(self):
        assert workflow_code.needs_legacy_mark({"code": "import pandas\noutput = 1"}) is True
        assert workflow_code.needs_legacy_mark({"code": "output = 2 + 2"}) is True

    def test_an_already_marked_block_does_not(self):
        assert (
            workflow_code.needs_legacy_mark({"code": "import requests", "socket_legacy": True})
            is False
        )

    def test_empty_or_odd_configs_do_not(self):
        assert workflow_code.needs_legacy_mark({}) is False
        assert workflow_code.needs_legacy_mark({"code": "   "}) is False
        assert workflow_code.needs_legacy_mark({"code": 123}) is False
