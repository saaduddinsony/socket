// Realtime's limits, saved in Studio.
//
// One Realtime service serves every project of this server, with a "tenant" for each. It
// keeps their settings in its own table and takes a change through its management API at
// once, without a restart. On every start it writes the default project's again from the
// values in docker-compose.yml, and an update of a project's services writes that project's.
// So the saved values are kept in _socket_metadata.project_settings and put back by Studio's
// scheduler within a minute.

import { currentStack, defaultStack, runWithDefaultStack } from './project-stack'
import { getProjectSetting, setProjectSetting, SettingsError } from './project-settings'
import { executeQuery } from './query'
import { keyList, plainSecret, type Signing, signToken } from './signing/state'
import { readSigning } from './signing/store'

/** The tenant of the current project. Realtime itself names the default project's. */
const tenantName = () => {
  const { kind, ref } = currentStack()
  return kind === 'default' ? 'realtime-dev' : ref
}

const LIMITS = {
  max_concurrent_users: 50000,
  max_events_per_second: 10000,
  max_bytes_per_second: 10000000,
  max_channels_per_client: 10000,
  max_joins_per_second: 5000,
  max_presence_events_per_second: 10000,
  max_payload_size_in_kb: 3000,
} as const
const SWITCHES = ['private_only', 'suspend', 'presence_enabled'] as const

type LimitName = keyof typeof LIMITS
type SwitchName = (typeof SWITCHES)[number]
export type RealtimeSettings = Record<LimitName, number> & Record<SwitchName, boolean>

const COLUMNS = [...Object.keys(LIMITS), ...SWITCHES].join(', ')

function assertHasRealtime() {
  const stack = currentStack()
  if (stack.serverId) {
    throw new SettingsError(
      'Realtime does not run for projects on a joined server yet, so there are no Realtime settings.',
      409
    )
  }
  if (stack.kind === 'stack' && !stack.services.realtime) {
    throw new SettingsError(
      'Realtime is switched off for this project. Switch it on under Project Settings, General, Services.',
      409
    )
  }
}

/** What Realtime runs with now, read from its own table. */
async function readTenant(): Promise<RealtimeSettings | undefined> {
  const tenant = tenantName()
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<RealtimeSettings>({
      query: `SELECT ${COLUMNS} FROM _realtime.tenants WHERE external_id = $1`,
      parameters: [tenant],
    })
  )
  if (error) throw error
  const row = data?.[0]
  if (!row) return undefined
  // Older rows have no value in some columns
  return {
    ...row,
    private_only: !!row.private_only,
    suspend: !!row.suspend,
    presence_enabled: !!row.presence_enabled,
  }
}

export async function getRealtimeSettings(): Promise<RealtimeSettings> {
  assertHasRealtime()
  const tenant = await readTenant()
  if (!tenant) {
    throw new SettingsError(
      'Realtime has not written its settings yet. Is the service running?',
      503
    )
  }
  const saved = await getProjectSetting<Partial<RealtimeSettings>>(currentStack().ref, 'realtime')
  // What is saved is what Realtime runs with, except in the minute after it started
  return { ...tenant, ...pickValid(saved ?? {}) }
}

function pickValid(input: Record<string, unknown>): Partial<RealtimeSettings> {
  const result: Partial<RealtimeSettings> = {}
  for (const name of Object.keys(LIMITS) as LimitName[]) {
    const value = input[name]
    if (
      typeof value === 'number' &&
      Number.isInteger(value) &&
      value >= 1 &&
      value <= LIMITS[name]
    ) {
      result[name] = value
    }
  }
  for (const name of SWITCHES) {
    if (typeof input[name] === 'boolean') result[name] = input[name] as boolean
  }
  return result
}

export function validateRealtimeSettings(
  input: Record<string, unknown>
): Partial<RealtimeSettings> {
  for (const name of Object.keys(LIMITS) as LimitName[]) {
    const value = input[name]
    if (value === undefined || value === null) continue
    if (
      typeof value !== 'number' ||
      !Number.isInteger(value) ||
      value < 1 ||
      value > LIMITS[name]
    ) {
      throw new SettingsError(
        `${name} is a whole number from 1 to ${LIMITS[name].toLocaleString('en-US')}`
      )
    }
  }
  for (const name of SWITCHES) {
    const value = input[name]
    if (value !== undefined && value !== null && typeof value !== 'boolean') {
      throw new SettingsError(`${name} must be true or false`)
    }
  }
  return pickValid(input)
}

/**
 * Realtime's management takes one secret, the one it was started with. While the default
 * project's secret is being replaced that is not yet the one its service key is signed with.
 */
function managementToken() {
  const signing = readSigning('default')
  const now = Math.floor(Date.now() / 1000)
  return signToken(
    { role: 'service_role', iss: 'socket-studio', iat: now, exp: now + 300 },
    signing ? plainSecret(signing) : defaultStack().jwtSecret
  )
}

/** The signing keys as Realtime takes them for a project. */
export const realtimeKeys = (signing: Signing) => ({
  jwt_secret: plainSecret(signing),
  jwt_jwks: { keys: keyList(signing) },
})

/**
 * Makes sure the running Realtime checks the current project's tokens with the keys in use.
 *
 * The row in Realtime's own table is not proof of what the running service holds: a restart
 * writes the tenant from docker-compose's values (it does not know the list of keys then), and
 * a restored backup writes the row straight to the database, so Realtime's in-memory copy can
 * be behind either. So tell Realtime over its management API every time rather than trust the
 * row. The call is refused until Realtime runs the current secret, so a success means the
 * running service now takes a token of the new secret; `keysProblem` then confirms it takes the
 * new one and refuses the old before the step is called done.
 */
export async function restoreRealtimeKeys(signing: Signing): Promise<boolean> {
  await sendToRealtime(realtimeKeys(signing))
  return true
}

async function sendToRealtime(settings: Partial<RealtimeSettings> | ReturnType<typeof realtimeKeys>) {
  const stack = defaultStack()
  let response: Response
  try {
    response = await fetch(`${stack.apiUrl}/realtime/v1/api/tenants/${tenantName()}`, {
      method: 'PUT',
      headers: {
        apikey: stack.serviceKey,
        Authorization: `Bearer ${managementToken()}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ tenant: settings }),
    })
  } catch {
    throw new SettingsError('The Realtime service cannot be reached', 503)
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw new SettingsError(
      `Realtime did not accept the settings (${response.status}${text ? `: ${text.slice(0, 300)}` : ''})`,
      502
    )
  }
}

export async function updateRealtimeSettings(input: Record<string, unknown>) {
  assertHasRealtime()
  const change = validateRealtimeSettings(input)
  const saved = pickValid(
    (await getProjectSetting<Record<string, unknown>>(currentStack().ref, 'realtime')) ?? {}
  )
  const next = { ...saved, ...change }
  await sendToRealtime(next)
  await setProjectSetting(currentStack().ref, 'realtime', next)
  return getRealtimeSettings()
}

/**
 * Gives Realtime its saved settings again when it runs with others, as it does after a start.
 * @returns whether anything was put back
 */
export async function restoreRealtimeSettings(): Promise<boolean> {
  const saved = pickValid(
    (await getProjectSetting<Record<string, unknown>>(currentStack().ref, 'realtime')) ?? {}
  )
  const names = Object.keys(saved) as (keyof RealtimeSettings)[]
  if (names.length === 0) return false
  const stack = currentStack()
  if (stack.kind === 'stack' && (stack.serverId || !stack.services.realtime)) return false
  const tenant = await readTenant()
  if (!tenant) return false
  if (names.every((name) => tenant[name] === saved[name])) return false
  await sendToRealtime(saved)
  return true
}
