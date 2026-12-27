// Realtime's limits, saved in Studio.
//
// Realtime keeps its settings in its own table and takes a change through its management
// API at once, without a restart. On every start it writes that table again from the values
// in docker-compose.yml, so the saved values are kept in _socket_metadata.project_settings
// and put back by Studio's scheduler within a minute of a restart.

import { currentStack, defaultStack, runWithDefaultStack } from './project-stack'
import { getProjectSetting, setProjectSetting, SettingsError } from './project-settings'
import { executeQuery } from './query'

/** The name Realtime gives its one tenant on a self-hosted server. */
const TENANT = 'realtime-dev'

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

const OWN_STACK =
  'Realtime runs for the default project only, so a project with a stack of its own has no Realtime settings.'

function assertDefaultProject() {
  if (currentStack().kind !== 'default') throw new SettingsError(OWN_STACK)
}

/** What Realtime runs with now, read from its own table. */
async function readTenant(): Promise<RealtimeSettings | undefined> {
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<RealtimeSettings>({
      query: `SELECT ${COLUMNS} FROM _realtime.tenants WHERE external_id = $1`,
      parameters: [TENANT],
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
  assertDefaultProject()
  const tenant = await readTenant()
  if (!tenant) {
    throw new SettingsError(
      'Realtime has not written its settings yet. Is the service running?',
      503
    )
  }
  const saved = await getProjectSetting<Partial<RealtimeSettings>>('default', 'realtime')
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

async function sendToRealtime(settings: Partial<RealtimeSettings>) {
  const stack = defaultStack()
  let response: Response
  try {
    response = await fetch(`${stack.apiUrl}/realtime/v1/api/tenants/${TENANT}`, {
      method: 'PUT',
      headers: {
        apikey: stack.serviceKey,
        Authorization: `Bearer ${stack.serviceKey}`,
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
  assertDefaultProject()
  const change = validateRealtimeSettings(input)
  const saved = pickValid(
    (await getProjectSetting<Record<string, unknown>>('default', 'realtime')) ?? {}
  )
  const next = { ...saved, ...change }
  await sendToRealtime(next)
  await setProjectSetting('default', 'realtime', next)
  return getRealtimeSettings()
}

/**
 * Gives Realtime its saved settings again when it runs with others, as it does after a start.
 * @returns whether anything was put back
 */
export async function restoreRealtimeSettings(): Promise<boolean> {
  const saved = pickValid(
    (await getProjectSetting<Record<string, unknown>>('default', 'realtime')) ?? {}
  )
  const names = Object.keys(saved) as (keyof RealtimeSettings)[]
  if (names.length === 0) return false
  const tenant = await readTenant()
  if (!tenant) return false
  if (names.every((name) => tenant[name] === saved[name])) return false
  await sendToRealtime(saved)
  return true
}
