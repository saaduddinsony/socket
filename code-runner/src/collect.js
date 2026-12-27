// Reads what a run writes, one JSON object to a line, and believes none of it: a program
// can write to the same pipe as the script around it. So the worst it can do here is to
// lie about its own output, within the limits.

import { base64Bytes, fileName } from './limits.js'

const encoder = new TextEncoder()

export class Collector {
  constructor(limits) {
    this.limits = limits
    this.stdout = ''
    this.stderr = ''
    this.files = []
    this.error = null
    this.ready = false
    this.begun = false
    this.done = false
    /** Set when the run has to be stopped: 'output' */
    this.over = null
    this.textBytes = 0
    this.fileBytes = 0
    this.skipped = []
    this.rest = ''
    this.received = 0
    // Every byte may take six characters in JSON, and a file grows by a third
    this.most = limits.outputBytes * 7 + Math.ceil(limits.fileBytes * 1.4) + 100_000
  }

  /** @param {string} chunk */
  push(chunk) {
    if (this.over) return
    this.received += chunk.length
    if (this.received > this.most) {
      this.over = 'output'
      return
    }
    const lines = (this.rest + chunk).split('\n')
    this.rest = lines.pop()
    for (const line of lines) {
      if (this.over) return
      this.#line(line)
    }
  }

  #line(line) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return
    }
    if (!event || typeof event !== 'object') return
    if (event.t === 'ready') this.ready = true
    if (event.t === 'begin') this.begun = true
    if (event.t === 'out') this.#text('stdout', event.d)
    if (event.t === 'err') this.#text('stderr', event.d)
    if (event.t === 'file') this.#file(event)
    if (event.t === 'skip' && typeof event.why === 'string' && this.skipped.length < 20) {
      this.skipped.push(event.why.slice(0, 200))
    }
    if (event.t === 'done') {
      this.done = true
      if (typeof event.error === 'string') this.error = event.error.slice(0, 20_000)
    }
  }

  #text(stream, text) {
    if (typeof text !== 'string') return
    const room = this.limits.outputBytes - this.textBytes
    const bytes = encoder.encode(text)
    this.textBytes += bytes.length
    if (bytes.length <= room) {
      this[stream] += text
      return
    }
    this[stream] += new TextDecoder().decode(bytes.subarray(0, Math.max(0, room)))
    this.over = 'output'
  }

  #file(event) {
    const name = fileName(event.name)
    const size = base64Bytes(event.base64)
    if (!name || size < 0) return
    if (this.files.length >= this.limits.files) return
    if (this.files.some((file) => file.name === name)) return
    if (this.fileBytes + size > this.limits.fileBytes) {
      this.skipped.push(`${name} is too large to keep`)
      return
    }
    this.fileBytes += size
    this.files.push({ name, size, base64: event.base64 })
  }
}
