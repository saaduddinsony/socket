// One run: starts the interpreter, says it is ready, is given one program, runs it, says
// what came out, and ends. A new process every time, so nothing is left for the next one.
//
// This file and the program share a process, so nothing here protects anything. The walls
// are outside: Deno without a single permission, a user with no rights, a read-only system
// and a container without a network. See README.md.

const PYODIDE = new URL('../pyodide/', import.meta.url)
const encoder = new TextEncoder()
const out = Deno.stdout

function send(event) {
  const bytes = encoder.encode(JSON.stringify(event) + '\n')
  for (let sent = 0; sent < bytes.length; ) sent += out.writeSync(bytes.subarray(sent))
}

async function program() {
  let text = ''
  for await (const chunk of Deno.stdin.readable.pipeThrough(new TextDecoderStream())) text += chunk
  return JSON.parse(text)
}

const fromBase64 = (text) => Uint8Array.fromBase64(text)

/** The interpreter needs its own files to start. A program gets no permission at all. */
function dropPermissions() {
  for (const name of ['read', 'write', 'net', 'env', 'run', 'sys', 'ffi', 'import']) {
    Deno.permissions.revokeSync({ name })
    if (Deno.permissions.querySync({ name }).state === 'granted') {
      throw new Error(`The ${name} permission could not be given back`)
    }
  }
}

const MAX_FILES = 20

function sendFiles(entries) {
  let count = 0
  for (const [name, bytes] of entries) {
    if (++count > MAX_FILES) {
      send({ t: 'skip', why: `Only the first ${MAX_FILES} files were kept` })
      return
    }
    send({ t: 'file', name, base64: bytes.toBase64() })
  }
}

/**
 * A politer end than being stopped: Python gets a MemoryError it can report. The hard limit
 * is the container's.
 */
function limitMemory(megabytes) {
  const grow = WebAssembly.Memory.prototype.grow
  const most = (megabytes * 1024 * 1024) / 65536
  WebAssembly.Memory.prototype.grow = function (pages) {
    if (this.buffer.byteLength / 65536 + pages > most) throw new RangeError('Out of memory')
    return grow.call(this, pages)
  }
}

// Without this, starting a program ends the interpreter instead of raising an error
const PRELUDE = `
import os
def _no_programs(*args, **kwargs):
    raise OSError("Other programs cannot be started here")
os.system = os.popen = _no_programs
os.chdir("/input")
`

async function python() {
  limitMemory(Number(Deno.args[1]) * 0.7)
  const { loadPyodide } = await import(new URL('pyodide.mjs', PYODIDE))
  const py = await loadPyodide({
    indexURL: PYODIDE.pathname,
    packageCacheDir: PYODIDE.pathname,
    // Packages are read from this folder only. `js` is left empty: a program has no use for it.
    jsglobals: Object.create(null),
    env: {
      HOME: '/home/user',
      MPLBACKEND: 'agg',
      TZ: 'UTC',
      // About the packages and not about the program
      PYTHONWARNINGS: 'ignore::DeprecationWarning',
    },
  })
  const write = (t) => {
    const decoder = new TextDecoder()
    return {
      write(bytes) {
        const text = decoder.decode(bytes, { stream: true })
        if (text) send({ t, d: text })
        return bytes.length
      },
    }
  }
  py.setStdout(write('out'))
  py.setStderr(write('err'))
  py.setStdin({ error: true })
  py.FS.mkdirTree('/input')
  py.FS.mkdirTree('/output')
  send({ t: 'ready' })

  const { code, files } = await program()
  for (const file of files) py.FS.writeFile(`/input/${file.name}`, fromBase64(file.base64))
  const quiet = { messageCallback() {}, errorCallback() {} }
  await py.loadPackagesFromImports(code, quiet)
  // pandas opens .xlsx files with a package that the program does not import itself
  if (/\bpandas\b/.test(code) && /excel|xlsx/i.test(code)) await py.loadPackage(['openpyxl'], quiet)
  dropPermissions()
  send({ t: 'begin' })

  let error
  try {
    await py.runPythonAsync(PRELUDE)
    await py.runPythonAsync(code, { filename: 'program.py', globals: py.toPy({ __name__: '__main__' }) })
  } catch (problem) {
    error = pythonError(problem)
  }
  try {
    py.runPython('import sys; sys.stdout.flush(); sys.stderr.flush()')
  } catch {
    // The program broke its own output. What was sent stays.
  }
  // A program that names no folder writes where it starts, next to the files it was given
  const known = new Set(['.', '..', ...files.map((file) => file.name)])
  const made = new Map()
  try {
    for (const folder of ['/input', '/output']) {
      for (const name of py.FS.readdir(folder)) {
        if (folder === '/input' ? known.has(name) : name === '.' || name === '..') continue
        if (!py.FS.isFile(py.FS.stat(`${folder}/${name}`).mode)) {
          send({ t: 'skip', why: `${name} is a folder. Only files directly in /output are kept` })
          continue
        }
        made.set(name, py.FS.readFile(`${folder}/${name}`))
      }
    }
  } catch (problem) {
    send({ t: 'skip', why: `The files could not be read: ${problem?.message ?? problem}` })
  }
  sendFiles(made)
  send({ t: 'done', error })
}

/** The part of a Python error that is about the program and not about what runs it. */
function pythonError(problem) {
  const text = String(problem?.message ?? problem)
  if (problem?.type === 'SystemExit') {
    const code = /SystemExit: (.*)/.exec(text)?.[1]?.trim()
    return code && code !== '0' && code !== 'None' ? `The program ended itself: ${code}` : undefined
  }
  const start = text.indexOf('  File "program.py"')
  return start > 0 ? `Traceback (most recent call last):\n${text.slice(start)}`.trim() : text.trim()
}

async function javascript() {
  send({ t: 'ready' })
  const { code, files } = await program()
  dropPermissions()

  const input = new Map(files.map((file) => [file.name, fromBase64(file.base64)]))
  const output = new Map()
  const plain = (name) => String(name).replace(/^\/?(input|output)\//, '')
  globalThis.readFile = (name, as = 'text') => {
    const bytes = input.get(plain(name)) ?? output.get(plain(name))
    if (!bytes) throw new Error(`There is no file called ${plain(name)}`)
    return as === 'bytes' ? bytes.slice() : new TextDecoder().decode(bytes)
  }
  globalThis.listFiles = () => [...input.keys()]
  globalThis.writeFile = (name, data) => {
    const bytes = data instanceof Uint8Array ? data : encoder.encode(String(data))
    output.set(plain(name), bytes.slice())
  }
  const show = (value) => (typeof value === 'string' ? value : Deno.inspect(value, { depth: 6 }))
  const write = (t) => (...values) => send({ t, d: values.map(show).join(' ') + '\n' })
  Object.assign(console, {
    log: write('out'),
    info: write('out'),
    debug: write('out'),
    warn: write('err'),
    error: write('err'),
  })

  send({ t: 'begin' })
  let error
  const url = `data:text/javascript;base64,${encoder.encode(code).toBase64()}`
  try {
    await import(url)
  } catch (problem) {
    const text = problem?.stack && problem instanceof Error ? problem.stack : String(problem)
    error = text.replaceAll(url, 'program.js').replace(/data:text\/javascript;base64,[^\s:)]*/g, 'program.js')
      .split('\n').filter((line) => !line.includes('/src/run.js')).join('\n').slice(0, 20_000)
  }
  sendFiles(output)
  send({ t: 'done', error })
}

await (Deno.args[0] === 'python' ? python() : javascript())
Deno.exit(0)
