"""Socket: a workflow's code block runs in the code runner, not next to the AI service.

Socket registers its own block for the library's ``code`` type. It sends the code to the code runner
(``services/code_runner.py``), a container with no network and no settings. The block's inputs go in
as a file and its ``output`` comes back, so a block that only computes works as before.

The grace path. The runner is a real change — it has no network, a smaller set of packages, and must
be switched on — so EVERY code block that already exists at the update keeps the old in-process way,
marked ``config.socket_legacy`` (migration 0035 marks them; the save path keeps the mark while the
code is unchanged). Only a new or changed block uses the runner. The server's owner ends the old way
for all with ``SOCKET_WORKFLOW_CODE_LEGACY=off``; ``GET /workflows/legacy-code-blocks`` lists every
block still on it. A new or changed block may not use the network (refused at save, with a word about
the API block) and may not import a package the runner does not have (refused at save, by name). While
the code runner is switched off, saving a new or changed code block is refused in the editor, so no
run fails later in the night.
"""

from __future__ import annotations

import base64
import json
import logging
import os
import re
import sys

from agentic.workflow.block import BaseBlock, BlockInput, BlockOutput, BlockRegistry

from . import code_runner

logger = logging.getLogger(__name__)

CODE_BLOCK_TYPE = "code"
_OUTPUT_FILE = "socket_output.json"
_INPUT_FILE = "socket_inputs.json"

# The runner answers 200 with this status when the program ran to the end (code-runner/src/
# supervisor.js: ``status: reason ?? (error ? 'error' : 'ok')``). Anything else is a failure.
_RUNNER_OK = "ok"

# The third-party packages the code runner ships, by the name a program imports them as
# (code-runner/packages.js: the WANTED Pyodide packages and the EXTRA wheels). Everything in the
# Python standard library is there too; these are the only non-stdlib names a block may import.
_RUNNER_PACKAGES = frozenset(
    # dateutil and six ride in with pandas and work in the runner, so a block may import them.
    {"numpy", "pandas", "matplotlib", "PIL", "xlrd", "pytz", "tzdata", "openpyxl", "et_xmlfile",
     "dateutil", "six"}
)

# What a config ``imports`` key preloads into the program, so a block written in the old style keeps
# working: name -> (module to import, alias or None). Only names the runner actually has — the save
# path refuses an ``imports`` key the runner lacks, so an unavailable one never reaches here.
_PRELOAD = {
    # stdlib
    "json": ("json", None),
    "re": ("re", None),
    "math": ("math", None),
    "datetime": ("datetime", None),
    "collections": ("collections", None),
    "itertools": ("itertools", None),
    "functools": ("functools", None),
    "hashlib": ("hashlib", None),
    "base64": ("base64", None),
    "csv": ("csv", None),
    "io": ("io", None),
    "uuid": ("uuid", None),
    "copy": ("copy", None),
    "string": ("string", None),
    "textwrap": ("textwrap", None),
    "operator": ("operator", None),
    "typing": ("typing", None),
    # third-party the runner ships
    "numpy": ("numpy", "np"),
    "pandas": ("pandas", "pd"),
    "matplotlib": ("matplotlib", None),
    "PIL": ("PIL", None),
    "openpyxl": ("openpyxl", None),
}

# A pip name a block may list in ``custom_packages`` -> the name it imports as, so a refusal names
# the module the author would recognise.
_PIP_TO_IMPORT = {
    "pillow": "PIL",
    "Pillow": "PIL",
    "scikit-learn": "sklearn",
    "beautifulsoup4": "bs4",
    "pyyaml": "yaml",
    "opencv-python": "cv2",
    "python-dateutil": "dateutil",
}

# Networking standard-library roots and the third-party HTTP clients. A code block does its network
# through an API block instead.
_NETWORK_ROOTS = frozenset(
    {
        "socket",
        "urllib3",
        "httplib",
        "ftplib",
        "telnetlib",
        "smtplib",
        "poplib",
        "imaplib",
        "requests",
        "httpx",
        "aiohttp",
        "websocket",
        "websockets",
        "xmlrpc",
    }
)

_IMPORT = re.compile(
    r"^\s*(?:import\s+(?P<imp>[\w.]+(?:\s*,\s*[\w.]+)*)"
    r"|from\s+(?P<from>[\w.]+)\s+import\s+(?P<names>[\w.*,\s]+))",
    re.MULTILINE,
)


def _import_paths(code: str) -> set[str]:
    """Every module path an import brings in. For ``from urllib import request`` and
    ``from http import HTTPStatus`` the imported name is kept on the path, so the one networking
    submodule can be told from the harmless ones (``urllib.parse``, ``http.HTTPStatus``)."""
    paths: set[str] = set()
    for match in _IMPORT.finditer(code):
        if match.group("imp"):
            for name in match.group("imp").split(","):
                paths.add(name.strip())
        elif match.group("from"):
            module = match.group("from").strip()
            if module in ("urllib", "http"):
                for name in match.group("names").split(","):
                    bare = name.strip().split(" as ")[0].strip()
                    if bare and bare != "*":
                        paths.add(f"{module}.{bare}")
            else:
                paths.add(module)
    return paths


def imported_roots(code: str) -> set[str]:
    """The top module of every import in the code."""
    return {path.split(".")[0] for path in _import_paths(code)}


def _path_reaches_network(path: str) -> bool:
    parts = path.split(".")
    root = parts[0]
    if root in _NETWORK_ROOTS:
        return True
    if root == "urllib":
        return parts[1:2] in (["request"], ["error"])  # urllib.parse is string work, allowed
    if root == "http":
        return parts[1:2] == ["client"]  # http.HTTPStatus / HTTPMethod / cookies are allowed
    return False


def uses_network(code: str) -> bool:
    return any(_path_reaches_network(path) for path in _import_paths(code))


def _custom_import_names(raw: str) -> list[str]:
    names: list[str] = []
    for part in (raw or "").split(","):
        spec = part.strip()
        if not spec:
            continue
        bare = re.split(r"[><=!~;@\[]", spec)[0].strip()
        names.append(_PIP_TO_IMPORT.get(bare, bare.replace("-", "_")))
    return names


def _available(root: str) -> bool:
    return root in _RUNNER_PACKAGES or root in sys.stdlib_module_names


def missing_packages(config: dict) -> list[str]:
    """The packages a new or changed block imports that the runner does not have, named for the
    editor. Covers imports in the code, the ``imports`` list, and ``custom_packages``. Networking
    modules are handled separately (``uses_network``), so they are left out here."""
    code = config.get("code", "") if isinstance(config, dict) else ""
    missing: list[str] = []
    seen: set[str] = set()

    def note(root: str) -> None:
        if root and not _available(root) and root not in _NETWORK_ROOTS and root not in seen:
            seen.add(root)
            missing.append(root)

    for path in _import_paths(code if isinstance(code, str) else ""):
        note(path.split(".")[0])
    selected = config.get("imports") if isinstance(config, dict) else None
    if isinstance(selected, list):
        for key in selected:
            if isinstance(key, str):
                note(_PRELOAD.get(key, (key, None))[0].split(".")[0])
    custom = config.get("custom_packages") if isinstance(config, dict) else None
    if isinstance(custom, str):
        for name in _custom_import_names(custom):
            note(name.split(".")[0])
    return missing


def needs_legacy_mark(config: dict) -> bool:
    """A stored code block with code and no legacy mark yet. Every block that exists at the update is
    kept on the old way (migration 0035); the save path marks a block whose workflow is saved."""
    if not isinstance(config, dict) or config.get("socket_legacy"):
        return False
    code = config.get("code")
    return isinstance(code, str) and bool(code.strip())


def legacy_allowed(env: os._Environ | dict = os.environ) -> bool:
    """Whether the old in-process way may still run. Off in a new server's .env, on when unset."""
    return (env.get("SOCKET_WORKFLOW_CODE_LEGACY", "on") or "").strip().lower() not in (
        "off",
        "false",
        "0",
    )


def runner_on() -> bool:
    return os.path.exists(code_runner.socket_path())


# What the program reads its inputs with, and writes its answer with. A block before set `output`
# (or `result`); the names of the other blocks' outputs were theirs with '-' turned into '_'.
_PREAMBLE = f"""import json as _json
with open('/input/{_INPUT_FILE}') as _f:
    globals().update(_json.load(_f))
del _f
"""
_POSTAMBLE = f"""
_answer = globals().get('output', globals().get('result'))
with open('/output/{_OUTPUT_FILE}', 'w') as _f:
    _json.dump({{'output': _answer}}, _f, default=str)
"""


def _preload_lines(config: dict) -> str:
    """The imports a block's ``imports``/``custom_packages`` config preloads, so a block that used
    what the old in-process block gave it (``np``, ``pd`` ...) keeps working in the runner."""
    lines: list[str] = []
    selected = config.get("imports")
    if isinstance(selected, list):
        for key in selected:
            entry = _PRELOAD.get(key) if isinstance(key, str) else None
            if not entry:
                continue
            module, alias = entry
            lines.append(f"import {module} as {alias}" if alias else f"import {module}")
    custom = config.get("custom_packages")
    if isinstance(custom, str) and custom.strip():
        for name in _custom_import_names(custom):
            if _available(name.split(".")[0]):
                lines.append(f"import {name}")
    # Keep each import once, in a stable order.
    seen: set[str] = set()
    unique = [line for line in lines if not (line in seen or seen.add(line))]
    return "\n".join(unique)


def _inputs_file(block_outputs: dict) -> dict:
    values = {block_id.replace("-", "_"): value for block_id, value in block_outputs.items()}
    values["input_data"] = block_outputs
    text = json.dumps(values, default=str)
    return {"name": _INPUT_FILE, "base64": base64.b64encode(text.encode()).decode("ascii")}


def _read_output(files: list[dict]):
    for file in files or []:
        if file.get("name") == _OUTPUT_FILE:
            return json.loads(base64.b64decode(file["base64"])).get("output")
    return None


class SocketCodeBlock(BaseBlock):
    block_type = CODE_BLOCK_TYPE

    async def execute(self, block_input: BlockInput) -> BlockOutput:
        code = self.config.get("code", "")
        if not isinstance(code, str) or not code.strip():
            return BlockOutput(data={"output": None})

        if self.config.get("socket_legacy") and legacy_allowed():
            # Written before the move; runs the old in-process way until the owner turns it off.
            from agentic.workflow.blocks.function import FunctionBlock

            return await FunctionBlock(config=self.config).execute(block_input)

        if not runner_on():
            message = "The code runner is switched off for this project. Switch it on in Project Settings to run code blocks."
            return BlockOutput(
                data={"output": None, "error": message}, status="error", error=message
            )

        timeout = self.config.get("timeout")
        timeout = (
            timeout
            if isinstance(timeout, int) and not isinstance(timeout, bool) and timeout >= 1
            else 30
        )
        preload = _preload_lines(self.config)
        program = _PREAMBLE + (preload + "\n" if preload else "") + code + "\n" + _POSTAMBLE
        try:
            answer = code_runner.run_program(
                "python", program, [_inputs_file(block_input.block_outputs)], timeout
            )
        except code_runner.CodeRunnerRefused as e:
            return BlockOutput(data={"output": None, "error": str(e)}, status="error", error=str(e))
        except code_runner.CodeRunnerOff as e:
            message = (
                "The code runner is not answering"
                if str(e) != "switched off"
                else (
                    "The code runner is switched off for this project. Switch it on in Project Settings."
                )
            )
            return BlockOutput(
                data={"output": None, "error": message}, status="error", error=message
            )

        if answer.get("status") != _RUNNER_OK:
            problem = (answer.get("error") or answer.get("stderr") or "The program failed").strip()
            return BlockOutput(
                data={"output": None, "error": problem, "stdout": answer.get("stdout", "")},
                status="error",
                error=problem,
            )
        return BlockOutput(data={"output": _read_output(answer.get("files") or [])})


class CodeBlockRefused(Exception):
    """A code block may not be saved as written. The message is shown in the editor."""


def check_on_save(block_type: str, config: dict, stored: dict | None = None):
    """Decide a code block at save time and return the config to store (maybe marked legacy).

    A block keeps ``socket_legacy`` only when the STORED block already had it AND its code, imports
    and custom_packages are unchanged — a pre-move block saved again untouched keeps the old way
    until the owner stops it. The mark is never trusted from the request, so a client cannot keep a
    new block out of the runner by sending it. A new or changed block uses the runner only, so it may
    not reach the network or import a package the runner lacks, and the runner must be on. An
    unchanged block that was never legacy is stored as it is, with no checks, so a workflow still
    saves while the runner is off. Raises CodeBlockRefused with a message for the editor when the
    block may not be saved.

    *stored* is the block's currently-persisted config (``None`` for a block that does not exist yet).
    """
    if block_type != CODE_BLOCK_TYPE:
        return config
    code = config.get("code", "")
    if not isinstance(code, str) or not code.strip():
        return config
    # A socket_legacy mark counts only from what is already stored, never from the incoming request.
    incoming = {key: value for key, value in config.items() if key != "socket_legacy"}
    stored = stored if isinstance(stored, dict) else {}
    was_legacy = bool(stored.get("socket_legacy"))
    unchanged = (
        stored.get("code") == incoming.get("code")
        and stored.get("imports") == incoming.get("imports")
        and stored.get("custom_packages") == incoming.get("custom_packages")
    )
    if unchanged:
        # Saved untouched: a pre-move block keeps the old way, a runner block stays in the runner.
        # Either way no checks run, so a workflow still saves while the runner is switched off.
        return {**incoming, "socket_legacy": True} if was_legacy else incoming
    # A new or changed block runs in the runner.
    if uses_network(code):
        raise CodeBlockRefused(
            "A code block can't reach the network. Move the request into an API block, which can. "
            "The code block prepares or reads the data around it."
        )
    missing = missing_packages(incoming)
    if missing:
        names = ", ".join(sorted(missing))
        raise CodeBlockRefused(
            f"The code runner doesn't have {names}. A code block can use the standard library plus "
            "numpy, pandas, matplotlib, pillow, openpyxl, xlrd, pytz and tzdata."
        )
    if not runner_on():
        raise CodeBlockRefused(
            "The code runner is switched off for this project. Switch it on under Project Settings "
            "to add or change a code block."
        )
    return incoming


def install() -> None:
    """Send a workflow's code blocks to the code runner. Call once at start, after the library's."""
    BlockRegistry.register(CODE_BLOCK_TYPE, SocketCodeBlock)
