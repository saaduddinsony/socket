// Who is calling the Socket contract routes, and for which project.
//
// These routes are reached without the dashboard login, so each one checks the
// project's own keys: the anon key for what any client may read, the service key
// for the admin API.

import type { NextApiRequest, NextApiResponse } from 'next'

import apiWrapper from '../../apiWrapper'
import { currentStack, firstKeyRole, type ProjectStack } from '../project-stack'

export type ContractCaller = 'service' | 'anon'

export function keyOfRequest(req: NextApiRequest): string | null {
  const authorization = req.headers.authorization
  const bearer = /^Bearer\s+(.+)$/i.exec(typeof authorization === 'string' ? authorization : '')
  const apikey = req.headers.apikey
  // The service key in either place is enough. A client library sends the anon key
  // as `apikey` and the stronger key, when it has one, as the bearer token.
  return bearer?.[1].trim() || (typeof apikey === 'string' ? apikey.trim() : null) || null
}

export function callerOfKeys(
  keys: (string | null | undefined)[],
  stack: Pick<ProjectStack, 'anonKey' | 'serviceKey' | 'otherKeys'>
): ContractCaller | null {
  return firstKeyRole(stack, keys)
}

export function contractCaller(req: NextApiRequest): ContractCaller | null {
  const apikey = typeof req.headers.apikey === 'string' ? req.headers.apikey.trim() : null
  return callerOfKeys([keyOfRequest(req), apikey], currentStack())
}

export function fail(res: NextApiResponse, status: number, message: string, code?: string) {
  // Clients read `message`, and Studio's own pages read `error.message`
  return res.status(status).json({ message, error: { message, ...(code ? { code } : {}) } })
}

type Handler = (req: NextApiRequest, res: NextApiResponse) => Promise<unknown>

/**
 * Wraps a contract route: answers browser preflight requests, resolves the project,
 * checks the key and the method, and turns a thrown error into a JSON answer.
 */
export function contractRoute(
  { needs, methods }: { needs: ContractCaller; methods: string[] },
  handler: Handler
) {
  return (req: NextApiRequest, res: NextApiResponse) => {
    res.setHeader('Access-Control-Allow-Origin', '*')
    res.setHeader('Access-Control-Allow-Headers', 'authorization, apikey, content-type, x-client-info')
    res.setHeader('Access-Control-Allow-Methods', [...methods, 'OPTIONS'].join(', '))
    res.setHeader('Cache-Control', 'no-store')
    if (req.method === 'OPTIONS') return res.status(204).end()

    return apiWrapper(req, res, async () => {
      const ref = typeof req.query.ref === 'string' ? req.query.ref : 'default'
      // A project that shares the default database has no API of its own to describe
      if (ref !== 'default' && currentStack().kind !== 'stack') {
        return fail(res, 404, `There is no project "${ref}" with its own API here`)
      }

      const caller = contractCaller(req)
      if (!caller) return fail(res, 401, 'Send a key of this project as "apikey"', 'no_key')
      if (needs === 'service' && caller !== 'service') {
        return fail(res, 403, 'The admin API needs the service key', 'service_key_required')
      }
      if (!methods.includes(req.method ?? '')) {
        res.setHeader('Allow', methods)
        return fail(res, 405, `Method ${req.method} Not Allowed`)
      }

      try {
        await handler(req, res)
      } catch (error) {
        if (res.headersSent) return void res.end()
        if (error instanceof ContractAccessError) {
          return fail(res, error.status, error.message, error.code)
        }
        const known = error as { name?: string; message?: string; code?: string }
        const status =
          known?.name === 'BundleError' || known?.name === 'ContractInputError'
            ? 400
            : ['PgToolError', 'PgMetaDatabaseError', 'BundleConflictError'].includes(known?.name ?? '')
              ? 422
              : 500
        const message =
          known?.name === 'PgToolError' ? databaseMessage(known.message) : known?.message
        return fail(res, status, message || 'The request failed', known?.code)
      }
    })
  }
}

/** What the database said went wrong, without the notices that came before it */
export function databaseMessage(output: string | undefined): string {
  const lines = (output ?? '')
    .split('\n')
    .map((line) => line.replace(/^psql:<stdin>:\d+: /, ''))
    .filter((line) => line.trim() && !/^(NOTICE|WARNING|INFO|DEBUG):/.test(line))
  const first = lines.findIndex((line) => /^(ERROR|FATAL):/.test(line))
  return (first === -1 ? lines : lines.slice(first)).join('\n').replace(/^ERROR:\s*/, '')
}

/** An access token that came beside the key of the project, and does not fit */
export class ContractAccessError extends Error {
  readonly code: string
  constructor(
    readonly status: 401 | 403,
    message: string
  ) {
    super(message)
    this.name = 'ContractAccessError'
    this.code = status === 401 ? 'unauthorized' : 'forbidden'
  }
}

export class ContractInputError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContractInputError'
  }
}
