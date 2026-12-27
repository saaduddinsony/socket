// Whether the services of a project answer, asked of each service itself.

import { getPoolerStatus } from '../pooler'
import { currentStack, projectContainerHost } from '../project-stack'
import { executeQuery } from '../query'

/** The names Supabase's management API uses. */
export const SERVICES = [
  'auth',
  'db',
  'db_postgres_user',
  'pg_bouncer',
  'pooler',
  'realtime',
  'rest',
  'storage',
] as const
export type ServiceName = (typeof SERVICES)[number]

const TIMEOUT_MS = 5_000

/** Where a service listens inside the server, and an address that needs no key. */
function addressOf(name: ServiceName): string | undefined {
  const { kind, ref } = currentStack()
  const host = (role: 'auth' | 'rest' | 'storage') =>
    kind === 'default' ? role : projectContainerHost(ref, role)
  switch (name) {
    case 'auth':
      return `http://${host('auth')}:9999/health`
    case 'rest':
      return `http://${host('rest')}:3000/`
    case 'storage':
      return `http://${host('storage')}:5000/status`
    case 'realtime':
      // One Realtime serves every project
      return `http://realtime:4000/`
  }
}

async function problemOf(name: ServiceName): Promise<string | null> {
  if (name === 'db' || name === 'db_postgres_user') {
    const { error } = await executeQuery({
      query: 'select 1',
      readOnly: name === 'db',
    })
    return error ? 'The database does not answer' : null
  }
  if (name === 'pooler' || name === 'pg_bouncer') {
    const pooler = await getPoolerStatus()
    if (!pooler.enabled) return 'The pooler is turned off'
    return pooler.state === 'running' ? null : `The pooler is ${pooler.state}`
  }
  const response = await fetch(addressOf(name)!, {
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  await response.body?.cancel()
  // Some answer "not found" or "forbidden" to a request without a key, and that is an answer
  return response.status < 500 ? null : `The service answered ${response.status}`
}

export async function serviceHealth(name: ServiceName) {
  const problem = await problemOf(name).catch(() => 'The service does not answer')
  return {
    name,
    healthy: problem === null,
    status: problem === null ? 'ACTIVE_HEALTHY' : 'UNHEALTHY',
    ...(problem ? { error: problem } : {}),
  }
}
