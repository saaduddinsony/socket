// JSON whose numbers stay as they were written. JavaScript keeps about 16 digits of a number,
// and a bigint, a numeric or a number inside a jsonb value can have more.

import type { NextApiRequest } from 'next'

import { ContractInputError } from './caller'

type Reviver = (key: string, value: unknown, context: { source?: string }) => unknown
const parse = JSON.parse as (text: string, reviver: Reviver) => unknown
const raw = (JSON as unknown as { rawJSON: (text: string) => unknown }).rawJSON

const changes = (value: unknown, source?: string): source is string =>
  typeof value === 'number' && source !== undefined && String(value) !== source

/** What JavaScript would change is kept as the text it came as, and JSON.stringify writes it back that way */
export const parseExact = (text: string) =>
  parse(text, (_, value, { source }) => (changes(value, source) ? raw(source) : value))

/** The same for values that are used and not written back: such a number becomes a string */
export const parseForUse = (text: string) =>
  parse(text, (_, value, { source }) => (changes(value, source) ? source : value))

const MOST = 8 * 1024 * 1024

/** The body of a request, for a route whose own body parser is off */
export async function exactBody(req: NextApiRequest): Promise<Record<string, unknown>> {
  const pieces: Buffer[] = []
  let size = 0
  for await (const piece of req) {
    const bytes = Buffer.from(piece as Uint8Array)
    size += bytes.length
    if (size > MOST) throw new ContractInputError('Send at most 8 MB at a time')
    pieces.push(bytes)
  }
  try {
    const body = parseExact(Buffer.concat(pieces).toString('utf8') || '{}')
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      return body as Record<string, unknown>
    }
  } catch {
    // Said below
  }
  throw new ContractInputError('The body is not a JSON object')
}
