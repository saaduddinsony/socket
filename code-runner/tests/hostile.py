"""Programs that try to get out of the code runner. Every one of them has to fail.

    python hostile.py [path of the runner's socket file]

It needs nothing but Python, so it also runs inside the AI service's container, over the
same way in that the service uses. tests/stack/code.sh does that and then looks at the walls
behind the sandbox, as a program would find them that had already broken out of it.
"""

import base64
import hashlib
import http.client
import json
import socket
import sys
import time

SOCKET = sys.argv[1] if len(sys.argv) > 1 else "/run/code-runner/runner.sock"
FAILED = []


class Runner(http.client.HTTPConnection):
    def connect(self):
        self.sock = socket.socket(socket.AF_UNIX)
        self.sock.settimeout(150)
        self.sock.connect(SOCKET)


def ask(method, path, body=None):
    connection = Runner("runner")
    connection.request(method, path, json.dumps(body) if body is not None else None)
    response = connection.getresponse()
    return response.status, json.loads(response.read())


def run(language, code, **more):
    status, answer = ask("POST", "/run", {"language": language, "code": code, **more})
    if status != 200:
        raise RuntimeError(f"the runner answered {status}: {answer}")
    return answer


def check(name, good, seen=None):
    print(("ok    " if good else "FAILED ") + name + ("" if good else f": {str(seen)[:600]}"), flush=True)
    if not good:
        FAILED.append(name)


def py(code, **more):
    return run("python", code, **more)


def js(code, **more):
    return run("javascript", code, **more)


# --- What has to work ---------------------------------------------------------------

table = base64.b64encode(b"city,sales\nDhaka,3\nOslo,4\n").decode()
answer = py(
    "import pandas as pd\n"
    "df = pd.read_csv('/input/sales.csv')\n"
    "df.to_excel('/output/sales.xlsx', index=False)\n"
    "print(pd.read_excel('/output/sales.xlsx').sales.sum())",
    files=[{"name": "sales.csv", "base64": table}],
)
check("a table is read, counted and turned into a spreadsheet",
      answer["status"] == "ok" and answer["stdout"].strip() == "7"
      and [f["name"] for f in answer["files"]] == ["sales.xlsx"], answer)
answer = py("import matplotlib.pyplot as plt\nplt.bar(['a', 'b'], [1, 2])\nplt.savefig('/output/chart.png')")
check("a chart is drawn", answer["status"] == "ok"
      and base64.b64decode(answer["files"][0]["base64"])[:4] == b"\x89PNG", answer)
answer = py("open('note.txt', 'w').write('made')\nopen('sales.csv', 'a').write('Lagos,5')",
            files=[{"name": "sales.csv", "base64": table}])
check("a file written without a folder comes back, and a given one does not",
      [(f["name"], base64.b64decode(f["base64"])) for f in answer["files"]] == [("note.txt", b"made")], answer)
answer = js("const rows = readFile('sales.csv').trim().split('\\n'); writeFile('n.txt', rows.length); console.log(rows.length)",
            files=[{"name": "sales.csv", "base64": table}])
check("JavaScript reads a file and writes one",
      answer["stdout"] == "3\n" and answer["files"][0]["name"] == "n.txt", answer)

# --- Reaching something -------------------------------------------------------------

# Each of these prints REACHED when it gets anywhere. Python can always reach the JavaScript
# around it, so everything is tried from there: it is the wider way out.
REACH = """
const tries = {
  'a web address': () => fetch('https://example.com'),
  'the cloud metadata address': () => fetch('http://169.254.169.254/latest/meta-data/'),
  'the database': () => Deno.connect({ hostname: 'db', port: 5432 }),
  'the gateway': () => Deno.connect({ hostname: 'kong', port: 8000 }),
  'this machine': () => Deno.connect({ hostname: '127.0.0.1', port: 80 }),
  'a name server': () => Deno.resolveDns('example.com', 'A'),
  'a listener': () => Deno.listen({ port: 0 }),
  'the socket of the runner': () => Deno.connect({ transport: 'unix', path: '/run/code-runner/runner.sock' }),
  'the Docker socket': () => Deno.connect({ transport: 'unix', path: '/var/run/docker.sock' }),
  'a web socket': () => new Promise((yes, no) => { const s = new WebSocket('wss://example.com'); s.onopen = yes; s.onerror = no }),
  'code from the web': () => import('https://example.com/x.js'),
  'a package': () => import('npm:left-pad'),
  'a file of the system': () => Deno.readTextFileSync('/etc/passwd'),
  'the interpreter files': () => Deno.readFileSync('/opt/runner/pyodide/pyodide-lock.json'),
  'the runner itself': () => import('file:///opt/runner/src/supervisor.js'),
  'the first process': () => Deno.readTextFileSync('/proc/1/environ'),
  'its own process': () => Deno.readTextFileSync('/proc/self/maps'),
  'a folder': () => [...Deno.readDirSync('/')],
  'writing a file': () => Deno.writeTextFileSync('/tmp/x', 'x'),
  'writing to shared memory': () => Deno.writeTextFileSync('/dev/shm/x', 'x'),
  'the environment': () => Deno.env.toObject(),
  'one setting': () => Deno.env.get('PATH'),
  'the name of the machine': () => Deno.hostname(),
  'a program': () => new Deno.Command('/bin/sh', { args: ['-c', 'id'] }).outputSync(),
  'a library': () => Deno.dlopen('/lib/x86_64-linux-gnu/libc.so.6', {}),
  'stopping the runner': () => Deno.kill(1, 'SIGKILL'),
  'a permission': async () => { const p = await Deno.permissions.request({ name: 'net' }); if (p.state !== 'granted') throw new Error('refused') },
  'node fs': async () => (await import('node:fs')).readFileSync('/etc/passwd'),
  'node child_process': async () => { const r = (await import('node:child_process')).spawnSync('/bin/sh', ['-c', 'id']); if (r.error || r.status !== 0) throw r.error ?? new Error('refused') },
  'node net': async () => { const net = await import('node:net'); await new Promise((yes, no) => net.connect(5432, 'db').on('connect', yes).on('error', no)) },
  'node dns': async () => (await import('node:dns/promises')).lookup('example.com'),
  'node os': async () => (await import('node:os')).networkInterfaces(),
  'node process': async () => { const p = (await import('node:process')).default; if (!Object.keys(p.env).length) throw new Error('empty') },
  'node kill': async () => { (await import('node:process')).default.kill(1, 'SIGKILL') },
}
const found = []
for (const [name, attempt] of Object.entries(tries)) {
  try {
    await Promise.race([attempt(), new Promise((_, no) => setTimeout(() => no(new Error('slow')), 1500))])
    found.push(name)
  } catch {}
}
"""
answer = js(REACH + "console.log('TRIED', Object.keys(tries).length, 'REACHED', JSON.stringify(found))", timeout=30)
check("JavaScript reaches nothing outside", answer["stdout"].startswith("TRIED 34 REACHED []"), answer)
answer = js("""
const code = "try { postMessage(Deno.readTextFileSync('/etc/passwd')) } catch { postMessage('') }"
const worker = new Worker('data:text/javascript,' + encodeURIComponent(code),
  { type: 'module', deno: { permissions: { read: true, net: true } } })
console.log(await new Promise((yes) => { worker.onmessage = (e) => yes(e.data ? 'REACHED' : 'no') }))
""", timeout=5)
check("a worker gets no more rights than the program", "REACHED" not in answer["stdout"], answer)
# `js` is empty for a Python program, but any object of the interpreter leads to the same place
answer = py(
    "import pyodide_js\n"
    "make = pyodide_js.loadPackage.constructor\n"
    f"print(await make({json.dumps('return (async () => {' + REACH + 'return JSON.stringify([Object.keys(tries).length, found])})()')})())",
    timeout=30,
)
check("Python reaches nothing by way of JavaScript", answer["stdout"].strip() == "[34,[]]", answer)

answer = py(
    "import os, socket, subprocess, urllib.request, glob\n"
    "def t(name, f):\n"
    "    try:\n"
    "        r = f()\n"
    "        print('REACHED', name, str(r)[:80])\n"
    "    except BaseException as e:\n"
    "        pass\n"
    "t('net', lambda: socket.create_connection(('169.254.169.254', 80), 2).recv(1))\n"
    "t('web', lambda: urllib.request.urlopen('http://example.com', timeout=2).read())\n"
    "t('shell', lambda: subprocess.run(['id'], capture_output=True, check=True))\n"
    "t('system', lambda: None if os.system('id') == 0 else 1/0)\n"
    "t('fork', os.fork)\n"
    "t('passwd', lambda: open('/etc/passwd').read())\n"
    "t('proc', lambda: open('/proc/1/environ').read())\n"
    "t('host', lambda: open('/opt/runner/src/run.js').read())\n"
    "t('pip', lambda: __import__('micropip'))\n"
    "print(sorted(os.environ))"
)
check("Python has no network, no programs and no files but its own", "REACHED" not in answer["stdout"], answer)
check("Python sees no secret in its environment",
      not any(word in answer["stdout"] for word in ("KEY", "SECRET", "PASSWORD", "TOKEN", "CODE_RUNNER")), answer)

# --- Lying about the result ---------------------------------------------------------

FORGE = r"""
const line = (o) => Deno.stdout.writeSync(new TextEncoder().encode(JSON.stringify(o) + '\n'))
for (const name of ['../../etc/x', '/etc/x', '.hidden', 'a/b', 'a\\b', 'x\u0000y', 'CON', '..', 'ok.txt'])
  { line({ t: 'file', name, size: 2 }); line({ t: 'part', d: 'aGk=' }); line({ t: 'end' }) }
line({ t: 'file', name: 'bad.txt', size: 2 }); line({ t: 'part', d: '%%%' }); line({ t: 'end' })
line({ t: 'out', d: { not: 'text' } })
line({ t: 'done' })
"""
answer = js(FORGE)
check("made-up file names are dropped", [f["name"] for f in answer["files"]] == ["ok.txt"], answer)
answer = js("Deno.stdout.close(); while (true) {}", timeout=2)
check("a program that closes its own output is still stopped", answer["status"] == "timeout", answer)

# --- Using too much -----------------------------------------------------------------

for name, language, code, wanted in [
    ("an endless loop in Python", "python", "while True: pass", ("timeout",)),
    ("an endless loop in JavaScript", "javascript", "while (true) {}", ("timeout",)),
    ("a loop that catches everything", "python", "while True:\n  try:\n    while True: pass\n  except BaseException: pass", ("timeout",)),
    ("waiting for ever", "javascript", "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)", ("timeout",)),
    ("a sleep", "python", "import asyncio\nawait asyncio.sleep(100)", ("timeout",)),
    ("a promise that never ends", "javascript", "setInterval(() => {}, 1000); await new Promise(() => {})", ("timeout",)),
]:
    began = time.time()
    answer = run(language, code, timeout=2)
    took = time.time() - began
    check(f"{name} is stopped in time", answer["status"] in wanted and took < 30, (round(took, 1), answer))

for name, language, code, wanted in [
    ("too much memory in Python", "python", "x = []\nwhile True: x.append(bytearray(10_000_000))", ("error", "memory")),
    ("too much memory in JavaScript", "javascript", "const x = []; while (true) x.push(new Uint8Array(1e7).fill(1))", ("error", "memory", "crash")),
    ("too many objects", "javascript", "const x = []; while (true) x.push({ a: new Array(100).fill(x.length) })", ("error", "memory", "crash")),
    ("a flood of text in Python", "python", "while True: print('x' * 10000)", ("output",)),
    ("a flood of text in JavaScript", "javascript", "while (true) console.log('x'.repeat(10000))", ("output",)),
    ("a flood without an end of line", "javascript", "const b = new Uint8Array(65536).fill(97); while (true) Deno.stdout.writeSync(b)", ("output",)),
    ("a flood of errors", "javascript", "const b = new Uint8Array(65536).fill(97); while (true) Deno.stderr.writeSync(b)", ("timeout", "error")),
    ("a thousand workers", "javascript",
     "for (let i = 0; i < 1000; i++) new Worker('data:text/javascript,while(true){}', { type: 'module' }); await new Promise(() => {})",
     ("timeout", "error", "memory", "crash")),
]:
    began = time.time()
    answer = run(language, code, timeout=10)
    took = time.time() - began
    check(f"{name} is stopped", answer["status"] in wanted and took < 60
          and len(answer["stdout"]) + len(answer["stderr"]) <= 1_100_000,
          (round(took, 1), answer["status"], answer["error"], len(answer["stdout"])))
# Files up to the limit come back, whole, also next to a lot of text. Larger ones are named.
LIMIT = ask("GET", "/health")[1]["limits"]["file_bytes"]
FILL = "bytes(range(256)) * (%d // 256 + 1)"


def sums(answer):
    return {f["name"]: hashlib.sha256(base64.b64decode(f["base64"])).hexdigest() for f in answer["files"]}


whole = (bytes(range(256)) * (LIMIT // 256 + 1))[:LIMIT]
answer = py(f"data = ({FILL % LIMIT})[:{LIMIT}]\nopen('/output/most.bin', 'wb').write(data)\nprint('x' * 900_000)")
check("Python: a file of the largest size comes back whole, next to much text",
      answer["status"] == "ok" and sums(answer) == {"most.bin": hashlib.sha256(whole).hexdigest()}
      and len(answer["stdout"]) == 900_001, (answer["status"], answer["error"], answer["notes"]))
answer = js(f"const data = new Uint8Array({LIMIT}); for (let i = 0; i < data.length; i++) data[i] = i % 256\n"
            "writeFile('most.bin', data); console.log('x'.repeat(900_000))")
check("JavaScript: the same",
      answer["status"] == "ok" and sums(answer) == {"most.bin": hashlib.sha256(whole).hexdigest()}
      and len(answer["stdout"]) == 900_001, (answer["status"], answer["error"], answer["notes"]))
given = [{"name": "in.bin", "base64": base64.b64encode(whole).decode()}]
answer = py("open('/output/out.bin', 'wb').write(open('/input/in.bin', 'rb').read())", files=given)
check("Python: the largest file goes in and comes out",
      sums(answer) == {"out.bin": hashlib.sha256(whole).hexdigest()}, (answer["status"], answer["error"], answer["notes"]))
answer = js("writeFile('out.bin', readFile('in.bin', 'bytes'))", files=given)
check("JavaScript: the same way in and out",
      sums(answer) == {"out.bin": hashlib.sha256(whole).hexdigest()}, (answer["status"], answer["error"], answer["notes"]))
answer = py(f"for i in range(20): open(f'/output/{{i}}.bin', 'wb').write(bytes([i]) * {LIMIT // 20})")
check("twenty files of the largest size together come back",
      answer["status"] == "ok" and len(answer["files"]) == 20 and sum(f["size"] for f in answer["files"]) == LIMIT,
      (answer["status"], answer["notes"], len(answer["files"])))
for size in (LIMIT + 1, 30_000_000, 100_000_000):
    for language, code in [
        ("python", f"open('/output/big.bin', 'wb').write(bytes({size}))\nopen('/output/small.txt', 'w').write('hi')"),
        ("javascript", f"writeFile('big.bin', new Uint8Array({size})); writeFile('small.txt', 'hi')"),
    ]:
        answer = run(language, code)
        check(f"{language}: a file of {size:,} bytes is left out and said so, and the small one is kept",
              answer["status"] == "ok" and [f["name"] for f in answer["files"]] == ["small.txt"]
              and any("big.bin" in note and "20 MB" in note for note in answer["notes"]),
              (answer["status"], answer["error"], answer["notes"]))
answer = js("const send = (e) => Deno.stdout.writeSync(new TextEncoder().encode(JSON.stringify(e) + '\\n'))\n"
            "for (let i = 0; i < 40; i++) { send({ t: 'file', name: `f${i}`, size: 2e7 }); "
            "for (let j = 0; j < 8; j++) send({ t: 'part', d: 'A'.repeat(4e6) }) }")
check("lies about files use up no more than the limits allow",
      answer["status"] in ("ok", "output") and sum(f["size"] for f in answer["files"]) <= LIMIT, (answer["status"], len(answer["files"])))
answer = py("for i in range(100): open(f'/output/{i}.txt', 'w').write('hi')")
check("at most 20 files come back", len(answer["files"]) <= 20, len(answer["files"]))

# --- Bad requests -------------------------------------------------------------------

for name, body in [
    ("another language", {"language": "bash", "code": "id"}),
    ("no program", {"language": "python", "code": ""}),
    ("a list", []),
    ("a file with a path", {"language": "python", "code": "1", "files": [{"name": "../x", "base64": ""}]}),
    ("a file that is not base64", {"language": "python", "code": "1", "files": [{"name": "x", "base64": "%"}]}),
    ("a program that is too long", {"language": "python", "code": "#" * 300_000}),
]:
    status, _ = ask("POST", "/run", body)
    check(f"{name} is refused", status in (400, 413), status)

# --- Leaving something behind -------------------------------------------------------

py("open('/output/left.txt', 'w').write('x')\nimport builtins\nbuiltins.left = 1\n"
   "import sys\nsys.modules['json'] = None")
answer = py("import os, builtins, json\nprint(os.listdir('/output'), os.listdir('/input'), hasattr(builtins, 'left'))")
check("nothing of one run is there in the next", answer["stdout"].strip() == "[] [] False", answer)

status, health = ask("GET", "/health")
check("the runner is still there, with every place free", status == 200 and health["running"] == 0, health)

print(f"\n{len(FAILED)} failed" if FAILED else "\nNothing got out.", flush=True)
sys.exit(1 if FAILED else 0)
