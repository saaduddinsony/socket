// Runs one call of a server function in Deno. Socket starts it with the function's address,
// sends the request on the standard input and reads the answer from the standard output.

const output = Deno.stdout
const write = async (bytes) => {
  for (let at = 0; at < bytes.length; ) at += await output.write(bytes.subarray(at))
}
const text = new TextEncoder()
for (const name of ['DENO_DIR', 'DENO_NO_UPDATE_CHECK', 'NO_COLOR']) Deno.env.delete(name)

// What a function prints is for its logs
const plain = (value) => (typeof value === 'string' ? value : value instanceof Error ? (value.stack ?? String(value)) : Deno.inspect(value))
const note = (level) => (...parts) => Deno.stderr.writeSync(text.encode(`\x1e${JSON.stringify({ level, message: parts.map(plain).join(' ') })}\n`))
Object.assign(console, { log: note('info'), info: note('info'), debug: note('debug'), warn: note('warning'), error: note('error') })

let handler = null
const taken = Promise.withResolvers()
const serve = (first, second) => {
  handler = typeof first === 'function' ? first : typeof second === 'function' ? second : first?.handler
  taken.resolve()
  return { addr: { transport: 'tcp', hostname: '127.0.0.1', port: 0 }, finished: new Promise(() => {}), shutdown: async () => {}, ref() {}, unref() {} }
}
Object.defineProperty(Deno, 'serve', { value: serve, configurable: true, writable: true })

const later = []
globalThis.EdgeRuntime = { waitUntil: (work) => void later.push(Promise.resolve(work).catch((error) => console.error(error))) }
globalThis.addEventListener('unhandledrejection', (event) => {
  event.preventDefault()
  console.error(event.reason)
})

// The first line says what the request is. After it comes the body, and then what Socket answers to the function's own asks.
const input = Deno.stdin.readable.getReader()
let head = new Uint8Array(0)
let end = -1
const joined = (one, two) => {
  const both = new Uint8Array(one.length + two.length)
  both.set(one)
  both.set(two, one.length)
  return both
}
while (end < 0) {
  const { value, done } = await input.read()
  if (done) Deno.exit(1)
  head = joined(head, value)
  end = head.indexOf(10)
}
const about = JSON.parse(new TextDecoder().decode(head.subarray(0, end)))
let left = about.length
const asks = new Map()
let line = new Uint8Array(0)
let feed = null
const body = about.hasBody ? new ReadableStream({ start: (controller) => void (feed = controller) }) : null
if (left === 0) feed?.close()
const take = (bytes) => {
  if (left > 0) {
    const part = bytes.subarray(0, left)
    left -= part.length
    feed?.enqueue(part.slice())
    if (left === 0) feed?.close()
    bytes = bytes.subarray(part.length)
  }
  for (let at = bytes.indexOf(10); at >= 0; at = bytes.indexOf(10)) {
    const said = JSON.parse(new TextDecoder().decode(joined(line, bytes.subarray(0, at))))
    line = new Uint8Array(0)
    bytes = bytes.subarray(at + 1)
    asks.get(said.ask)?.(said)
    asks.delete(said.ask)
  }
  if (bytes.length > 0) line = joined(line, bytes)
}
take(head.subarray(end + 1))
if (left > 0 || about.home)
  (async () => {
    for (;;) {
      const { value, done } = await input.read()
      if (done) break
      take(value)
    }
    if (left > 0) feed?.error(new Error('The request did not arrive whole'))
  })()

// The project may be at an address inside, where a function cannot go. Socket makes such a call for it.
if (about.home) {
  const own = new URL(about.home).origin
  const outside = globalThis.fetch
  let count = 0
  const base64 = (bytes) => {
    let made = ''
    for (let at = 0; at < bytes.length; at += 32768) made += String.fromCharCode(...bytes.subarray(at, at + 32768))
    return btoa(made)
  }
  const ask = async (request, hops) => {
    if (new URL(request.url).origin !== own) return outside(request)
    request.signal?.throwIfAborted()
    const sent = request.body ? new Uint8Array(await request.arrayBuffer()) : null
    const id = ++count
    const { promise, resolve, reject } = Promise.withResolvers()
    asks.set(id, resolve)
    request.signal?.addEventListener('abort', () => reject(request.signal.reason), { once: true })
    const bytes = text.encode(`\x1e${JSON.stringify({ ask: id, url: request.url, method: request.method, headers: Object.fromEntries(request.headers), ...(sent ? { body: base64(sent) } : {}) })}\n`)
    for (let at = 0; at < bytes.length; ) at += Deno.stderr.writeSync(bytes.subarray(at))
    const said = await promise
    if (said.error) throw new TypeError(`fetch failed: ${said.error}`)
    if ([301, 302, 303, 307, 308].includes(said.status) && said.headers.location && request.redirect !== 'manual') {
      if (request.redirect === 'error' || hops >= 20) throw new TypeError('fetch failed: redirected')
      const to = new URL(said.headers.location, request.url)
      const again = said.status === 303 || (said.status < 303 && request.method === 'POST')
      const headers = new Headers(request.headers)
      if (to.origin !== own) for (const name of ['authorization', 'cookie', 'apikey']) headers.delete(name)
      return ask(new Request(to, { method: again && request.method !== 'HEAD' ? 'GET' : request.method, headers, ...(sent && !again ? { body: sent } : {}), signal: request.signal }), hops + 1)
    }
    const answer = new Response([101, 204, 205, 304].includes(said.status) || request.method === 'HEAD' ? null : Uint8Array.from(atob(said.body), (letter) => letter.charCodeAt(0)), { status: said.status, headers: said.headers })
    Object.defineProperty(answer, 'url', { value: request.url })
    return answer
  }
  globalThis.fetch = async (input, init) => ask(new Request(input, init), 0)
}

let answer
try {
  const module = await import(Deno.args[0])
  if (!handler && typeof module.default === 'function') handler = module.default
  if (!handler && typeof module.default?.fetch === 'function') handler = module.default.fetch
  if (!handler) await Promise.race([taken.promise, new Promise((resolve) => setTimeout(resolve, 2000))])
  if (!handler) throw new Error('The function never called Deno.serve()')
  const request = new Request(about.url, { method: about.method, headers: about.headers, ...(body && !['GET', 'HEAD'].includes(about.method) ? { body, duplex: 'half' } : {}) })
  answer = await handler(request, { remoteAddr: { transport: 'tcp', hostname: '127.0.0.1', port: 0 } })
  if (!(answer instanceof Response)) throw new TypeError('The function did not answer with a Response')
} catch (error) {
  console.error(error)
  answer = Response.json({ code: 'WORKER_ERROR', message: 'Function exited due to an error (please check logs)' }, { status: 500 })
}

await write(text.encode(JSON.stringify({ status: answer.status, headers: [...answer.headers] }) + '\n'))
if (answer.body) for await (const chunk of answer.body) await write(chunk)
output.close()
await Promise.all(later)
Deno.exit(0)
