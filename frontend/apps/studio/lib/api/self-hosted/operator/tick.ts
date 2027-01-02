// Keeps projects within the limits of their organization, and suspended ones stopped. Runs
// every minute and only changes what is not as it should be, so a missed turn costs nothing.

import { applyProjectLimits, setSocketProjectRunning } from '../metadata'
import type { MetricSample } from '../metrics'
import {
  listOrganizationStates,
  type OrganizationState,
  query,
  saveStopped,
} from '../organization-limits'
import { type ProjectStack, runWithProjectStack } from '../project-stack'
import { executeQuery } from '../query'
import { addUsage, measureFilesAndUsers } from './usage'

const MB = 1024 * 1024
const HOUR = 60 * 60 * 1000
const TEN_MINUTES = 10 * 60 * 1000

/**
 * Socket's own services go on writing: signing in and deleting files must work in a full
 * project. The Data API signs in as `authenticator` and works as one of the roles it may become,
 * which are told one by one: it begins its own transactions and does not ask for the default.
 */
const OWN_ROLES = ['supabase_admin', 'supabase_auth_admin', 'supabase_storage_admin', 'authenticator']
/**
 * What a project's database is told. With room to spare before it is opened again, so that
 * it does not go back and forth at the limit.
 */
export function wantedDoor(sizeBytes: number, limitMb: number | null): 'closed' | 'open' | 'as it is' {
  if (limitMb === null) return 'open'
  if (sizeBytes > limitMb * MB) return 'closed'
  return sizeBytes < limitMb * MB * 0.95 ? 'open' : 'as it is'
}

const API_ROLES = `
  SELECT r.oid, r.rolname, coalesce('transaction_read_only=on' = ANY (s.setconfig), false) AS told
  FROM pg_auth_members m
  JOIN pg_roles r ON r.oid = m.roleid
  JOIN pg_roles a ON a.oid = m.member AND a.rolname = 'authenticator'
  LEFT JOIN pg_db_role_setting s ON s.setrole = r.oid AND s.setdatabase = 0`

const DATABASE_TOLD = `EXISTS (
    SELECT FROM pg_db_role_setting s JOIN pg_database d ON d.oid = s.setdatabase
    WHERE d.datname = current_database() AND s.setrole = 0 AND 'default_transaction_read_only=on' = ANY (s.setconfig)
  )`

/** `shut` when everything is told, `ajar` when something is, such as after a new role was made */
const DOOR = `
  SELECT ${DATABASE_TOLD} AND coalesce(bool_and(told), true) AS shut,
         ${DATABASE_TOLD} OR coalesce(bool_or(told), false) AS ajar
  FROM (${API_ROLES}) AS roles`

const closeDoor = `
  DO $socket$
  DECLARE one TEXT;
  BEGIN
    FOREACH one IN ARRAY ARRAY['${OWN_ROLES.join("','")}'] LOOP
      IF EXISTS (SELECT FROM pg_roles WHERE rolname = one) THEN
        EXECUTE format('ALTER ROLE %I IN DATABASE %I SET default_transaction_read_only = off', one, current_database());
      END IF;
    END LOOP;
    FOR one IN SELECT rolname FROM (${API_ROLES}) AS roles WHERE NOT told LOOP
      EXECUTE format('ALTER ROLE %I SET transaction_read_only = on', one);
    END LOOP;
    EXECUTE format('ALTER DATABASE %I SET default_transaction_read_only = on', current_database());
  END
  $socket$;`

/** Postgres has no RESET for this one setting, so its entry is taken out of the list. */
const openDoor = `
  DO $socket$
  BEGIN
    EXECUTE format('ALTER DATABASE %I RESET default_transaction_read_only', current_database());
    UPDATE pg_catalog.pg_db_role_setting SET setconfig = array_remove(setconfig, 'transaction_read_only=on')
      WHERE setdatabase = 0 AND 'transaction_read_only=on' = ANY (setconfig) AND cardinality(setconfig) > 1;
    DELETE FROM pg_catalog.pg_db_role_setting
      WHERE setdatabase = 0 AND setconfig = ARRAY['transaction_read_only=on'];
  END
  $socket$;`

/** Connections that are open keep the old setting. What was connected connects again by itself. */
const CONNECT_AGAIN = `
  SELECT pg_terminate_backend(pid) FROM pg_stat_activity
  WHERE datname = current_database() AND backend_type = 'client backend' AND pid <> pg_backend_pid()
    AND usename NOT IN ('${OWN_ROLES.join("','")}', 'supabase_replication_admin')`

async function setDoor(stack: ProjectStack, wanted: 'closed' | 'open') {
  const run = async <T>(sql: string) => {
    const { data, error } = await runWithProjectStack(stack, () => executeQuery<T>({ query: sql }))
    if (error) throw error
    return data ?? []
  }
  const [{ shut, ajar }] = await run<{ shut: boolean; ajar: boolean }>(DOOR)
  if (wanted === 'closed' ? shut : !ajar) return
  await run(wanted === 'closed' ? closeDoor : openDoor)
  await run(CONNECT_AGAIN)
  await run(`NOTIFY pgrst, 'reload config'`)
  console.log(
    `The database of project ${stack.ref} ${wanted === 'closed' ? 'is over its limit and takes no new data' : 'is within its limit again and takes new data'}`
  )
}

type Place = { ref: string; organization_id: number; status: string }

const busy = new Set<number>()

/** Stops what runs in a suspended organization, and starts it again afterwards. */
export async function settleSuspension(state: OrganizationState, places: Place[]): Promise<void> {
  if (busy.has(state.organizationId)) return
  busy.add(state.organizationId)
  try {
    const own = places.filter((place) => Number(place.organization_id) === state.organizationId)
    if (state.suspendedAt) {
      const running = own.filter((place) => place.status === 'ACTIVE_HEALTHY').map((place) => place.ref)
      // Written down first: whatever happens next, they are known as the ones to start again
      if (running.some((ref) => !state.stopped.includes(ref))) {
        await saveStopped(state.organizationId, [...new Set([...state.stopped, ...running])])
      }
      for (const ref of running) await setSocketProjectRunning(ref, false)
      return
    }
    const waiting = state.stopped.filter((ref) => own.some((place) => place.ref === ref))
    for (const ref of waiting) {
      if (own.find((place) => place.ref === ref)!.status === 'INACTIVE') await setSocketProjectRunning(ref, true)
    }
    if (state.stopped.length) await saveStopped(state.organizationId, [])
  } finally {
    busy.delete(state.organizationId)
  }
}

export const projectPlaces = () =>
  query<Place>({
    query: `SELECT ref, organization_id, status FROM _socket_metadata.projects
            WHERE stack_kind = 'stack' AND removed_at IS NULL`,
  })

let measuredAt = 0
let limitedAt = 0
/** The projects that were told. A new one is told in its first minute. */
const told = new Set<string>()

/** Limits have changed: everybody is told at the next turn. */
export const tellAgain = () => void (limitedAt = 0)
const complaints = new Map<string, string>()

/** Says something once, and again only when it changes. */
const attempt = (what: string, work: Promise<unknown>) =>
  work.then(
    () => void complaints.delete(what),
    (error) => {
      const message = error?.message ?? String(error)
      if (complaints.get(what) !== message) console.error(`${what}: ${message}`)
      complaints.set(what, message)
    }
  )

export async function runLimits(stacks: ProjectStack[], sample: MetricSample): Promise<void> {
  // Counting reads tables of every project, so it is only done where somebody can ask for it
  if (process.env.SOCKET_OPERATOR_TOKEN) {
    await attempt('Could not write down what was used', addUsage(sample))
    if (Date.now() - measuredAt > HOUR) {
      measuredAt = Date.now()
      await attempt('Could not measure files and users', measureFilesAndUsers(stacks))
    }
  }

  const states = await listOrganizationStates()
  if (!states.size) return
  const places = await projectPlaces()
  for (const state of states.values()) {
    if (state.suspendedAt || state.stopped.length) {
      void attempt(`Could not settle organization ${state.organizationId}`, settleSuspension(state, places))
    }
  }

  const limited = Date.now() - limitedAt > TEN_MINUTES
  if (limited) limitedAt = Date.now()
  await Promise.all(
    stacks.map(async (stack) => {
      const place = places.find(({ ref }) => ref === stack.ref)
      const state = place && states.get(Number(place.organization_id))
      if (!state || state.suspendedAt) return
      const size = sample.projects?.[stack.ref]?.database?.sizeBytes
      const wanted = size === undefined ? 'as it is' : wantedDoor(size, state.limits.databaseMb)
      if (wanted !== 'as it is') {
        await attempt(`Could not hold project ${stack.ref} to its size`, setDoor(stack, wanted))
      }
      if (limited || !told.has(stack.ref)) {
        told.add(stack.ref)
        await attempt(`Could not limit project ${stack.ref}`, applyProjectLimits(stack.ref, state.limits))
      }
    })
  )
}
