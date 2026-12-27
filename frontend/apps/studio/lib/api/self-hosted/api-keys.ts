// API keys of a project: any number of them, each one revocable on its own.
//
// A project starts with two keys, the anon key and the service key. Both are tokens signed
// with the project's JWT secret, so they cannot be taken back one at a time. The keys made
// here are random text (`sb_publishable_...` for apps, `sb_secret_...` for servers). The
// gateway knows which keys exist and swaps a valid one for the matching signed token before
// the request reaches a service, so the services need no change. Deleting a key takes effect
// at the gateway within seconds.
//
// The two old keys keep working until someone turns them off for the project (`legacy`).
// Keys are stored sealed (see project-settings.ts), with a hash for lookups.

import crypto from 'node:crypto'

import { executeQuery } from './query'
import { runWithDefaultStack } from './project-stack'
import { databaseMark } from './server-keys'
import {
  ensureProjectSettingsTable,
  getProjectSetting,
  listProjectSettings,
  openSecret,
  sealSecret,
  setProjectSetting,
  SettingsError,
} from './project-settings'

export type ApiKeyType = 'publishable' | 'secret'
export type ApiKeyRole = 'anon' | 'service'

export const API_KEY_PREFIX: Record<ApiKeyType, string> = {
  publishable: 'sb_publishable_',
  secret: 'sb_secret_',
}

export type ApiKeyRow = {
  id: string
  project_ref: string
  type: ApiKeyType
  name: string
  description: string | null
  prefix: string
  key_hash: string
  key_sealed: string
  inserted_at: string
  updated_at: string
}

/** What the dashboard and the management API show for one key. */
export type ApiKeyView = {
  id: string
  type: ApiKeyType
  name: string
  description: string | null
  prefix: string
  hash: string
  api_key: string
  inserted_at: string
  updated_at: string
  secret_jwt_template: { role: string } | null
}

const COLUMNS =
  'id, project_ref, type, name, description, prefix, key_hash, key_sealed, inserted_at, updated_at'

const NAME = /^[a-z_][a-z0-9_]{3,63}$/

function metadataQuery<T = unknown>(options: { query: string; parameters?: unknown[] }) {
  return runWithDefaultStack(() => executeQuery<T>(options))
}

const shared = globalThis as unknown as {
  __socketApiKeysReady?: { mark: string; done: Promise<void> }
}

export function ensureApiKeysTable(): Promise<void> {
  const mark = databaseMark()
  if (shared.__socketApiKeysReady?.mark === mark) return shared.__socketApiKeysReady.done
  const done = (async () => {
    await ensureProjectSettingsTable()
    const { error } = await metadataQuery({
      query: `
        CREATE TABLE IF NOT EXISTS _socket_metadata.api_keys (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          project_ref TEXT NOT NULL,
          type TEXT NOT NULL CHECK (type IN ('publishable', 'secret')),
          name TEXT NOT NULL,
          description TEXT,
          prefix TEXT NOT NULL,
          key_hash TEXT NOT NULL UNIQUE,
          key_sealed TEXT NOT NULL,
          inserted_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          UNIQUE (project_ref, name)
        );
        REVOKE ALL ON _socket_metadata.api_keys FROM anon, authenticated;
      `,
    })
    if (error) throw error
  })().catch((error) => {
    shared.__socketApiKeysReady = undefined
    throw error
  })
  shared.__socketApiKeysReady = { mark, done }
  return done
}

export const hashApiKey = (key: string) => crypto.createHash('sha256').update(key).digest('hex')

/** A new key. Letters, digits, `_` and `-` only: it travels in headers and addresses. */
export function generateApiKey(type: ApiKeyType): string {
  return API_KEY_PREFIX[type] + crypto.randomBytes(24).toString('base64url')
}

export const roleOfType = (type: ApiKeyType): ApiKeyRole => (type === 'secret' ? 'service' : 'anon')

/** The start of a secret key, enough to recognise it and useless for a request. */
export function maskApiKey(key: string, type: ApiKeyType): string {
  if (type === 'publishable') return key
  return `${key.slice(0, API_KEY_PREFIX.secret.length + 5)}${'·'.repeat(16)}`
}

export function validateKeyName(name: unknown): string {
  if (typeof name !== 'string' || !NAME.test(name)) {
    throw new SettingsError(
      'A key name has 4 to 64 characters: lowercase letters, digits and underscores, not starting with a digit.'
    )
  }
  if (name === 'anon' || name === 'service_role') {
    throw new SettingsError(`"${name}" is the name of one of the project's first two keys.`)
  }
  return name
}

function validateDescription(description: unknown): string | null {
  if (description === undefined || description === null) return null
  if (typeof description !== 'string' || description.length > 256) {
    throw new SettingsError('A description is text of at most 256 characters.')
  }
  return description
}

export const apiKeyPurpose = (row: Pick<ApiKeyRow, 'project_ref' | 'type'>) =>
  `api-key:${row.project_ref}:${row.type}`

export function viewOfRow(row: ApiKeyRow, reveal: boolean): ApiKeyView {
  const key = openSecret(row.key_sealed, apiKeyPurpose(row)) ?? ''
  return {
    id: row.id,
    type: row.type,
    name: row.name,
    // As it was given: Terraform takes an empty text in place of nothing for a mistake
    description: row.description,
    prefix: row.prefix,
    hash: row.key_hash.slice(0, 16),
    api_key: reveal || row.type === 'publishable' ? key : maskApiKey(key, row.type),
    // Terraform and the Supabase CLI refuse Postgres' own way of writing a time
    inserted_at: new Date(row.inserted_at).toISOString(),
    updated_at: new Date(row.updated_at).toISOString(),
    secret_jwt_template: row.type === 'secret' ? { role: 'service_role' } : null,
  }
}

export async function listApiKeyRows(ref?: string): Promise<ApiKeyRow[]> {
  await ensureApiKeysTable()
  const { data, error } = await metadataQuery<ApiKeyRow>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.api_keys ${ref ? 'WHERE project_ref = $1' : ''} ORDER BY inserted_at, name`,
    parameters: ref ? [ref] : [],
  })
  if (error) throw error
  return data ?? []
}

export async function getApiKeyRow(ref: string, id: string): Promise<ApiKeyRow | undefined> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return undefined
  await ensureApiKeysTable()
  const { data, error } = await metadataQuery<ApiKeyRow>({
    query: `SELECT ${COLUMNS} FROM _socket_metadata.api_keys WHERE project_ref = $1 AND id = $2::uuid`,
    parameters: [ref, id],
  })
  if (error) throw error
  return data?.[0]
}

export async function createApiKey(
  ref: string,
  input: { type?: unknown; name?: unknown; description?: unknown }
): Promise<ApiKeyRow> {
  if (input.type !== 'publishable' && input.type !== 'secret') {
    throw new SettingsError('A key is "publishable" (for apps) or "secret" (for servers).')
  }
  const name = validateKeyName(input.name)
  const description = validateDescription(input.description)
  await ensureApiKeysTable()

  const key = generateApiKey(input.type)
  const { data, error } = await metadataQuery<ApiKeyRow>({
    query: `
      INSERT INTO _socket_metadata.api_keys (project_ref, type, name, description, prefix, key_hash, key_sealed)
      VALUES ($1, $2, $3, $4, $5, $6, $7)
      ON CONFLICT (project_ref, name) DO NOTHING
      RETURNING ${COLUMNS}
    `,
    parameters: [
      ref,
      input.type,
      name,
      description,
      key.slice(0, API_KEY_PREFIX[input.type].length + 5),
      hashApiKey(key),
      sealSecret(key, apiKeyPurpose({ project_ref: ref, type: input.type })),
    ],
  })
  if (error) throw error
  if (!data?.[0]) throw new SettingsError(`This project already has a key named "${name}".`, 409)
  return data[0]
}

export async function updateApiKey(
  ref: string,
  id: string,
  input: { name?: unknown; description?: unknown }
): Promise<ApiKeyRow> {
  const current = await getApiKeyRow(ref, id)
  if (!current) throw new SettingsError('There is no such key in this project.', 404)
  const name = input.name === undefined ? current.name : validateKeyName(input.name)
  const description =
    input.description === undefined ? current.description : validateDescription(input.description)

  const { data, error } = await metadataQuery<ApiKeyRow>({
    query: `
      UPDATE _socket_metadata.api_keys SET name = $3, description = $4, updated_at = now()
      WHERE project_ref = $1 AND id = $2::uuid
        AND NOT EXISTS (
          SELECT 1 FROM _socket_metadata.api_keys other
          WHERE other.project_ref = $1 AND other.name = $3 AND other.id <> $2::uuid
        )
      RETURNING ${COLUMNS}
    `,
    parameters: [ref, id, name, description],
  })
  if (error) throw error
  if (!data?.[0]) throw new SettingsError(`This project already has a key named "${name}".`, 409)
  return data[0]
}

export async function deleteApiKey(ref: string, id: string): Promise<ApiKeyRow> {
  const current = await getApiKeyRow(ref, id)
  if (!current) throw new SettingsError('There is no such key in this project.', 404)
  const { error } = await metadataQuery({
    query: `DELETE FROM _socket_metadata.api_keys WHERE project_ref = $1 AND id = $2::uuid`,
    parameters: [ref, id],
  })
  if (error) throw error
  return current
}

// ---------------------------------------------------------------------------
// The project's first two keys
// ---------------------------------------------------------------------------

type LegacySetting = { enabled: boolean }

/** Whether the anon key and the service key are still accepted. They are until turned off. */
export async function legacyKeysEnabled(ref: string): Promise<boolean> {
  const saved = await getProjectSetting<LegacySetting>(ref, 'api_keys_legacy')
  return saved?.enabled !== false
}

/** The services of a project that work with its first service key, and are switched on. */
async function servicesWithFirstKey(ref: string): Promise<{ ai: boolean; functions: boolean }> {
  if (ref === 'default') return { ai: false, functions: false }
  const { data, error } = await runWithDefaultStack(() =>
    executeQuery<{ ai: boolean; functions: boolean }>({
      query: `SELECT COALESCE((services->>'ai')::boolean, false) AS ai,
                     COALESCE((services->>'functions')::boolean, false) AS functions
              FROM _socket_metadata.projects WHERE ref = $1`,
      parameters: [ref],
    })
  )
  if (error) throw new Error(error.message || 'The services of the project could not be read')
  return { ai: data?.[0]?.ai === true, functions: data?.[0]?.functions === true }
}

/**
 * Turning the old keys off is refused while the project has no new key of each kind,
 * because that would leave apps or servers with no key at all.
 */
export async function setLegacyKeysEnabled(ref: string, enabled: boolean): Promise<boolean> {
  if (!enabled) {
    const rows = await listApiKeyRows(ref)
    const missing = (['publishable', 'secret'] as const).filter(
      (type) => !rows.some((row) => row.type === type)
    )
    if (missing.length) {
      throw new SettingsError(
        `Create a ${missing.join(' and a ')} key first, and move your apps to the new keys. Turning the old keys off now would leave the project without a working key.`
      )
    }
    // A project's own AI service reaches the project's files with the first service key, and
    // its functions service fetches the functions with it
    const uses = await servicesWithFirstKey(ref)
    if (uses.ai) {
      throw new SettingsError(
        "This project's AI service still works with the first service key. Switch AI off under Settings > General first."
      )
    }
    if (uses.functions) {
      throw new SettingsError(
        "This project's server functions still work with the first service key. Switch them off under Settings > General first."
      )
    }
  }
  await setProjectSetting(ref, 'api_keys_legacy', { enabled } satisfies LegacySetting)
  return enabled
}

// ---------------------------------------------------------------------------
// What the gateway needs to know
// ---------------------------------------------------------------------------

export type GatewayKeys = { legacy: boolean; keys: { key: string; role: ApiKeyRole }[] }

/** For every project that has new keys or has turned the old ones off. */
export async function gatewayKeysByProject(): Promise<Map<string, GatewayKeys>> {
  const [rows, legacy] = await Promise.all([
    listApiKeyRows(),
    listProjectSettings<LegacySetting>('api_keys_legacy'),
  ])
  const byProject = new Map<string, GatewayKeys>()
  const entry = (ref: string) => {
    if (!byProject.has(ref)) byProject.set(ref, { legacy: true, keys: [] })
    return byProject.get(ref)!
  }
  for (const row of rows) {
    const key = openSecret(row.key_sealed, apiKeyPurpose(row))
    // A key that cannot be opened (the sealing secret changed) is not usable; skip it
    // instead of stopping every other key from reaching the gateway.
    if (key) entry(row.project_ref).keys.push({ key, role: roleOfType(row.type) })
  }
  for (const { ref, value } of legacy) {
    if (value?.enabled === false) entry(ref).legacy = false
  }
  return byProject
}
