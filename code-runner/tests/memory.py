"""Programs that need more memory than they may have, one after the other for a while.

    python memory.py [path of the runner's socket file] [seconds]

Every one of them has to be stopped with an answer, and the runner has to stay up. A runner
that takes two programs at once gets good ones next to them, and each of those keeps its answer.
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


def neighbour():
    """Holds 200 MB for a second and gives it back in one piece."""
    code = """const mine = new Uint8Array(2e8).fill(7)
await new Promise((resolve) => setTimeout(resolve, 1000))
console.log(mine.reduce((sum, value) => sum + value, 0))"""
    while not over:
        try:
            answer = ask("POST", "/run", {"language": "javascript", "code": code})
            good = answer.get("status") == "ok" and answer["stdout"].strip() == "1400000000"
            beside["good" if good else str(answer)[:300]] += 1
        except (OSError, http.client.HTTPException) as error:
            beside[f"no answer ({type(error).__name__})"] += 1
            time.sleep(2)


beside = collections.Counter()
for _ in range(4):
    threading.Thread(target=health, daemon=True).start()
if ask("GET", "/health")["limits"]["at_once"] > 1:
    threading.Thread(target=neighbour, daemon=True).start()
PROGRAMS = {
    "bytes": ("javascript", "const x = []; while (true) x.push(new Uint8Array(1e7).fill(1))"),
    "objects": ("javascript", "const x = []; while (true) x.push({ a: new Array(100).fill(x.length) })"),
    "workers": (
        "javascript",
        "const eat = 'const x = []; while (true) x.push(new Uint8Array(1e7).fill(1))'\n"
        "for (let i = 0; i < 4; i++) new Worker('data:text/javascript,' + encodeURIComponent(eat), { type: 'module' })\n"
        "await new Promise(() => {})",
    ),
    "python": ("python", "import numpy\nx = []\nwhile True: x.append(numpy.ones(2_000_000))"),
}
seen = collections.Counter()
end = time.time() + SECONDS
while time.time() < end:
    for name, (language, code) in PROGRAMS.items():
        try:
            answer = ask("POST", "/run", {"language": language, "code": code})
            error = answer.get("error") or ""
            seen[f"{name}: {answer.get('status')} {error[-60:]!r}"] += 1
            # Nothing of the interpreter is in this one: it was stopped from outside
            if name == "bytes" and (answer.get("status") != "memory" or "\n" in error):
                seen[f"no answer that says why: {answer}"[:300]] += 1
        except (OSError, http.client.HTTPException) as error:
            seen[f"{name}: no answer ({type(error).__name__})"] += 1
            time.sleep(2)
over = True
time.sleep(2)
print(json.dumps(seen, indent=1), "beside them:", dict(beside))
lost = [key for key in seen if "no answer" in key or ": ok" in key]
sys.exit(1 if lost or set(beside) - {"good"} else 0)
