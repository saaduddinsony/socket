import type { IncomingHttpHeaders } from 'node:http'

/** The files of a server function come in one request, up to 4 MB of them. */
const MAX_BYTES = 6 * 1024 * 1024

export class BodyError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
    this.name = 'BodyError'
  }
}

/**
 * Reads the body of a request the way Next.js does, except that an upload stays the bytes that
 * were sent: files are cut out of it, and text would not say any more what they were.
 */
export async function readManagementBody(
  req: AsyncIterable<Buffer | string> & { headers: IncomingHttpHeaders },
  limit = MAX_BYTES
): Promise<unknown> {
  const tooLarge = () =>
    new BodyError(413, `The request is larger than ${Math.floor(limit / 1024 / 1024)} MB`)
  if (Number(req.headers['content-length']) > limit) throw tooLarge()
  const parts: Buffer[] = []
  let size = 0
  for await (const part of req) {
    const bytes = Buffer.from(part as Buffer)
    size += bytes.length
    if (size > limit) throw tooLarge()
    parts.push(bytes)
  }
  const body = Buffer.concat(parts)
  const type = (req.headers['content-type'] ?? 'text/plain').split(';')[0].trim().toLowerCase()
  if (type === 'multipart/form-data') return body
  const text = body.toString('utf8')
  if (type === 'application/json' || type === 'application/ld+json') {
    if (!text) return {}
    try {
      return JSON.parse(text)
    } catch {
      throw new BodyError(400, 'Invalid JSON')
    }
  }
  if (type === 'application/x-www-form-urlencoded') {
    return Object.fromEntries(new URLSearchParams(text))
  }
  return text
}
