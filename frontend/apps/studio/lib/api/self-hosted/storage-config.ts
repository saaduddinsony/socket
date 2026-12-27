// Storage settings saved in Studio: the upload size limit, image resizing, and the access
// key of the S3 address.
//
// The storage service reads these when it starts. Saving writes them for the service
// (service-config.ts) and starts it again, which takes a few seconds.

import crypto from 'node:crypto'

import { currentStack, runWithDefaultStack } from './project-stack'
import {
  deleteProjectSetting,
  getProjectSetting,
  openSecret,
  sealSecret,
  setProjectSetting,
  SettingsError,
} from './project-settings'
import { applyServiceEnv, serviceConfigAvailable } from './service-config'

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

const OWN_STACK_ONLY_DEFAULT =
  'On a project with a stack of its own these storage settings cannot be changed yet. They can be changed on the default project.'

/** What docker-compose.yml starts the storage service with. */
export function baseStorageSettings(): StorageSettings {
  const limit = Number(env.SOCKET_STORAGE_FILE_SIZE_LIMIT)
  return {
    fileSizeLimit: Number.isInteger(limit) && limit > 0 ? limit : 52428800,
    // A project's own storage has no image resizer
    imageTransformation: currentStack().kind === 'default',
    s3Protocol: true,
  }
}

function assertDefaultProject() {
  if (currentStack().kind !== 'default') throw new SettingsError(OWN_STACK_ONLY_DEFAULT)
}

export async function getStorageSettings(): Promise<StorageSettings> {
  const base = baseStorageSettings()
  if (currentStack().kind !== 'default') return base
  const saved = await getProjectSetting<Partial<StorageSettings>>('default', 'storage')
  return { ...base, ...pickValid(saved ?? {}) }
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
  linkKey?: { id: string; secret: string }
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
  if (linkKey) {
    // Storage signs new links with this key and names it in them. A link without a name is
    // from before, and Storage goes on checking those with the project's JWT secret.
    env.JWT_JWKS = JSON.stringify({
      keys: [],
      urlSigningKey: { kty: 'oct', alg: 'HS512', kid: linkKey.id, k: linkKey.secret },
    })
  }
  return env
}

/** There is one, for the default project. */
export const S3_KEY_PURPOSE = 'storage-s3:default'
const LINK_KEY_PURPOSE = 'storage-link-key:default'

async function readS3Key(): Promise<SavedS3Key | undefined> {
  const saved = await getProjectSetting<SavedS3Key>('default', 'storage_s3')
  return saved?.id && saved.access_key ? saved : undefined
}

/**
 * Brings the storage service in line with what is saved. Does nothing when it already is.
 * @returns whether the service was started again
 */
export async function syncStorageService(): Promise<boolean> {
  return runWithDefaultStack(async () => {
    const saved = await getProjectSetting<Partial<StorageSettings>>('default', 'storage')
    const key = await readS3Key()
    const secret = key ? openSecret(key.secret_key, S3_KEY_PURPOSE) : undefined
    const linkKey = await readLinkKey()
    const linkSecret = linkKey ? openSecret(linkKey.secret, LINK_KEY_PURPOSE) : undefined
    return applyServiceEnv(
      'storage',
      storageServiceEnv(
        saved,
        key && secret ? { accessKey: key.access_key, secretKey: secret } : undefined,
        linkKey && linkSecret ? { id: linkKey.id, secret: linkSecret } : undefined
      )
    )
  })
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
  const saved = await getProjectSetting<SavedLinkKey>('default', 'storage_link_key')
  return saved?.id && saved.secret ? saved : undefined
}

export async function getLinkKey(): Promise<LinkKey> {
  if (currentStack().kind !== 'default') {
    return { available: false, reason: OWN_STACK_ONLY_DEFAULT, createdAt: null }
  }
  return { available: true, createdAt: (await readLinkKey())?.created_at ?? null }
}

export async function changeLinkKey(): Promise<LinkKey> {
  assertDefaultProject()
  if (!serviceConfigAvailable()) await syncStorageService() // throws the reason
  const saved: SavedLinkKey = {
    id: `url-signing-key-${crypto.randomUUID()}`,
    created_at: new Date().toISOString(),
    secret: sealSecret(crypto.randomBytes(64).toString('base64url'), LINK_KEY_PURPOSE),
  }
  await setProjectSetting('default', 'storage_link_key', saved)
  await syncStorageService()
  return getLinkKey()
}

export async function updateStorageSettings(input: {
  fileSizeLimit?: unknown
  imageTransformation?: unknown
  s3Protocol?: unknown
}): Promise<StorageSettings> {
  assertDefaultProject()
  const next = validateStorageSettings(input, await getStorageSettings())
  if (!serviceConfigAvailable()) await syncStorageService() // throws the reason
  await setProjectSetting('default', 'storage', next)
  await syncStorageService()
  return next
}

// ---------------------------------------------------------------------------
// The access key of the S3 address
// ---------------------------------------------------------------------------
//
// The storage service takes one access key from its start values, so there is one at a time.

export async function listS3Keys() {
  if (currentStack().kind !== 'default') return []
  const key = await readS3Key()
  return key ? [{ id: key.id, description: key.description, created_at: key.created_at }] : []
}

export async function createS3Key(description: unknown) {
  assertDefaultProject()
  const text = typeof description === 'string' ? description.trim() : ''
  if (!text || text.length > 200) {
    throw new SettingsError('Give the access key a description of 1 to 200 characters')
  }
  if (await readS3Key()) {
    throw new SettingsError(
      'This server holds one S3 access key at a time. Delete the current key before you create another.',
      409
    )
  }
  if (!serviceConfigAvailable()) await syncStorageService() // throws the reason

  const accessKey = crypto.randomBytes(16).toString('hex')
  const secretKey = crypto.randomBytes(32).toString('hex')
  const saved: SavedS3Key = {
    id: crypto.randomUUID(),
    description: text,
    created_at: new Date().toISOString(),
    access_key: accessKey,
    secret_key: sealSecret(secretKey, S3_KEY_PURPOSE),
  }
  await setProjectSetting('default', 'storage_s3', saved)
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
  assertDefaultProject()
  const key = await readS3Key()
  if (!key || key.id !== id) throw new SettingsError('This access key does not exist', 404)
  await deleteProjectSetting('default', 'storage_s3')
  await syncStorageService()
}
