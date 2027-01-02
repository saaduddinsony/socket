// What an organization may use, and whether it is suspended.
//
// Nothing here is limited unless somebody sets it. Limits are set through the operator API
// (operator/api.ts), by a program that runs beside Socket, and kept in the default database.

import { ProvisionerError, runWithDefaultStack } from './project-stack'
import { executeQuery, type QueryOptions } from './query'
import { SERVER_LOGIN_ID } from './team/roles'

export type OrganizationLimits = {
  /** Projects and branches with a stack of their own */
  projects: number | null
  /** People, and invitations that are still open */
  members: number | null
  /** The size of each project's database. A larger one takes no new data until it is smaller. */
  databaseMb: number | null
  /** Processor cores that each container of a project may use at most */
  cpus: number | null
  /** What each project's database may use. Each of its other services may use half of it. */
  memoryMb: number | null
}

export const NO_LIMITS: OrganizationLimits = {
  projects: null,
  members: null,
  databaseMb: null,
  cpus: null,
  memoryMb: null,
}

const RANGES: Record<keyof OrganizationLimits, [number, number, whole: boolean]> = {
  projects: [0, 10_000, true],
  members: [1, 10_000, true],
  databaseMb: [50, 100_000_000, true],
  cpus: [0.1, 256, false],
  memoryMb: [256, 4_000_000, true],
}

export type OrganizationState = {
  organizationId: number
  limits: OrganizationLimits
  suspendedAt: string | null
  /** What people of the organization read when they try to go on */
  message: string | null
  /** The projects that ran when it was suspended, and run again after it */
  stopped: string[]
}

/** A limit that is reached, or an organization that is suspended. */
export class LimitError extends ProvisionerError {
  constructor(message: string, status = 403) {
    super(status, message)
  }
}

const SUSPENDED = 'This organization is suspended. Its data is kept.'

/** Checks limits that came from outside. What is left out keeps its value from `before`. */
export function readLimits(input: unknown, before: OrganizationLimits = NO_LIMITS): OrganizationLimits {
  if (input === undefined || input === null) return before
  if (typeof input !== 'object' || Array.isArray(input)) throw new LimitError('limits must be an object', 400)
  const limits = { ...before }
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(RANGES, name)) {
      throw new LimitError(`There is no limit named ${name.slice(0, 40)}. There are: ${Object.keys(RANGES).join(', ')}`, 400)
    }
    const key = name as keyof OrganizationLimits
    const [least, most, whole] = RANGES[key]
    if (value !== null && (typeof value !== 'number' || !(value >= least && value <= most) || (whole && !Number.isInteger(value)))) {
      throw new LimitError(`${key} must be null or a ${whole ? 'whole ' : ''}number from ${least} to ${most}`, 400)
    }
    limits[key] = value
  }
  return limits
}

export async function query<T = unknown>(options: QueryOptions): Promise<T[]> {
  const { data, error } = await runWithDefaultStack(() => executeQuery<T>(options))
  if (error) throw error
  return data ?? []
}

let ready: Promise<unknown> | undefined

function ensureTable() {
  ready ??= query({
    query: `
      SELECT pg_advisory_xact_lock(hashtext('_socket_metadata'));
      CREATE SCHEMA IF NOT EXISTS _socket_metadata;
      CREATE TABLE IF NOT EXISTS _socket_metadata.organization_limits (
        organization_id INTEGER PRIMARY KEY,
        limits JSONB NOT NULL DEFAULT '{}'::jsonb,
        suspended_at TIMESTAMPTZ,
        message TEXT,
        stopped TEXT[] NOT NULL DEFAULT '{}'
      );
      REVOKE ALL ON _socket_metadata.organization_limits FROM PUBLIC, anon, authenticated;`,
  }).catch((error) => {
    ready = undefined
    throw error
  })
  return ready
}

type Row = {
  organization_id: number
  limits: Partial<OrganizationLimits>
  suspended_at: string | null
  message: string | null
  stopped: string[]
}

const stateOf = (row: Row): OrganizationState => ({
  organizationId: Number(row.organization_id),
  limits: { ...NO_LIMITS, ...row.limits },
  suspendedAt: row.suspended_at,
  message: row.message,
  stopped: row.stopped ?? [],
})

export async function listOrganizationStates(): Promise<Map<number, OrganizationState>> {
  await ensureTable()
  const rows = await query<Row>({ query: 'SELECT * FROM _socket_metadata.organization_limits' })
  return new Map(rows.map((row) => [Number(row.organization_id), stateOf(row)]))
}

export async function organizationState(organizationId: number): Promise<OrganizationState> {
  await ensureTable()
  const [row] = await query<Row>({
    query: 'SELECT * FROM _socket_metadata.organization_limits WHERE organization_id = $1',
    parameters: [organizationId],
  })
  return row
    ? stateOf(row)
    : { organizationId, limits: NO_LIMITS, suspendedAt: null, message: null, stopped: [] }
}

export async function saveLimits(organizationId: number, limits: OrganizationLimits): Promise<void> {
  await ensureTable()
  await query({
    query: `INSERT INTO _socket_metadata.organization_limits (organization_id, limits) VALUES ($1, $2::jsonb)
            ON CONFLICT (organization_id) DO UPDATE SET limits = excluded.limits`,
    parameters: [organizationId, JSON.stringify(limits)],
  })
}

export async function saveSuspension(
  organizationId: number,
  suspension: { message: string | null } | null
): Promise<void> {
  await ensureTable()
  await query({
    query: `INSERT INTO _socket_metadata.organization_limits (organization_id, suspended_at, message)
            VALUES ($1, CASE WHEN $2::boolean THEN now() END, $3)
            ON CONFLICT (organization_id) DO UPDATE SET
              suspended_at = CASE WHEN $2::boolean
                THEN coalesce(_socket_metadata.organization_limits.suspended_at, now()) END,
              message = excluded.message`,
    parameters: [organizationId, suspension !== null, suspension?.message ?? null],
  })
}

/** Which projects wait to run again. */
export async function saveStopped(organizationId: number, stopped: string[]): Promise<void> {
  await query({
    query: `UPDATE _socket_metadata.organization_limits
            SET stopped = ARRAY(SELECT jsonb_array_elements_text($2::jsonb)) WHERE organization_id = $1`,
    parameters: [organizationId, JSON.stringify(stopped)],
  })
}

export async function forgetOrganization(organizationId: number): Promise<void> {
  await ensureTable()
  await query({
    query: 'DELETE FROM _socket_metadata.organization_limits WHERE organization_id = $1',
    parameters: [organizationId],
  })
}

export async function assertNotSuspended(organizationId: number): Promise<OrganizationState> {
  const state = await organizationState(organizationId)
  if (state.suspendedAt) throw new LimitError(state.message || SUSPENDED)
  return state
}

const starting = new Map<number, number>()

/**
 * Holds a place for one more project until it is in the list. Two that start at the same
 * moment would otherwise both find the last place free.
 * @returns the function that gives the place back
 */
export async function takeProjectPlace(
  organizationId: number
): Promise<{ limits: OrganizationLimits; done: () => void }> {
  const { limits } = await assertNotSuspended(organizationId)
  starting.set(organizationId, (starting.get(organizationId) ?? 0) + 1)
  const done = () => starting.set(organizationId, Math.max(0, (starting.get(organizationId) ?? 1) - 1))
  try {
    if (limits.projects !== null) {
      const [row] = await query<{ count: number }>({
        query: `SELECT count(*)::int AS count FROM _socket_metadata.projects
                WHERE organization_id = $1 AND removed_at IS NULL`,
        parameters: [organizationId],
      })
      if (row.count + starting.get(organizationId)! > limits.projects) {
        throw new LimitError(
          `This organization can have ${limits.projects} ${limits.projects === 1 ? 'project' : 'projects'}, branches included, and has ${row.count}.`
        )
      }
    }
    return { limits, done }
  } catch (error) {
    done()
    throw error
  }
}

/** Before somebody is invited. Inviting the same address again takes no second place. */
export async function assertMemberPlace(organizationId: number, email: string): Promise<void> {
  const { limits } = await assertNotSuspended(organizationId)
  if (limits.members === null) return
  const [row] = await query<{ count: number }>({
    query: `SELECT (
        SELECT count(*) FROM _socket_metadata.organization_members
        WHERE organization_id = $1 AND gotrue_id <> '${SERVER_LOGIN_ID}'
      ) + (
        SELECT count(*) FROM _socket_metadata.organization_invitations
        WHERE organization_id = $1 AND status = 'pending' AND expires_at > now() AND invited_email <> $2
      ) AS count`,
    parameters: [organizationId, email],
  })
  if (Number(row.count) >= limits.members) {
    throw new LimitError(
      `This organization can have ${limits.members} ${limits.members === 1 ? 'member' : 'members'}, open invitations included.`
    )
  }
}
