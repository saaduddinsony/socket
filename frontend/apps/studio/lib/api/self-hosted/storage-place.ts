// Where Storage keeps its files: on this server, or in a bucket of an S3 service.
//
// The place in use is written in storage-place.env beside Storage's other settings
// (storage-settings-files.ts), because that is what Storage reads when it starts. A move writes storage-place.next.env and the
// project helper does the rest (provisioner/storage-move.mjs): copy, check, switch.
// The database holds a copy of the place in use, for when the volume is lost: Storage then
// starts with this server's files, and `syncStoragePlace` moves it back to S3, together with
// anything that was stored here in between.

import crypto from 'node:crypto'
import { isIP } from 'node:net'

import { AddressError, resolveAllowed } from './pipelines/addresses'
import {
  getProjectSetting,
  openSecret,
  sealSecret,
  setProjectSetting,
  SettingsError,
} from './project-settings'
import { callProvisioner, currentStack, ProvisionerError } from './project-stack'
import { SERVICE_CONFIG_UNAVAILABLE, serviceConfigAvailable } from './service-config'
import {
  readPlaceFile,
  removePlaceFile,
  restartStorage,
  writePlaceFile,
} from './storage-settings-files'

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
const placePurpose = () => `storage-place:${currentStack().ref}`

const JOINED_SERVER =
  'This project runs on a joined server, and its files stay on that server for now. A project on the main server can keep its files in S3.'

/** Why the current project's files cannot be moved at all, if so. */
function unavailable(): string | undefined {
  const stack = currentStack()
  if (stack.serverId) return JOINED_SERVER
  if (stack.kind === 'default' && !serviceConfigAvailable()) return SERVICE_CONFIG_UNAVAILABLE
}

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
    // Marks the bucket as this project's, so that two projects or servers never share one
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

const jobPath = () => {
  const { kind, ref } = currentStack()
  return kind === 'default' ? '/storage-files' : `/projects/${ref}/storage-files`
}
const readJob = () => callProvisioner<StorageJob>('GET', jobPath())
const start = (kind: 'check' | 'move' | 'clear') =>
  callProvisioner<StorageJob>('POST', jobPath(), { start: kind })

export async function getStorageLocation(): Promise<StorageLocation> {
  const reason = unavailable()
  if (reason) return { available: false, reason }
  let job: StorageJob
  try {
    job = await readJob()
  } catch (error) {
    if (!(error instanceof ProvisionerError)) throw error
    return { available: false, reason: error.message }
  }
  const inUse = await readPlaceFile('storage-place')
  // Whoever moves the files watches this page. So the new place is written down as soon as
  // the move is over, and not with the scheduler's next round.
  if (inUse && job.state === 'done' && job.kind === 'move') {
    await syncStoragePlace().catch((error) =>
      console.error('The new place of the stored files was not written down yet:', error)
    )
  }
  return {
    available: true,
    s3: placeOf(inUse),
    next: placeOf(await readPlaceFile('storage-place.next')),
    job,
  }
}

async function assertReady() {
  const reason = unavailable()
  if (reason) throw new SettingsError(reason, 503)
  if ((await readJob()).state === 'running') {
    throw new SettingsError('Files are being moved or checked already', 409)
  }
}

/**
 * Storage calls the address from inside this server, where services stand that ask for no key.
 * The default project belongs to whoever runs the server, so only the others are checked.
 * They need https, which none of those services speaks: a name that points somewhere else a
 * moment later gets them nothing. An IP address cannot do that, so it may do without.
 */
async function assertOutsideAddress(endpoint: string) {
  if (currentStack().kind === 'default') return
  const { protocol, hostname } = new URL(endpoint)
  if (protocol !== 'https:' && !isIP(hostname.replace(/^\[|\]$/g, ''))) {
    throw new SettingsError('The address must start with https://')
  }
  try {
    await resolveAllowed(hostname, { refuseOwnNetworks: true })
  } catch (error) {
    if (error instanceof AddressError) throw new SettingsError(error.message)
    throw error
  }
}

/** The same for every bucket this project ever uses, so that it recognises its own. */
async function serverId(): Promise<string> {
  const inUse = (await readPlaceFile('storage-place')) ?? (await readPlaceFile('storage-place.next'))
  if (inUse?.SOCKET_STORAGE_SERVER_ID) return inUse.SOCKET_STORAGE_SERVER_ID
  const { ref } = currentStack()
  const saved = await getProjectSetting<{ server?: string }>(ref, 'storage_place')
  if (saved?.server) return saved.server
  const server = crypto.randomUUID()
  // The scheduler looks after the place of every project that has this setting
  await setProjectSetting(ref, 'storage_place', { kind: 'file', server } satisfies SavedPlace)
  return server
}

/** Writes down where the files should go and tries the connection. Nothing moves yet. */
export async function checkS3(input: Record<string, unknown>) {
  await assertReady()
  if (placeOf(await readPlaceFile('storage-place'))) {
    throw new SettingsError(
      'The files are in an S3 bucket already. Move them back to this server before you choose another one.',
      409
    )
  }
  const place = parseS3Input(input)
  await assertOutsideAddress(place.endpoint)
  const server = await serverId()
  await writePlaceFile('storage-place.next', {
    ...placeValues(place, server),
    // For the check and the copy only (storage-move.mjs)
    ...(input.takeOver === true ? { SOCKET_STORAGE_TAKE_OVER: 'yes' } : {}),
  })
  return start('check')
}

export async function startMove(to: 's3' | 'here') {
  await assertReady()
  const outside = placeOf(await readPlaceFile('storage-place'))
  if (to === 'here') {
    if (!outside) throw new SettingsError('The files are on this server already', 409)
    await writePlaceFile('storage-place.next', here(await serverId()))
  } else {
    if (outside) throw new SettingsError('The files are in an S3 bucket already', 409)
    if (!placeOf(await readPlaceFile('storage-place.next'))) {
      throw new SettingsError('Check the connection to an S3 bucket first', 409)
    }
  }
  return start('move')
}

/** Removes the copy on this server that a move to S3 left behind. */
export async function clearLocalCopy() {
  await assertReady()
  if (!placeOf(await readPlaceFile('storage-place'))) {
    throw new SettingsError('The files are only on this server, so there is no copy to remove', 409)
  }
  return start('clear')
}

export async function stopMove() {
  return callProvisioner('DELETE', jobPath())
}

/** Forgets what the form was filled in with, the secret key included. */
export async function forgetNext() {
  await assertReady()
  await removePlaceFile('storage-place.next')
}

/** Another access key for the bucket in use. It is tried before Storage gets it. */
export async function changeAccessKey(input: Record<string, unknown>, waitMs = 1000) {
  await assertReady()
  const current = await readPlaceFile('storage-place')
  const place = placeOf(current)
  if (!current || !place) throw new SettingsError('The files are on this server', 409)
  const { accessKey, secretKey } = parseS3Input({ ...place, ...input, endpoint: place.endpoint })
  const values = { ...current, AWS_ACCESS_KEY_ID: accessKey, AWS_SECRET_ACCESS_KEY: secretKey }
  await writePlaceFile('storage-place.next', values)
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
    await writePlaceFile('storage-place', values)
  } finally {
    await removePlaceFile('storage-place.next')
  }
  await savePlace(values)
  await restartStorage(values)
}

async function savePlace(values: FileValues) {
  const place = placeOf(values)
  const saved: SavedPlace = place
    ? {
        kind: 's3',
        ...place,
        server: values.SOCKET_STORAGE_SERVER_ID,
        secret: sealSecret(values.AWS_SECRET_ACCESS_KEY, placePurpose()),
      }
    : { kind: 'file', server: values.SOCKET_STORAGE_SERVER_ID }
  await setProjectSetting(currentStack().ref, 'storage_place', saved)
}

function sameAsSaved(values: FileValues, saved: SavedPlace | undefined) {
  const place = placeOf(values)
  if (!place) return saved?.kind === 'file' && saved.server === values.SOCKET_STORAGE_SERVER_ID
  return (
    saved?.kind === 's3' &&
    saved.server === values.SOCKET_STORAGE_SERVER_ID &&
    (Object.keys(place) as (keyof S3Place)[]).every((key) => saved[key] === place[key]) &&
    openSecret(saved.secret, placePurpose()) === values.AWS_SECRET_ACCESS_KEY
  )
}

const RETRY_AFTER_MS = 5 * 60 * 1000
const failedAt = new Map<string, number>()

/**
 * Keeps the file and the database in step for the current project. Run by the scheduler
 * every minute.
 * @returns whether something was put back
 */
export async function syncStoragePlace(now = Date.now()): Promise<boolean> {
  if (unavailable()) return false
  const { ref } = currentStack()
  const saved = await getProjectSetting<SavedPlace>(ref, 'storage_place')
  const values = await readPlaceFile('storage-place')
  // Nobody has ever moved the files: the helper need not be asked
  if (!values && saved?.kind !== 's3') return false

  // What Storage really works with wins, also over a restored older database: the files
  // of that time were copied to the place in use, or never left it.
  if (values) {
    if (sameAsSaved(values, saved)) return false
    await savePlace(values)
    return true
  }

  if (saved?.kind !== 's3' || now - (failedAt.get(ref) ?? 0) < RETRY_AFTER_MS) return false
  const job = await readJob()
  if (job.state === 'running') return false
  // Set before the attempt: a move that keeps failing must not stop Storage every minute
  failedAt.set(ref, now)
  const secretKey = openSecret(saved.secret, placePurpose())
  if (!secretKey) {
    throw new SettingsError(
      'The files are in an S3 bucket, but its secret key cannot be read any more. Enter it again under Storage, Settings.',
      500
    )
  }
  await writePlaceFile('storage-place.next', placeValues({ ...saved, secretKey }, saved.server))
  await start('move')
  return true
}
