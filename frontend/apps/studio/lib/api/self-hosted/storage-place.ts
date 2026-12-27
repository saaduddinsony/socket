// Where Storage keeps its files: on this server, or in a bucket of an S3 service.
//
// The place in use is written in storage-place.env of the service-config volume, because
// that is what Storage reads when it starts. A move writes storage-place.next.env and the
// project helper does the rest (provisioner/storage-move.mjs): copy, check, switch.
// The database holds a copy of the place in use, for when the volume is lost: Storage then
// starts with this server's files, and `syncStoragePlace` moves it back to S3, together with
// anything that was stored here in between.

import crypto from 'node:crypto'

import {
  getProjectSetting,
  openSecret,
  sealSecret,
  setProjectSetting,
  SettingsError,
} from './project-settings'
import {
  callProvisioner,
  currentStack,
  ProvisionerError,
  runWithDefaultStack,
} from './project-stack'
import {
  readServiceFile,
  removeServiceFile,
  restartService,
  SERVICE_CONFIG_UNAVAILABLE,
  serviceConfigAvailable,
  writeServiceFile,
} from './service-config'

export type S3Place = {
  endpoint: string
  region: string
  bucket: string
  pathStyle: boolean
  accessKey: string
}

export type StorageJob = {
  state: 'idle' | 'running' | 'done' | 'failed'
  kind?: 'check' | 'move' | 'clear' | 'sweep' | 'settle'
  step?: 'check' | 'copy' | 'finish' | 'sweep' | 'clear' | 'settle'
  progress?: { files: number; ofFiles: number; bytes: number; ofBytes: number }
  result?: Record<string, number | boolean | string>
  error?: string
  startedAt?: string
  endedAt?: string
}

export type StorageLocation =
  | { available: false; reason: string }
  | {
      available: true
      /** null: on this server */
      s3: S3Place | null
      /** What the form was filled in with last, while the files are not there */
      next: S3Place | null
      job: StorageJob
    }

type SavedPlace =
  | { kind: 'file'; server?: string }
  | (S3Place & { kind: 's3'; server: string; secret: string })

type FileValues = Record<string, string>

/** What the secret key is sealed for, see sealSecret */
const PLACE_PURPOSE = 'storage-place:default'

const OWN_STACK =
  'The files of a project with a stack of its own stay on this server for now. Only the default project can keep its files in S3.'

const text = (value: unknown, name: string, max: number) => {
  const trimmed = typeof value === 'string' ? value.trim() : ''
  if (!trimmed) throw new SettingsError(`${name} is missing`)
  if (trimmed.length > max || /[\s\p{Cc}]/u.test(trimmed)) {
    throw new SettingsError(`${name} is not valid`)
  }
  return trimmed
}

/** Checks what the form sends. The address may be left out for Amazon S3. */
export function parseS3Input(input: Record<string, unknown>): S3Place & { secretKey: string } {
  const region = text(input.region, 'The region', 64)
  if (!/^[A-Za-z0-9_-]+$/.test(region)) throw new SettingsError('The region is not valid')
  const bucket = text(input.bucket, 'The bucket name', 255)
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]+$/.test(bucket)) {
    throw new SettingsError('The bucket name is not valid')
  }
  const given = typeof input.endpoint === 'string' ? input.endpoint.trim() : ''
  let endpoint = given ? '' : `https://s3.${region}.amazonaws.com`
  if (given) {
    let url: URL
    try {
      url = new URL(given)
    } catch {
      throw new SettingsError('The address is not valid. It starts with https://')
    }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) {
      throw new SettingsError('The address is not valid. It starts with https://')
    }
    if (url.pathname !== '/' || url.search || url.hash) {
      throw new SettingsError(
        'Give the address of the service only, without the bucket or anything else after it'
      )
    }
    endpoint = url.origin
  }
  return {
    endpoint,
    region,
    bucket,
    pathStyle: input.pathStyle === true,
    accessKey: text(input.accessKey, 'The access key', 256),
    secretKey: text(input.secretKey, 'The secret key', 512),
  }
}

/** What Storage reads. The names are Storage's own, except the last one. */
export function placeValues(place: S3Place & { secretKey: string }, server: string): FileValues {
  const amazon = /(^|\.)amazonaws\.com(\.cn)?$/.test(new URL(place.endpoint).hostname)
  return {
    STORAGE_BACKEND: 's3',
    STORAGE_S3_BUCKET: place.bucket,
    STORAGE_S3_ENDPOINT: place.endpoint,
    STORAGE_S3_REGION: place.region,
    STORAGE_S3_FORCE_PATH_STYLE: String(place.pathStyle),
    // Not every other service understands the newer checksums that Amazon's library adds
    ...(amazon ? {} : { STORAGE_S3_REQUEST_CHECKSUM_CALCULATION: 'WHEN_REQUIRED' }),
    ...(amazon ? {} : { STORAGE_S3_RESPONSE_CHECKSUM_VALIDATION: 'WHEN_REQUIRED' }),
    AWS_ACCESS_KEY_ID: place.accessKey,
    AWS_SECRET_ACCESS_KEY: place.secretKey,
    // Marks the bucket as this server's, so that two servers never share one
    SOCKET_STORAGE_SERVER_ID: server,
  }
}

/** This server. It keeps its ID, or it would take its own bucket for another server's later. */
const here = (server: string): FileValues => ({
  STORAGE_BACKEND: 'file',
  SOCKET_STORAGE_SERVER_ID: server,
})

/** The place without its secret, for the page. */
export function placeOf(values: FileValues | undefined): S3Place | null {
  if (values?.STORAGE_BACKEND !== 's3') return null
  return {
    endpoint: values.STORAGE_S3_ENDPOINT,
    region: values.STORAGE_S3_REGION,
    bucket: values.STORAGE_S3_BUCKET,
    pathStyle: values.STORAGE_S3_FORCE_PATH_STYLE === 'true',
    accessKey: values.AWS_ACCESS_KEY_ID,
  }
}

const readJob = () => callProvisioner<StorageJob>('GET', '/storage-files')
const start = (kind: 'check' | 'move' | 'clear') =>
  callProvisioner<StorageJob>('POST', '/storage-files', { start: kind })

export async function getStorageLocation(): Promise<StorageLocation> {
  if (currentStack().kind !== 'default') return { available: false, reason: OWN_STACK }
  if (!serviceConfigAvailable()) return { available: false, reason: SERVICE_CONFIG_UNAVAILABLE }
  let job: StorageJob
  try {
    job = await readJob()
  } catch (error) {
    if (!(error instanceof ProvisionerError)) throw error
    return { available: false, reason: error.message }
  }
  return {
    available: true,
    s3: placeOf(readServiceFile('storage-place')),
    next: placeOf(readServiceFile('storage-place.next')),
    job,
  }
}

async function assertReady() {
  if (currentStack().kind !== 'default') throw new SettingsError(OWN_STACK)
  if (!serviceConfigAvailable()) throw new SettingsError(SERVICE_CONFIG_UNAVAILABLE, 503)
  if ((await readJob()).state === 'running') {
    throw new SettingsError('Files are being moved or checked already', 409)
  }
}

/** The same for every bucket this server ever uses, so that it recognises its own. */
async function serverId(): Promise<string> {
  const inUse = readServiceFile('storage-place') ?? readServiceFile('storage-place.next')
  if (inUse?.SOCKET_STORAGE_SERVER_ID) return inUse.SOCKET_STORAGE_SERVER_ID
  const saved = await getProjectSetting<{ server?: string }>('default', 'storage_place')
  return saved?.server ?? crypto.randomUUID()
}

/** Writes down where the files should go and tries the connection. Nothing moves yet. */
export async function checkS3(input: Record<string, unknown>) {
  await assertReady()
  if (placeOf(readServiceFile('storage-place'))) {
    throw new SettingsError(
      'The files are in an S3 bucket already. Move them back to this server before you choose another one.',
      409
    )
  }
  const server = await serverId()
  writeServiceFile('storage-place.next', {
    ...placeValues(parseS3Input(input), server),
    // For the check and the copy only (storage-move.mjs)
    ...(input.takeOver === true ? { SOCKET_STORAGE_TAKE_OVER: 'yes' } : {}),
  })
  return start('check')
}

export async function startMove(to: 's3' | 'here') {
  await assertReady()
  const outside = placeOf(readServiceFile('storage-place'))
  if (to === 'here') {
    if (!outside) throw new SettingsError('The files are on this server already', 409)
    writeServiceFile('storage-place.next', here(await serverId()))
  } else {
    if (outside) throw new SettingsError('The files are in an S3 bucket already', 409)
    if (!placeOf(readServiceFile('storage-place.next'))) {
      throw new SettingsError('Check the connection to an S3 bucket first', 409)
    }
  }
  return start('move')
}

/** Removes the copy on this server that a move to S3 left behind. */
export async function clearLocalCopy() {
  await assertReady()
  if (!placeOf(readServiceFile('storage-place'))) {
    throw new SettingsError('The files are only on this server, so there is no copy to remove', 409)
  }
  return start('clear')
}

export async function stopMove() {
  if (currentStack().kind !== 'default') throw new SettingsError(OWN_STACK)
  return callProvisioner('DELETE', '/storage-files')
}

/** Forgets what the form was filled in with, the secret key included. */
export async function forgetNext() {
  await assertReady()
  removeServiceFile('storage-place.next')
}

/** Another access key for the bucket in use. It is tried before Storage gets it. */
export async function changeAccessKey(input: Record<string, unknown>, waitMs = 1000) {
  await assertReady()
  const current = readServiceFile('storage-place')
  const place = placeOf(current)
  if (!current || !place) throw new SettingsError('The files are on this server', 409)
  const { accessKey, secretKey } = parseS3Input({ ...place, ...input, endpoint: place.endpoint })
  const values = { ...current, AWS_ACCESS_KEY_ID: accessKey, AWS_SECRET_ACCESS_KEY: secretKey }
  writeServiceFile('storage-place.next', values)
  try {
    await start('check')
    let job = await readJob()
    for (let i = 0; job.state === 'running' && i < 90; i++) {
      await new Promise((resolve) => setTimeout(resolve, waitMs))
      job = await readJob()
    }
    if (job.state !== 'done') {
      throw new SettingsError(job.error ?? 'The S3 service did not answer in time')
    }
    writeServiceFile('storage-place', values)
  } finally {
    removeServiceFile('storage-place.next')
  }
  await savePlace(values)
  await restartService('storage')
}

const PLACE_PURPOSE = 'storage-place:default'

async function savePlace(values: FileValues) {
  const place = placeOf(values)
  const saved: SavedPlace = place
    ? {
        kind: 's3',
        ...place,
        server: values.SOCKET_STORAGE_SERVER_ID,
        secret: sealSecret(values.AWS_SECRET_ACCESS_KEY, PLACE_PURPOSE),
      }
    : { kind: 'file', server: values.SOCKET_STORAGE_SERVER_ID }
  await setProjectSetting('default', 'storage_place', saved)
}

function sameAsSaved(values: FileValues, saved: SavedPlace | undefined) {
  const place = placeOf(values)
  if (!place) return saved?.kind === 'file' && saved.server === values.SOCKET_STORAGE_SERVER_ID
  return (
    saved?.kind === 's3' &&
    saved.server === values.SOCKET_STORAGE_SERVER_ID &&
    (Object.keys(place) as (keyof S3Place)[]).every((key) => saved[key] === place[key]) &&
    openSecret(saved.secret, PLACE_PURPOSE) === values.AWS_SECRET_ACCESS_KEY
  )
}

const RETRY_AFTER_MS = 5 * 60 * 1000
let failedAt = 0

/**
 * Keeps the file and the database in step. Run by the scheduler every minute.
 * @returns whether something was put back
 */
export async function syncStoragePlace(now = Date.now()): Promise<boolean> {
  return runWithDefaultStack(async () => {
    if (!serviceConfigAvailable()) return false
    const saved = await getProjectSetting<SavedPlace>('default', 'storage_place')
    const values = readServiceFile('storage-place')
    // Nobody has ever moved the files: the helper need not be asked
    if (!values && saved?.kind !== 's3') return false

    // What Storage really works with wins, also over a restored older database: the files
    // of that time were copied to the place in use, or never left it.
    if (values) {
      if (sameAsSaved(values, saved)) return false
      await savePlace(values)
      return true
    }

    if (saved?.kind !== 's3' || now - failedAt < RETRY_AFTER_MS) return false
    const job = await readJob()
    if (job.state === 'running') return false
    // Set before the attempt: a move that keeps failing must not stop Storage every minute
    failedAt = now
    const secretKey = openSecret(saved.secret, PLACE_PURPOSE)
    if (!secretKey) {
      throw new SettingsError(
        'The files are in an S3 bucket, but its secret key cannot be read any more. Enter it again under Storage, Settings.',
        500
      )
    }
    writeServiceFile('storage-place.next', placeValues({ ...saved, secretKey }, saved.server))
    await start('move')
    return true
  })
}
