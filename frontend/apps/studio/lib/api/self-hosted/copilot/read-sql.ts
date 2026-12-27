// The one place where Project Copilot reads rows: one SELECT, as a login that has a right to the
// tables it names and to no column that holds a secret. See read-scope.ts.

import { CopilotError } from './copilot-error'
import { type LeftOut, readWithoutSecrets } from './read-scope'

const MAX_SQL = 10_000
export const MAX_ROWS = 50

const refuse = (message: string) => new CopilotError(400, 'refused', message)

export async function readRows(
  sql: unknown
): Promise<{ rows: Record<string, unknown>[]; leftOut: LeftOut[] }> {
  if (typeof sql !== 'string' || !sql.trim()) throw refuse('Send one SELECT statement in "sql".')
  if (sql.length > MAX_SQL) throw refuse('This query is too long.')
  const query = sql.trim().replace(/;\s*$/, '')
  if (!/^\s*(select|with|values|table)\b/i.test(query)) {
    throw refuse('Only a SELECT can be read. For a change use propose_change.')
  }
  return readWithoutSecrets(query, MAX_ROWS + 1)
}
