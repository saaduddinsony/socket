/** Keeps secret keys and passwords out of what a read-only member is sent. */
import type { NextApiResponse } from 'next'

const SECRET_NAME =
  /(service_?(role_?)?key|service_?api_?key|jwt_?secret|secret|password|db_pass|private_key|connection_?string|encrypted)/i
const HIDDEN = ''

const isServiceKeyEntry = (value: Record<string, unknown>) =>
  [value.name, value.tags, value.type, value.id].some(
    (field) => typeof field === 'string' && /service|secret/i.test(field)
  )

/** A copy of `value` in which everything that looks like a secret is empty. */
export function redactSecrets<T>(value: T): T {
  if (Array.isArray(value)) return value.map((item) => redactSecrets(item)) as unknown as T
  if (value === null || typeof value !== 'object') return value

  const source = value as Record<string, unknown>
  const hidesKey = isServiceKeyEntry(source)
  const result: Record<string, unknown> = {}
  for (const [name, field] of Object.entries(source)) {
    if (
      typeof field === 'string' &&
      (SECRET_NAME.test(name) || (hidesKey && /^api_key/i.test(name)))
    ) {
      result[name] = HIDDEN
    } else {
      result[name] = redactSecrets(field)
    }
  }
  return result as T
}

/** From here on, what this response sends as JSON has its secrets removed. */
export function withoutSecrets(res: NextApiResponse): void {
  const send = res.json.bind(res)
  res.json = (body: unknown) => send(redactSecrets(body))
}
