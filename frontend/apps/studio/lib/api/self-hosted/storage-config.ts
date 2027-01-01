// Storage settings saved in Studio: the upload size limit, image resizing, and the access
// key of the S3 address.
//
// Every project has its own. The storage service reads them when it starts. Saving writes
// them for the project's service (storage-settings-files.ts) and starts it again, which takes
// a few seconds.

import crypto from 'node:crypto'

import { currentStack } from './project-stack'
import {
  deleteProjectSetting,
  getProjectSetting,
  openSecret,
  sealSecret,
  setProjectSetting,
  SettingsError,
} from './project-settings'
import { storageKeysEnv } from './signing/files'
import { keyList, type Signing } from './signing/state'
import { readSigning } from './signing/store'
import { applyStorageEnv, assertStorageSettingsAvailable } from './storage-settings-files'

// Deployment settings, read when used so that tests can set them
const env: NodeJS.ProcessEnv = process.env

export type StorageSettings = {
  /** Bytes */
  fileSizeLimit: number
  imageTransformation: boolean
  s3Protocol: boolean
}

type SavedS3Key = {
  id: string
  description: string
  created_at: string
  access_key: string
  /** Encrypted, see sealSecret */
  secret_key: string
}

export const MAX_FILE_SIZE_LIMIT = 500 * 1024 * 1024 * 1024

/** What docker-compose.yml starts the storage service with. */
export function baseStorageSettings(): StorageSettings {
  const limit = Number(env.SOCKET_STORAGE_FILE_SIZE_LIMIT)
  return {
    fileSizeLimit: Number.isInteger(limit) && limit > 0 ? limit : 52428800,
    // A project with a stack of its own has a resizer when that service is switched on
    imageTransformation: currentStack().kind === 'default' || !!currentStack().services.images,
    s3Protocol: true,
  }
}

export async function getStorageSettings(): Promise<StorageSettings> {
  return { ...baseStorageSettings(), ...(await readSavedSettings()) }
}

async function readSavedSettings(): Promise<Partial<StorageSettings>> {
  const { ref, kind } = currentStack()
  const saved = pickValid(
    (await getProjectSetting<Partial<StorageSettings>>(ref, 'storage')) ?? {}
  )
  // Resizing needs a service that is switched on and off elsewhere for such a project
  if (kind === 'stack') delete saved.imageTransformation
  return saved
}

function pickValid(saved: Partial<StorageSettings>): Partial<StorageSettings> {
  const result: Partial<StorageSettings> = {}
  if (Number.isInteger(saved.fileSizeLimit) && saved.fileSizeLimit! > 0) {
    result.fileSizeLimit = saved.fileSizeLimit
  }
  if (typeof saved.imageTransformation === 'boolean') {
    result.imageTransformation = saved.imageTransformation
  }
  if (typeof saved.s3Protocol === 'boolean') result.s3Protocol = saved.s3Protocol
  return result
}

export function validateStorageSettings(
  input: { fileSizeLimit?: unknown; imageTransformation?: unknown; s3Protocol?: unknown },
  current: StorageSettings
): StorageSettings {
  const next = { ...current }
  if (input.fileSizeLimit !== undefined) {
    const limit = Number(input.fileSizeLimit)
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_FILE_SIZE_LIMIT) {
      throw new SettingsError('The upload size limit is a whole number of bytes, from 1 to 500 GB')
    }
    next.fileSizeLimit = limit
  }
  for (const key of ['imageTransformation', 's3Protocol'] as const) {
    if (input[key] === undefined) continue
    if (typeof input[key] !== 'boolean') throw new SettingsError(`${key} must be true or false`)
    next[key] = input[key]
  }
  return next
}

/** The values the storage service is started with, on top of docker-compose.yml. */
export function storageServiceEnv(
  saved: Partial<StorageSettings> | undefined,
  s3Key: { accessKey: string; secretKey: string } | undefined,
  linkKey?: { id: string; secret: string },
  signing?: Signing
): Record<string, string | number | boolean> {
  const env: Record<string, string | number | boolean> = {}
  const settings = pickValid(saved ?? {})
  if (settings.fileSizeLimit !== undefined) {
    env.FILE_SIZE_LIMIT = settings.fileSizeLimit
    // The newer name of the same setting, which the service reads first
    env.UPLOAD_FILE_SIZE_LIMIT = settings.fileSizeLimit
  }
  if (settings.imageTransformation !== undefined) {
    env.ENABLE_IMAGE_TRANSFORMATION = settings.imageTransformation
    env.IMAGE_TRANSFORMATION_ENABLED = settings.imageTransformation
  }
  if (settings.s3Protocol !== undefined) env.S3_PROTOCOL_ENABLED = settings.s3Protocol
  if (s3Key) {
    env.S3_PROTOCOL_ACCESS_KEY_ID = s3Key.accessKey
    env.S3_PROTOCOL_ACCESS_KEY_SECRET = s3Key.secretKey
  }
  if (signing) Object.assign(env, storageKeysEnv(signing))
  if (linkKey || signing) {
    // Storage signs new links with the link key and names it in them. A link without a name is
    // from before, and Storage goes on checking those with the project's JWT secret.
    env.JWT_JWKS = JSON.stringify({
      keys: signing ? keyList(signing) : [],
      ...(linkKey
        ? { urlSigningKey: { kty: 'oct', alg: 'HS512', kid: linkKey.id, k: linkKey.secret } }
        : {}),
    })
  }
  return env
}

/** What a key is sealed for: one project's key does not open as another's. */
export const s3KeyPurpose = (ref: string) => `storage-s3:${ref}`
const linkKeyPurpose = (ref: string) => `storage-link-key:${ref}`

async function readS3Key(): Promise<SavedS3Key | undefined> {
  const saved = await getProjectSetting<SavedS3Key>(currentStack().ref, 'storage_s3')
  return saved?.id && saved.access_key ? saved : undefined
}

/**
 * Brings the current project's storage service in line with what is saved. Does nothing when
 * it already is.
 * @returns whether the service was started again
 */
export async function syncStorageService(): Promise<boolean> {
  const { ref } = currentStack()
  const key = await readS3Key()
  const secret = key ? openSecret(key.secret_key, s3KeyPurpose(ref)) : undefined
  const linkKey = await readLinkKey()
  const linkSecret = linkKey ? openSecret(linkKey.secret, linkKeyPurpose(ref)) : undefined
  return applyStorageEnv(
    storageServiceEnv(
      await readSavedSettings(),
      key && secret ? { accessKey: key.access_key, secretKey: secret } : undefined,
      linkKey && linkSecret ? { id: linkKey.id, secret: linkSecret } : undefined,
      readSigning(ref)
    )
  )
}

// ---------------------------------------------------------------------------
// The key that signs links to private files
// ---------------------------------------------------------------------------
//
// Storage checks a link with one key only, so a change stops every link made with the key
// before it. Until the first change links are signed with the project's JWT secret, and those
// go on working until they expire: only another JWT secret would stop them.

type SavedLinkKey = { id: string; created_at: string; /** Encrypted */ secret: string }

export type LinkKey = { available: boolean; reason?: string; createdAt: string | null }

async function readLinkKey(): Promise<SavedLinkKey | undefined> {
  const saved = await getProjectSetting<SavedLinkKey>(currentStack().ref, 'storage_link_key')
  return saved?.id && saved.secret ? saved : undefined
}

export async function getLinkKey(): Promise<LinkKey> {
  return { available: true, createdAt: (await readLinkKey())?.created_at ?? null }
}

export async function changeLinkKey(): Promise<LinkKey> {
  await newLinkKey()
  await syncStorageService()
  return getLinkKey()
}

/**
 * Gives links a key of their own when they have none, so that they outlive the project's
 * signing secret. The caller brings Storage in line.
 */
export async function ensureLinkKey(): Promise<void> {
  if (!(await readLinkKey())) await newLinkKey()
}

async function newLinkKey() {
  assertStorageSettingsAvailable()
  const saved: SavedLinkKey = {
    id: `url-signing-key-${crypto.randomUUID()}`,
    created_at: new Date().toISOString(),
    secret: sealSecret(crypto.randomBytes(64).toString('base64url'), linkKeyPurpose(currentStack().ref)),
  }
  await setProjectSetting(currentStack().ref, 'storage_link_key', saved)
}

export async function updateStorageSettings(input: {
  fileSizeLimit?: unknown
  imageTransformation?: unknown
  s3Protocol?: unknown
}): Promise<StorageSettings> {
  const current = await getStorageSettings()
  const next = validateStorageSettings(input, current)
  if (currentStack().kind === 'stack' && next.imageTransformation !== current.imageTransformation) {
    throw new SettingsError(
      'Switch Image resizing on or off for this project under Project Settings, General, Services.',
      409
    )
  }
  assertStorageSettingsAvailable()
  await setProjectSetting(currentStack().ref, 'storage', next)
  await syncStorageService()
  return next
}

// ---------------------------------------------------------------------------
// The access key of the S3 address
// ---------------------------------------------------------------------------
//
// The storage service takes one access key from its start values, so there is one at a time.

export async function listS3Keys() {
  const key = await readS3Key()
  return key ? [{ id: key.id, description: key.description, created_at: key.created_at }] : []
}

export async function createS3Key(description: unknown) {
  const text = typeof description === 'string' ? description.trim() : ''
  if (!text || text.length > 200) {
    throw new SettingsError('Give the access key a description of 1 to 200 characters')
  }
  if (await readS3Key()) {
    throw new SettingsError(
      'A project holds one S3 access key at a time. Delete the current key before you create another.',
      409
    )
  }
  assertStorageSettingsAvailable()

  const accessKey = crypto.randomBytes(16).toString('hex')
  const secretKey = crypto.randomBytes(32).toString('hex')
  const saved: SavedS3Key = {
    id: crypto.randomUUID(),
    description: text,
    created_at: new Date().toISOString(),
    access_key: accessKey,
    secret_key: sealSecret(secretKey, s3KeyPurpose(currentStack().ref)),
  }
  await setProjectSetting(currentStack().ref, 'storage_s3', saved)
  await syncStorageService()
  // The only time the secret is shown
  return {
    id: saved.id,
    description: saved.description,
    access_key: accessKey,
    secret_key: secretKey,
  }
}

export async function deleteS3Key(id: string) {
  const key = await readS3Key()
  if (!key || key.id !== id) throw new SettingsError('This access key does not exist', 404)
  await deleteProjectSetting(currentStack().ref, 'storage_s3')
  await syncStorageService()
}
