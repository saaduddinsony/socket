// Reads what a run writes, one JSON object to a line, and believes none of it: a program
// can write to the same pipe as the script around it. So the worst it can do here is to
// lie about its own output, within the limits.
//
// A file arrives in parts: `file` with its name and size, `part` with base64, `end`. Parts that
// belong to an accepted file count towards the limit for files. Everything else that arrives,
// text and nonsense alike, has a limit of its own, so a large file never uses up the room for
// text, and the other way round.

import { base64Bytes, fileName } from './limits.js'

const encoder = new TextEncoder()
const MAX_NOTES = 20
/** Longer than any line that run.js sends for a part of a file */
const PART_LINE = 600_000

export class Collector {
  constructor(limits) {
    this.limits = limits
    this.stdout = ''
    this.stderr = ''
    /** Finished files. `parts` are pieces of one base64 text. */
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
    /** The file that is arriving now */
    this.open = null
    this.names = new Set()
    // The start of a line whose end has not arrived
    this.rest = []
    this.restLength = 0
    this.other = 0
    // Every byte of text may take six characters in JSON
    this.mostOther = limits.outputBytes * 7 + 100_000
  }

  /** @param {string} chunk */
  push(chunk) {
    let from = 0
    for (let end = chunk.indexOf('\n'); end >= 0 && !this.over; end = chunk.indexOf('\n', from)) {
      this.rest.push(chunk.slice(from, end))
      const line = this.rest.join('')
      this.rest = []
      this.restLength = 0
      from = end + 1
      if (!this.#line(line)) this.#count(line.length + 1)
    }
    if (this.over) return
    this.rest.push(chunk.slice(from))
    this.restLength += chunk.length - from
    // What it is shows only at its end: it may be a part of a file
    if (this.other + this.restLength > this.mostOther + PART_LINE) this.over = 'output'
  }

  #count(length) {
    this.other += length
    if (this.other > this.mostOther) this.over = 'output'
  }

  /** @returns {boolean} whether the line was a part of an accepted file, which is counted there */
  #line(line) {
    let event
    try {
      event = JSON.parse(line)
    } catch {
      return false
    }
    if (!event || typeof event !== 'object') return false
    if (event.t === 'part') return this.#part(event.d)
    if (event.t === 'ready') this.ready = true
    if (event.t === 'begin') this.begun = true
    if (event.t === 'out') this.#text('stdout', event.d)
    if (event.t === 'err') this.#text('stderr', event.d)
    if (event.t === 'file') this.#file(event)
    if (event.t === 'end') this.#end()
    if (event.t === 'skip' && typeof event.why === 'string') this.#note(event.why)
    if (event.t === 'done') {
      this.done = true
      if (typeof event.error === 'string') this.error = event.error.slice(0, 20_000)
    }
    return false
  }

  #note(why) {
    if (this.skipped.length < MAX_NOTES) this.skipped.push(why.slice(0, 200))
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

  #file({ name: given, size }) {
    this.open = null
    const name = fileName(given)
    if (!name) {
      this.#note('A file was left out because of its name. Use letters, digits and - _ . only')
      return
    }
    if (!Number.isSafeInteger(size) || size < 0) return
    if (this.names.has(name) || this.names.size >= this.limits.files) return
    if (this.fileBytes + size > this.limits.fileBytes) {
      this.#note(tooLarge(name, size, this.limits.fileBytes))
      return
    }
    this.names.add(name)
    this.open = { name, size, got: 0, parts: [], ended: false }
  }

  #part(base64) {
    const file = this.open
    if (!file || file.ended) return false
    const bytes = base64Bytes(base64)
    // The pieces are put together as text, so only the last one may be padded
    if (bytes <= 0 || file.got + bytes > file.size) {
      this.open = null
      this.#note(`${file.name} did not arrive whole and was left out`)
      return false
    }
    file.ended = base64.endsWith('=')
    file.got += bytes
    file.parts.push(base64)
    // Held against the limit as it arrives, also when the file never ends
    this.fileBytes += bytes
    return true
  }

  #end() {
    const file = this.open
    this.open = null
    if (!file) return
    if (file.got !== file.size) {
      this.#note(`${file.name} did not arrive whole and was left out`)
      return
    }
    this.files.push({ name: file.name, size: file.size, parts: file.parts })
  }
}

const mb = (bytes) => `${Math.ceil(bytes / 100_000) / 10} MB`

/** Said by the run, which knows it first, and by the supervisor, which does not rely on it. */
export const tooLarge = (name, size, most) =>
  `${name} (${mb(size)}) was left out: the files of a run may be ${mb(most)} together`

/** Whether an uncaught error of Python or JavaScript says that there was no more memory. */
export function ranOutOfMemory(error) {
  return /^(?:[\w.]+\.)?_?(?:Array)?MemoryError\b|^RangeError: (?:Array buffer allocation failed|WebAssembly\.Memory)/m.test(
    error ?? ''
  )
}
