// Settings saved in Studio, one row per project and subject.
//
// The database is where a saved setting lives, so it is in every backup and survives a
// redeploy whatever docker-compose.yml and .env say. Each subject has a module that puts
// the saved value to work: in the database itself (Data API), through a service's own API
// (Realtime), or in a file the service reads when it starts (storage, see service-config.ts).

import crypto from 'node:crypto'

import { runWithDefaultStack } from './project-stack'
import { executeQuery, type QueryOptions } from './query'
import {
  databaseMark,
  ensureServerKeys,
  isSealedRecord,
  jsonField,
  openRecord,
  recordIsGenuine,
  recordsAreProtected,
  sealRecord,
  SERVER_KEYS_TABLE,
  signRecord,
} from './server-keys'

// Deployment settings, read when used so that tests can set them
const env: NodeJS.ProcessEnv = process.env

export type ProjectSettingKey =
  | 'postgrest'
  | 'storage'
  | 'storage_s3'
  | 'storage_place'
  | 'storage_link_key'
  | 'realtime'
  | 'api_keys_legacy'
  | 'signing'
  | 'signing_use'

/** A problem with the request that its sender can solve. The message is shown as is. */
export class SettingsError extends Error {
  constructor(
    message: string,
    public status = 400
  ) {
    super(message)
  }
}

// Socket's own tables are in the default database, whatever project a request is about
function metadataQuery<T = unknown>(options: QueryOptions) {
  return runWithDefaultStack(() => executeQuery<T>(options))
}

const shared = globalThis as unknown as {
  __socketProjectSettingsReady?: { mark: string; done: Promise<void> }
}

export function ensureProjectSettingsTable(): Promise<void> {
  const mark = databaseMark()
  if (shared.__socketProjectSettingsReady?.mark === mark) {
    return shared.__socketProjectSettingsReady.done
  }
  const done = (async () => {
    const { error } = await metadataQuery({
      query: `
        ${SERVER_KEYS_TABLE}
        CREATE TABLE IF NOT EXISTS _socket_metadata.project_settings (
          project_ref TEXT NOT NULL,
          key TEXT NOT NULL,
          value JSONB NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
          PRIMARY KEY (project_ref, key)
        );
        ALTER TABLE _socket_metadata.project_settings ADD COLUMN IF NOT EXISTS signature TEXT;
        REVOKE ALL ON _socket_metadata.project_settings FROM anon, authenticated;
      `,
    })
    if (error) throw error
    await ensureServerKeys()
  })().catch((error) => {
    shared.__socketProjectSettingsReady = undefined
    throw error
  })
  shared.__socketProjectSettingsReady = { mark, done }
  return done
}

type SettingRow<T> = { project_ref: string; key: string; value: T; signature: string | null }

export const signProjectSetting = (row: Omit<SettingRow<unknown>, 'signature'>) =>
  signRecord('project-setting', [row.project_ref, row.key, jsonField(row.value)])

const isGenuine = (row: SettingRow<unknown>) => {
  const genuine = recordIsGenuine(row.signature, 'project-setting', [
    row.project_ref,
    row.key,
    jsonField(row.value),
  ])
  if (!genuine) {
    console.warn(
      `The saved ${row.key} settings of project ${row.project_ref} were not saved by this dashboard and are left out. Save them again.`
    )
  }
  return genuine
}

export async function getProjectSetting<T>(
  ref: string,
  key: ProjectSettingKey
): Promise<T | undefined> {
  await ensureProjectSettingsTable()
  const { data, error } = await metadataQuery<SettingRow<T>>({
    query: `SELECT project_ref, key, value, signature FROM _socket_metadata.project_settings WHERE project_ref = $1 AND key = $2`,
    parameters: [ref, key],
  })
  if (error) throw error
  return data?.[0] && isGenuine(data[0]) ? data[0].value : undefined
}

export async function setProjectSetting(ref: string, key: ProjectSettingKey, value: unknown) {
  await ensureProjectSettingsTable()
  const text = JSON.stringify(value)
  const stored = JSON.parse(text) // what comes back later: without undefined and the like
  const { error } = await metadataQuery({
    query: `
      INSERT INTO _socket_metadata.project_settings (project_ref, key, value, signature)
      VALUES ($1, $2, $3::jsonb, $4)
      ON CONFLICT (project_ref, key) DO UPDATE
      SET value = EXCLUDED.value, signature = EXCLUDED.signature, updated_at = now()
    `,
    parameters: [ref, key, text, signProjectSetting({ project_ref: ref, key, value: stored })],
  })
  if (error) throw error
}

export async function deleteProjectSetting(ref: string, key: ProjectSettingKey) {
  await ensureProjectSettingsTable()
  const { error } = await metadataQuery({
    query: `DELETE FROM _socket_metadata.project_settings WHERE project_ref = $1 AND key = $2`,
    parameters: [ref, key],
  })
  if (error) throw error
}

/** Forgets everything saved for a project that is removed for good. */
export async function deleteProjectSettingsOf(ref: string) {
  await ensureProjectSettingsTable()
  const { error } = await metadataQuery({
    query: `DELETE FROM _socket_metadata.project_settings WHERE project_ref = $1`,
    parameters: [ref],
  })
  if (error) throw error
}

/** Every project that has a saved value for this subject. */
export async function listProjectSettings<T>(
  key: ProjectSettingKey
): Promise<{ ref: string; value: T }[]> {
  await ensureProjectSettingsTable()
  const { data, error } = await metadataQuery<SettingRow<T>>({
    query: `SELECT project_ref, key, value, signature FROM _socket_metadata.project_settings WHERE key = $1`,
    parameters: [key],
  })
  if (error) throw error
  return (data ?? []).filter(isGenuine).map((row) => ({ ref: row.project_ref, value: row.value }))
}

// ---------------------------------------------------------------------------
// Secrets among the settings
// ---------------------------------------------------------------------------
//
// A secret is stored encrypted with a key that is not in the database, so a copy of the
// database alone does not give the secret away: see server-keys.ts. Secrets saved before
// 0.12.1 (`sealed:v1:`) used a key from .env. They are sealed again after the update.

const SEALED = 'sealed:v1:'

function sealingKeys(): Buffer[] {
  const hash = (text: string) => crypto.createHash('sha256').update(text).digest()
  const keys: Buffer[] = []
  if (env.SOCKET_ENCRYPTION_KEY) {
    keys.push(hash(`socket-settings:key:${env.SOCKET_ENCRYPTION_KEY}`))
  }
  // Also tried when opening, so that adding SOCKET_ENCRYPTION_KEY later loses nothing. The
  // same formula for both: a server whose JWT secret is replaced one day keeps reading its
  // sealed values by setting SOCKET_ENCRYPTION_KEY to the old JWT secret.
  if (process.env.AUTH_JWT_SECRET) {
    keys.push(hash(`socket-settings:key:${process.env.AUTH_JWT_SECRET}`))
  }
  if (keys.length === 0) {
    throw new SettingsError('This server has no key in .env to protect secrets with', 500)
  }
  return keys
}

function sealWithEnvKey(text: string): string {
  const iv = crypto.randomBytes(12)
  const cipher = crypto.createCipheriv('aes-256-gcm', sealingKeys()[0], iv)
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()])
  return SEALED + Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
}

/** `purpose` says what the secret is for and whose it is. It opens with the same words only. */
export function sealSecret(text: string, purpose: string): string {
  return sealRecord(text, purpose) ?? sealWithEnvKey(text)
}

/** The secret, or undefined when it was sealed with another key or is damaged. */
export function openSecret(sealed: unknown, purpose: string): string | undefined {
  if (isSealedRecord(sealed)) return openRecord(sealed, purpose)
  if (typeof sealed !== 'string' || !sealed.startsWith(SEALED) || recordsAreProtected()) {
    return undefined
  }
  const raw = Buffer.from(sealed.slice(SEALED.length), 'base64url')
  for (const key of sealingKeys()) {
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    } catch {
      // the next key
    }
  }
  return undefined
}
