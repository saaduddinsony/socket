"""Programs that need more memory than they may have, one after the other for a while.

    python memory.py [path of the runner's socket file] [seconds]

Every one of them has to be stopped with an answer, and the runner has to stay up.
"""

import collections
import http.client
import json
import socket
import sys
import threading
import time

SOCKET = sys.argv[1] if len(sys.argv) > 1 else "/run/code-runner/runner.sock"
SECONDS = float(sys.argv[2]) if len(sys.argv) > 2 else 60
PROGRAM = "const x = []; while (true) x.push(new Uint8Array(1e7).fill(1))"
over = False


class Runner(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(150)
        self.sock.connect(SOCKET)


def ask(method, path, body=None):
    connection = Runner("runner")
    connection.request(method, path, json.dumps(body) if body is not None else None)
    return json.loads(connection.getresponse().read())


def health():
    while not over:
        try:
            ask("GET", "/health")
        except OSError:
            pass
        time.sleep(0.005)


for _ in range(4):
    threading.Thread(target=health, daemon=True).start()
seen = collections.Counter()
end = time.time() + SECONDS
while time.time() < end:
    try:
        answer = ask("POST", "/run", {"language": "javascript", "code": PROGRAM})
        seen[answer.get("status") or answer.get("error")] += 1
    except (OSError, http.client.HTTPException) as error:
        seen[f"no answer ({type(error).__name__})"] += 1
        time.sleep(2)
over = True
print(dict(seen))
sys.exit(0 if set(seen) == {"memory"} else 1)
