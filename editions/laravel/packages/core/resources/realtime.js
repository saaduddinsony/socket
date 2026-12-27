// Realtime for supabase-js on a server that keeps no WebSocket open.
//
//   import { SocketTransport } from 'https://your-site/realtime/v1/client.js'
//   createClient(url, key, { realtime: { transport: SocketTransport } })
//
// or, without changing the app: <script type="module" src="https://your-site/realtime/v1/client.js?install"></script>
//
// It asks the server for news every second or so. Where the server does run a WebSocket, it uses that.

const Native = globalThis.WebSocket
const known = new Map()

const toBase64 = (buffer) => {
  let text = ''
  for (const byte of new Uint8Array(buffer)) text += String.fromCharCode(byte)
  return btoa(text)
}
const fromBase64 = (text) => Uint8Array.from(atob(text), (letter) => letter.charCodeAt(0)).buffer

/** What the server can do is asked once in five minutes */
function ask(base) {
  const found = known.get(base)
  if (found && found.until > Date.now()) return found.answer
  const answer = fetch(`${base}/info`).then((response) => (response.ok ? response.json() : {})).catch(() => ({}))
  known.set(base, { answer, until: Date.now() + 300_000 })
  return answer
}

export class SocketTransport {
  static CONNECTING = 0
  static OPEN = 1
  static CLOSING = 2
  static CLOSED = 3
  CONNECTING = 0
  OPEN = 1
  CLOSING = 2
  CLOSED = 3

  binaryType = 'arraybuffer'
  bufferedAmount = 0
  extensions = ''
  protocol = ''
  onopen = null
  onmessage = null
  onerror = null
  onclose = null

  #state = 0
  #listeners = {}
  #native = null
  #session = null
  #queue = []
  #busy = false
  #timer = null
  #every = 1000
  #quiet = 0
  #address
  #over = false

  constructor(address, protocols) {
    this.url = String(address)
    const url = new URL(this.url)
    url.protocol = url.protocol === 'ws:' || url.protocol === 'http:' ? 'http:' : 'https:'
    url.pathname = url.pathname.replace(/\/websocket$/, '')
    const base = url.origin + url.pathname
    url.pathname += '/poll'
    this.#address = url.toString()
    ask(base).then((info) => {
      if (this.#state !== 0) return
      if (info.websocket && Native) this.#hand(protocols, base)
      else this.#turn()
    })
  }

  get readyState() {
    return this.#native ? this.#native.readyState : this.#state
  }

  /** The server has a WebSocket after all */
  #hand(protocols, base) {
    const native = new Native(this.url, protocols)
    this.#native = native
    native.binaryType = this.binaryType
    let opened = false
    for (const type of ['open', 'message', 'error', 'close']) {
      native.addEventListener(type, (event) => {
        if (this.#native !== native) return
        if (type === 'open') opened = true
        if (!opened && (type === 'error' || type === 'close') && !this.#over) {
          // Something between here and the server does not pass WebSockets on. Asking still works.
          this.#native = null
          known.set(base, { answer: Promise.resolve({}), until: Date.now() + 300_000 })
          this.#turn()
          return
        }
        this.#tell(type, event)
      })
    }
  }

  #tell(type, event) {
    const handler = this[`on${type}`]
    if (typeof handler === 'function') handler.call(this, event)
    for (const listener of [...(this.#listeners[type] ?? [])]) listener.call(this, event)
  }

  addEventListener(type, listener) {
    ;(this.#listeners[type] ??= []).push(listener)
  }

  removeEventListener(type, listener) {
    this.#listeners[type] = (this.#listeners[type] ?? []).filter((one) => one !== listener)
  }

  send(data) {
    if (this.#native) return this.#native.send(data)
    if (this.#state !== 1) throw new Error('The connection is not open')
    if (typeof data === 'string') this.#queue.push(data)
    else this.#queue.push({ b: toBase64(ArrayBuffer.isView(data) ? data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) : data) })
    this.#quiet = 0
    // Messages sent in the same moment travel together
    this.#later(0)
  }

  close(code = 1000, reason = '') {
    this.#over = true
    if (this.#native) return this.#native.close(code, reason)
    if (this.#state >= 2) return
    const session = this.#session
    this.#end(code, reason)
    if (session) this.#post({ session, send: this.#queue.splice(0), close: true }, true).catch(() => {})
  }

  #end(code, reason, error) {
    clearTimeout(this.#timer)
    this.#state = 3
    this.#session = null
    if (error) this.#tell('error', { type: 'error', message: reason, error })
    setTimeout(() => this.#tell('close', { type: 'close', code, reason, wasClean: code === 1000 }), 0)
  }

  #later(ms) {
    if (this.#busy) return
    clearTimeout(this.#timer)
    this.#timer = setTimeout(() => this.#turn(), ms)
    this.#timer?.unref?.()
  }

  async #post(body, keepalive = false) {
    const response = await fetch(this.#address, {
      method: 'POST',
      // A plain content type spares the browser a question before every request
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify(body),
      keepalive,
    })
    if (!response.ok) throw Object.assign(new Error(`The server answered ${response.status}`), { status: response.status })
    return response.json()
  }

  async #turn() {
    if (this.#busy || this.#state >= 2) return
    this.#busy = true
    const send = this.#queue.splice(0, 200)
    let failed = null
    for (let attempt = 0; ; attempt++) {
      try {
        const answer = await this.#post(this.#session ? { session: this.#session, send } : { send })
        if (this.#state >= 2) return
        this.#every = answer.every ?? this.#every
        this.#session = answer.session
        if (this.#state === 0) {
          this.#state = 1
          this.#tell('open', { type: 'open' })
        }
        this.#quiet = answer.messages.length > 0 ? 0 : this.#quiet + 1
        for (const message of answer.messages) {
          this.#tell('message', { type: 'message', data: typeof message === 'string' ? message : fromBase64(message.b) })
        }
        break
      } catch (error) {
        // A request that was refused is over. One that was lost on the way is only tried
        // again when it carried nothing, so that no message arrives twice.
        if (error.status || send.length > 0 || attempt === 2 || this.#state !== 1) {
          failed = error
          break
        }
        await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)))
      }
    }
    this.#busy = false
    if (this.#state >= 2) return
    if (failed) return this.#end(1006, failed.message, failed)
    const hidden = globalThis.document?.visibilityState === 'hidden'
    // After a quiet minute it asks less often, and in a hidden tab much less
    const pause = hidden ? Math.max(15_000, this.#every) : this.#quiet > 60 ? this.#every * 3 : this.#every
    this.#later(this.#queue.length > 0 ? 0 : pause)
  }
}

/** Uses the transport for this server's Realtime, and the browser's own WebSocket for all else */
export function install() {
  if (!Native || globalThis.WebSocket?.socketInstalled) return
  const Both = new Proxy(Native, {
    construct(target, [address, protocols]) {
      return /\/realtime\/v1\/websocket(\?|$)/.test(String(address)) ? new SocketTransport(address, protocols) : new target(address, protocols)
    },
    get(target, name) {
      return name === 'socketInstalled' ? true : Reflect.get(target, name)
    },
  })
  globalThis.WebSocket = Both
}

if (new URL(import.meta.url).searchParams.has('install')) install()
