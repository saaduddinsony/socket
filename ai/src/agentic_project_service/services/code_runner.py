"""Socket: the way to the project's code runner, which runs the programs agents write.

The code runner is a container of its own without a network (``code-runner/`` at the root of
the repository). It listens on a socket file in a volume that only the AI service of the same
project shares. When the file is not there, the code runner is switched off.
"""

import http.client
import json
import os
import socket

SOCKET_PATH = "/run/code-runner/runner.sock"

# The runner's own limits. Kept here too, so that a file is not read for nothing.
MAX_FILES = 20
MAX_FILE_BYTES = 20_000_000
_MAX_ANSWER_BYTES = 40_000_000

# Waiting for a place (60 s), starting (45 s), and the longest time a server's owner may allow
# a program (120 s), with some to spare. The runner always answers before this.
_ANSWER_TIMEOUT = 240


class CodeRunnerOff(Exception):
    """The project's code runner is switched off, or not answering."""


class CodeRunnerRefused(Exception):
    """The code runner did not take the program. The message is for the model."""


class _SocketFile(http.client.HTTPConnection):
    def __init__(self, path: str):
        super().__init__("code-runner", timeout=_ANSWER_TIMEOUT)
        self._path = path

    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self._path)


def socket_path() -> str:
    return os.environ.get("CODE_RUNNER_SOCKET") or SOCKET_PATH


def run_program(language: str, code: str, files: list[dict], timeout: int) -> dict:
    """Run one program and return the runner's answer.

    ``files`` holds ``{"name", "base64"}`` entries, which the program finds in ``/input``.
    """
    connection = _SocketFile(socket_path())
    try:
        connection.request(
            "POST",
            "/run",
            json.dumps({"language": language, "code": code, "files": files, "timeout": timeout}),
            {"Content-Type": "application/json"},
        )
        response = connection.getresponse()
        body = response.read(_MAX_ANSWER_BYTES + 1)
    except (FileNotFoundError, ConnectionRefusedError) as error:
        raise CodeRunnerOff("switched off") from error
    except PermissionError as error:
        # The socket is there but this service's user cannot open it. That means an older code
        # runner that still keeps the socket for root; it moves to a version that gives the socket
        # to this user on the next "Update services" (the provisioner brings the runner up to date
        # before this service). One clear line rather than a bare "not answering".
        raise CodeRunnerOff(
            "the code runner is an older version and must be updated (press 'Update services')"
        ) from error
    except (OSError, http.client.HTTPException) as error:
        raise CodeRunnerOff("not answering") from error
    finally:
        connection.close()
    try:
        answer = json.loads(body)
    except ValueError as error:
        raise CodeRunnerOff("not answering") from error
    if response.status != 200:
        raise CodeRunnerRefused(str(answer.get("error") or "The program was not accepted")[:500])
    return answer
