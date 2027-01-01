// Where the signing keys of projects are kept: sealed, in a file next to this server's own key.
//
// Not only in the database, because a restore of the first project's database puts the tables
// of the whole server back to an earlier day. A secret that was retired since then must not
// come back with it. The database holds a copy (project_settings, `signing`), which is in the
// backups and is used on a server that does not have the file. The later change wins.
//
// Read on nearly every request and without waiting, so that everything which asks for a
// project's keys gets the ones in use.

import fs from 'node:fs'
import path from 'node:path'

import { hasServerKey, openRecord, sealRecord } from '../server-keys'
import type { Signing } from './state'

const FILE = 'signing.json'

export type SealedSigning = {
  changedAt: string
  sealed: string
  /** Whether every service was brought to it. Only in the file. */
  applied?: boolean
}
type SigningFile = { version: 1; projects: Record<string, SealedSigning> }

// Read when used, so that tests can set them
const env: NodeJS.ProcessEnv = process.env

const shared = globalThis as unknown as {
  __socketSigning?: { file: string; stamp: string; projects: SigningFile['projects'] }
  __socketSigningOpen?: Map<string, { sealed: string; signing: Signing | undefined }>
}

const filePath = () => (env.SOCKET_BACKUP_DIR ? path.join(env.SOCKET_BACKUP_DIR, FILE) : undefined)

const purpose = (ref: string) => `signing:${ref}`

/** Whether this server can keep signing keys: it has its own key to seal them with. */
export const canKeepSigning = () => !!filePath() && hasServerKey()

function readProjects(): SigningFile['projects'] {
  const file = filePath()
  if (!file) return {}
  let stamp: string
  try {
    const { mtimeMs, size, ino } = fs.statSync(file)
    stamp = `${mtimeMs}:${size}:${ino}`
  } catch (error: any) {
    if (error?.code === 'ENOENT') return {}
    throw error
  }
  const known = shared.__socketSigning
  if (known?.file === file && known.stamp === stamp) return known.projects
  const { projects } = JSON.parse(fs.readFileSync(file, 'utf8')) as SigningFile
  shared.__socketSigning = { file, stamp, projects }
  return projects
}

export function openSigning(ref: string, stored: SealedSigning | undefined): Signing | undefined {
  if (!stored?.sealed) return undefined
  const opened = (shared.__socketSigningOpen ??= new Map())
  const known = opened.get(ref)
  if (known?.sealed === stored.sealed) return known.signing
  const text = openRecord(stored.sealed, purpose(ref))
  const signing = text ? (JSON.parse(text) as Signing) : undefined
  // Not remembered when it cannot be opened: the key for it may come with the next restore
  if (signing) opened.set(ref, { sealed: stored.sealed, signing })
  return signing
}

/** The signing keys of a project, or undefined while it has the ones it was made with. */
export function readSigning(ref: string): Signing | undefined {
  return openSigning(ref, readProjects()[ref])
}

export const storedSigning = (ref: string): SealedSigning | undefined => readProjects()[ref]
export const refsWithSigning = (): string[] => Object.keys(readProjects())

function writeProjects(projects: SigningFile['projects']) {
  const file = filePath()
  if (!file) throw new Error('This server has no folder for its own keys')
  const draft = `${file}.${process.pid}.tmp`
  fs.writeFileSync(draft, JSON.stringify({ version: 1, projects } satisfies SigningFile), {
    mode: 0o600,
  })
  fs.renameSync(draft, file)
  shared.__socketSigning = undefined
}

export function sealSigning(ref: string, signing: Signing): SealedSigning {
  const sealed = sealRecord(JSON.stringify(signing), purpose(ref))
  if (!sealed) throw new Error('This server has no key of its own to seal secrets with')
  return { changedAt: signing.changedAt, sealed }
}

export function keepSigning(ref: string, stored: SealedSigning) {
  writeProjects({ ...readProjects(), [ref]: stored })
}

export function dropSigning(ref: string) {
  const { [ref]: dropped, ...rest } = readProjects()
  if (dropped) writeProjects(rest)
}

export function forgetSigningForTests() {
  delete shared.__socketSigning
  delete shared.__socketSigningOpen
}
