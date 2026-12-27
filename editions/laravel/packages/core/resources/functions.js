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

// The first line says what the request is. All after it is the body.
const input = Deno.stdin.readable.getReader()
let head = new Uint8Array(0)
let end = -1
while (end < 0) {
  const { value, done } = await input.read()
  if (done) Deno.exit(1)
  const joined = new Uint8Array(head.length + value.length)
  joined.set(head)
  joined.set(value, head.length)
  head = joined
  end = head.indexOf(10)
}
const about = JSON.parse(new TextDecoder().decode(head.subarray(0, end)))
const rest = head.subarray(end + 1)
const body = about.hasBody
  ? new ReadableStream({
      start: (controller) => void (rest.length > 0 && controller.enqueue(rest)),
      async pull(controller) {
        const { value, done } = await input.read()
        if (done) controller.close()
        else controller.enqueue(value)
      },
    })
  : null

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
