// The limits of a run. Everything here is enforced from outside the program, by the
// supervisor or by the kernel: nothing trusts what a run says about itself.

/** A whole number from the environment, held between two bounds. */
export function wholeNumber(value, fallback, min, max) {
  const number = Number(value)
  if (value === undefined || value === '' || !Number.isInteger(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

export function readLimits(env = {}) {
  return {
    /** Runs at the same time. Each may use `memoryMb`, so a small server keeps this at 1. */
    atOnce: wholeNumber(env.CODE_RUNNER_AT_ONCE, 1, 1, 4),
    /** Runs that may wait for a place, and for how long */
    waiting: 8,
    waitSeconds: 60,
    perHour: wholeNumber(env.CODE_RUNNER_PER_HOUR, 200, 1, 10000),
    /** The longest a program may ask for. Starting Python is not counted, but has a limit too. */
    seconds: wholeNumber(env.CODE_RUNNER_SECONDS, 30, 1, 120),
    startSeconds: 45,
    /** What one run may hold in memory, the interpreter included */
    memoryMb: wholeNumber(env.CODE_RUNNER_MEMORY_MB, 640, 256, 4096),
    codeBytes: 200_000,
    outputBytes: 1_000_000,
    files: 20,
    fileBytes: 20_000_000,
  }
}

/** The largest request that can be allowed: files travel as base64 inside JSON. */
export const requestBytes = (limits) =>
  Math.ceil((limits.fileBytes * 4) / 3) + limits.codeBytes * 6 + 100_000

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i

/**
 * The name of a file, or null when it is not a plain one. No folders, nothing hidden, no
 * control characters: the name ends up in a path of the project's storage.
 */
export function fileName(value) {
  if (typeof value !== 'string' || value.length < 1 || value.length > 120) return null
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._()+,=@-]*$/u.test(value)) return null
  if (value.includes('..') || value.endsWith('.') || value.endsWith(' ')) return null
  return RESERVED.test(value) ? null : value
}

/** How many bytes a base64 text holds, or -1 when it is not base64. */
export function base64Bytes(text) {
  if (typeof text !== 'string' || text.length % 4 !== 0) return -1
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return -1
  const padding = text.endsWith('==') ? 2 : text.endsWith('=') ? 1 : 0
  return (text.length / 4) * 3 - padding
}

export class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

/** Checks a request and returns what a run is given. Unknown fields are dropped. */
export function readRequest(body, limits) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'The request must be a JSON object')
  }
  if (body.language !== 'python' && body.language !== 'javascript') {
    throw new RequestError(400, 'language must be python or javascript')
  }
  if (typeof body.code !== 'string' || !body.code.trim()) {
    throw new RequestError(400, 'code must be a text that is not empty')
  }
  if (new TextEncoder().encode(body.code).length > limits.codeBytes) {
    throw new RequestError(413, `The program is longer than ${limits.codeBytes / 1000} KB`)
  }
  const files = body.files ?? []
  if (!Array.isArray(files) || files.length > limits.files) {
    throw new RequestError(400, `At most ${limits.files} files`)
  }
  let bytes = 0
  const names = new Set()
  const checked = files.map((file) => {
    const name = fileName(file?.name)
    if (!name) throw new RequestError(400, 'A file name must be plain: no folders, no odd characters')
    if (names.has(name)) throw new RequestError(400, `Two files are called ${name}`)
    names.add(name)
    const size = base64Bytes(file.base64)
    if (size < 0) throw new RequestError(400, `${name} is not base64`)
    bytes += size
    return { name, base64: file.base64 }
  })
  if (bytes > limits.fileBytes) {
    throw new RequestError(413, `The files are larger than ${limits.fileBytes / 1e6} MB together`)
  }
  return {
    language: body.language,
    code: body.code,
    files: checked,
    seconds: wholeNumber(body.timeout, limits.seconds, 1, limits.seconds),
  }
}
