// Takes programs from the AI service, runs each one in a process of its own, and gives back
// what came out. It listens on a socket file that only the AI service of the same project
// has. The container has no network, so there is no other way in and no way out.
//
// It is the only part with rights: it may start a process as another user and stop it. It
// never looks into a program and never writes anything a program sent to a file.

import { Collector, ranOutOfMemory } from './collect.js'
import { Places } from './places.js'
import { readLimits, readRequest, requestBytes, RequestError } from './limits.js'

const VERSION = Deno.readTextFileSync(new URL('../VERSION', import.meta.url)).trim()
const SOCKET = Deno.env.get('CODE_RUNNER_SOCKET') || '/run/code-runner/runner.sock'
const limits = readLimits({
  CODE_RUNNER_AT_ONCE: Deno.env.get('CODE_RUNNER_AT_ONCE'),
  CODE_RUNNER_PER_HOUR: Deno.env.get('CODE_RUNNER_PER_HOUR'),
  CODE_RUNNER_SECONDS: Deno.env.get('CODE_RUNNER_SECONDS'),
  CODE_RUNNER_MEMORY_MB: Deno.env.get('CODE_RUNNER_MEMORY_MB'),
})
const places = new Places(limits)

const RUN = new URL('run.js', import.meta.url).pathname
const PYODIDE = new URL('../pyodide', import.meta.url).pathname
const WATCH = new URL('watch.sh', import.meta.url).pathname
const DENO = Deno.execPath()
/** The AI service's user, the same fixed number its image runs as. The socket is given to it. */
const AI_SERVICE_USER = 10001
/** Each place has a user of its own, so two programs at once cannot touch each other. Well above
 * AI_SERVICE_USER, so a program can never be the user the socket is given to. */
const userOf = (place) => 20001 + place

function start(language, place) {
  const user = String(userOf(place))
  return new Deno.Command('/usr/bin/choom', {
    // First to go should the container's memory run out after all, which `watch` is there to
    // prevent: `memoryMb` is what the container has beyond the supervisor's own share. No files, no core dumps, few open files, a second
    // clock on the processor time, another user without any rights, and then Deno, which may
    // read the interpreter and nothing else until the program starts.
    args: [
      '-n', '1000', '--',
      // Behind the supervisor and the watcher whenever both want the processor
      '/usr/bin/nice', '-n', '19',
      '/usr/bin/prlimit', '--core=0', '--fsize=0', '--nofile=128', '--memlock=0', '--msgqueue=0',
      `--cpu=${(limits.seconds + limits.startSeconds) * 2}`, '--',
      '/usr/bin/setpriv', `--reuid=${user}`, `--regid=${user}`, '--clear-groups',
      '--inh-caps=-all', '--ambient-caps=-all', '--no-new-privs', '--',
      DENO, 'run', '--quiet', '--no-prompt', '--no-config', '--no-lock', '--no-remote', '--no-npm',
      '--cached-only', '--node-modules-dir=none',
      `--v8-flags=--max-old-space-size=${Math.floor(limits.memoryMb * 0.6)}`,
      ...(language === 'python' ? [`--allow-read=${PYODIDE}`] : []),
      RUN, language, String(limits.memoryMb), String(limits.fileBytes),
    ],
    clearEnv: true,
    env: { PATH: '/usr/bin:/bin', DENO_DIR: '/opt/runner/deno-dir', DENO_NO_UPDATE_CHECK: '1', NO_COLOR: '1' },
    cwd: '/',
    stdin: 'piped',
    stdout: 'piped',
    stderr: 'piped',
  }).spawn()
}

/** Stops the program when it holds more than `memoryMb` (see watch.sh). Ends with `end()`. */
function watch(child, place) {
  const watcher = new Deno.Command('/usr/bin/setpriv', {
    args: [
      '--inh-caps=-all', '--no-new-privs', '--',
      '/bin/bash', WATCH, String(child.pid), String(limits.memoryMb), String(userOf(place)),
    ],
    clearEnv: true,
    cwd: '/',
    stdin: 'piped',
    stdout: 'null',
    stderr: 'null',
  }).spawn()
  return {
    end: async () => {
      await watcher.stdin.close().catch(() => {})
      await watcher.status
    },
  }
}

/**
 * Ends everything that still runs as this place's user, whoever started it: `kill -1` as that
 * user reaches all of its processes and no others. Usually there is nothing left to end.
 */
async function clear(place) {
  const user = String(userOf(place))
  await new Deno.Command('/usr/bin/setpriv', {
    args: [`--reuid=${user}`, `--regid=${user}`, '--clear-groups', '--inh-caps=-all', '--no-new-privs',
      '--', '/bin/bash', '-c', 'kill -KILL -1'],
    clearEnv: true,
    cwd: '/',
    stdin: 'null',
    stdout: 'null',
    stderr: 'null',
  }).output()
}

async function run(request, place, signal) {
  const collector = new Collector(limits)
  const child = start(request.language, place)
  const watcher = watch(child, place)
  const began = performance.now()
  let reason = null
  const stop = (why) => {
    reason ??= why
    try {
      child.kill('SIGKILL')
    } catch {
      // It has ended by itself
    }
  }
  // The AI service gave up or went away: nobody waits for this program any more
  signal.addEventListener('abort', () => stop('cancelled'))
  let clock = setTimeout(() => stop('start'), limits.startSeconds * 1000)
  let programBegan = began

  let given = false
  const giveProgram = async () => {
    given = true
    const writer = child.stdin.getWriter()
    try {
      await writer.write(
        new TextEncoder().encode(JSON.stringify({ code: request.code, files: request.files }))
      )
      await writer.close()
    } catch {
      // The run ended before it had read everything
    }
  }

  // The program's own time starts when its packages are loaded. It can't put this off: the
  // line comes before the program does, and without it the first clock keeps running.
  let begun = false
  const beginProgram = () => {
    begun = true
    clearTimeout(clock)
    programBegan = performance.now()
    clock = setTimeout(() => stop('timeout'), request.seconds * 1000)
  }

  // Whatever the interpreter itself says is for the log, never for the answer: it can name
  // files of this image. A few lines are enough.
  let noise = ''
  const listen = (async () => {
    for await (const chunk of child.stderr.pipeThrough(new TextDecoderStream())) {
      if (noise.length < 2000) noise += chunk
    }
  })().catch(() => {})

  try {
    for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
      collector.push(chunk)
      if (collector.ready && !given) giveProgram()
      if (collector.begun && !begun) beginProgram()
      if (collector.over) stop('output')
    }
  } catch {
    // The pipe broke because the process was stopped
  }
  const ended = await child.status
  clearTimeout(clock)
  await watcher.end()
  // A process that the program left behind would keep the pipe open
  await clear(place)
  await Promise.race([listen, new Promise((resolve) => setTimeout(resolve, 500))])

  if (!reason && !collector.done) {
    // Killed by the kernel for its memory, or it took itself down
    reason = ended.signal === 'SIGKILL' || /out of memory|OOM/i.test(noise) ? 'memory' : 'crash'
  }
  const say = {
    start: 'The interpreter did not start in time. The server may be too busy.',
    timeout: `The program was stopped after ${request.seconds} seconds.`,
    memory: `The program needed more than ${limits.memoryMb} MB of memory and was stopped.`,
    output: `The program wrote more than ${limits.outputBytes / 1e6} MB of text and was stopped.`,
    crash: 'The program ended without a result.',
    cancelled: 'The run was cancelled.',
  }
  let error = reason ? say[reason] : collector.error
  // The interpreter noticed first. It still says where in the program that was.
  if (!reason && ranOutOfMemory(error)) {
    reason = 'memory'
    error = `${say.memory}\n${error}`
  }
  if (reason === 'crash' || reason === 'start') console.error(`run failed (${reason}): ${noise.trim()}`)
  return {
    status: reason ?? (error ? 'error' : 'ok'),
    stdout: collector.stdout,
    stderr: collector.stderr,
    error: error ?? null,
    files: collector.files,
    notes: collector.skipped,
    seconds: Math.round((performance.now() - programBegan) / 100) / 10,
    start_seconds: Math.round(((begun ? programBegan : performance.now()) - began) / 100) / 10,
  }
}

const json = (status, body) => Response.json(body, { status })

/**
 * The answer with its files, sent piece by piece. As one text, 20 MB of files would take several
 * times that in the memory of this process, which every run shares.
 */
function resultResponse({ files, ...result }) {
  const encoder = new TextEncoder()
  function* pieces() {
    yield `${JSON.stringify(result).slice(0, -1)},"files":[`
    for (const [index, { name, size, parts }] of files.entries()) {
      yield `${index ? ',' : ''}${JSON.stringify({ name, size }).slice(0, -1)},"base64":"`
      // Base64 holds nothing that JSON would escape, and `base64Bytes` checked every part
      yield* parts
      yield '"}'
    }
    yield ']}'
  }
  const all = pieces()
  const body = new ReadableStream({
    pull(controller) {
      const { value, done } = all.next()
      if (done) controller.close()
      else controller.enqueue(encoder.encode(value))
    },
  })
  return new Response(body, { headers: { 'Content-Type': 'application/json' } })
}

async function readBody(request) {
  const most = requestBytes(limits)
  const chunks = []
  let size = 0
  for await (const chunk of request.body ?? []) {
    size += chunk.length
    if (size > most) throw new RequestError(413, 'The request is too large')
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.length
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    throw new RequestError(400, 'The request is not JSON')
  }
}

async function answer(request) {
  const { pathname } = new URL(request.url)
  if (request.method === 'GET' && pathname === '/health') {
    return json(200, {
      version: VERSION,
      running: places.running,
      waiting: places.waiting,
      limits: {
        seconds: limits.seconds,
        memory_mb: limits.memoryMb,
        at_once: limits.atOnce,
        per_hour: limits.perHour,
        files: limits.files,
        file_bytes: limits.fileBytes,
      },
    })
  }
  if (request.method !== 'POST' || pathname !== '/run') return json(404, { error: 'Not found' })
  try {
    // Checked before it waits, so that a bad request takes no place
    const program = readRequest(await readBody(request), limits)
    const place = await places.enter()
    try {
      const result = await run(program, place, request.signal)
      console.log(
        `${program.language} ${result.status} ${result.seconds}s, ${result.files.length} files`
      )
      return resultResponse(result)
    } finally {
      places.leave(place)
    }
  } catch (error) {
    if (error instanceof RequestError) return json(error.status, { error: error.message })
    console.error(error)
    return json(500, { error: 'The program could not be run' })
  }
}

try {
  Deno.removeSync(SOCKET)
} catch (error) {
  if (!(error instanceof Deno.errors.NotFound)) throw error
}
// Requests carry no key: who can open this file may run programs. Two things keep that to the AI
// service of the same project, and both have to stay: the container has no network, and the
// folder of this file is shared with that service alone. tests/stack/code.sh checks them.
const server = Deno.serve({ path: SOCKET, onListen() {} }, answer)
// The AI service runs as this user (a fixed number shared with its image), so the socket is
// given to it, 0600. The programs this runner executes are put on users from userOf (20001 and
// up), so they cannot open it; and only the AI service has the folder it is in, read-only.
Deno.chmodSync(SOCKET, 0o600)
Deno.chownSync(SOCKET, AI_SERVICE_USER, AI_SERVICE_USER)
console.log(`code runner ${VERSION}: ready, ${limits.atOnce} at once`)
for (const name of ['SIGTERM', 'SIGINT']) {
  Deno.addSignalListener(name, () => {
    server.shutdown()
    setTimeout(() => Deno.exit(0), 1000)
  })
}
