/**
 * What a read-only member is not sent inside an answer that they may otherwise read. A developer
 * reads along like one on a project that shares its database with Socket, see access-rules.ts.
 */
import type { NextApiRequest } from 'next'

import { requestRole } from './request'
import { atLeast, ROLE } from './roles'

/** Stands where a text was left out, so that nobody takes the gap for the text itself */
export const WITHHELD = 'Hidden for your role'

/** Whether whoever asks may see rows, keys and the text of SQL of the project they ask about. */
export const seesData = (req: NextApiRequest) => atLeast(requestRole(req), ROLE.DEVELOPER)

type Trigger = { function_schema?: string; function_name?: string; function_args?: string[] }

const METHOD = /^(GET|POST|PUT|PATCH|DELETE)$/

/**
 * The arguments of a trigger are free text that can carry a literal secret, and a database
 * webhook keeps its address and headers among them. They are blanked, except a webhook's HTTP
 * method. The trigger's WHEN condition is left as it is: it is a boolean expression over the
 * row, the same kind of schema definition as a policy's USING clause, a check constraint or a
 * view's body, all of which a read-only member sees; it holds no credential, and blanking it
 * alone would not match those.
 */
export function withoutArguments<T extends Trigger>(triggers: T[]): T[] {
  if (!Array.isArray(triggers)) return triggers
  return triggers.map((trigger) => {
    const isWebhook =
      trigger.function_schema === 'supabase_functions' && trigger.function_name === 'http_request'
    return {
      ...trigger,
      function_args: trigger.function_args?.map((argument, index) =>
        isWebhook && index === 1 && METHOD.test(argument) ? argument : WITHHELD
      ),
    }
  })
}

/** Lists of saved queries come without the SQL. The SQL Editor asks for a query when it is opened. */
export const withoutSql = <T extends { content: unknown }>(queries: T[]): T[] =>
  Array.isArray(queries) ? queries.map(({ content: _, ...query }) => query as T) : queries
