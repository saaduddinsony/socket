// Who approved a connection, and whether that approval still stands.
//
// Today a Socket dashboard has one shared login, so the approver is "whoever holds the
// dashboard login". The approval is tied to that login as it was at the time: changing the
// dashboard password (or the server's JWT secret) ends every connection made before, the same
// way it signs every browser out. When members get logins of their own, this file is the one
// place that changes: `approverOf` returns the member, and `mayApprove` asks their role.
//
// What a connection stores is a random "login generation", never anything worked out from
// the password. The generation lives in a small file outside the database, next to a slow,
// salted check value that tells Studio after a restart whether the login is still the same.
// So neither the database nor a backup of it holds anything a password could be guessed from.

import { randomBytes, scryptSync } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { isDashboardAuthEnabled, safeEqual } from '../dashboard-auth'

export type Approver = {
  /** Stored with the connection and shown in the list of connected apps */
  id: string
  label: string
  /** Changes when the login behind the approval changes */
  stamp: string
}

type LoginState = { generation: string; salt: string; check: string }

const STATE_FILE = '.socket-app-sign-in.json'

/** A folder only Studio reads and writes, kept through restarts and updates. */
const stateFile = () => {
  const folder = process.env.SOCKET_SIGN_IN_STATE_DIR || process.env.SNIPPETS_MANAGEMENT_FOLDER
  return folder ? path.join(folder, STATE_FILE) : null
}

// About a tenth of a second per try: nothing for the one check Studio makes after a start,
// far too slow for guessing passwords should the file ever leak
const slowCheck = (login: string, salt: string) =>
  scryptSync(login, Buffer.from(salt, 'hex'), 32, {
    N: 1 << 15,
    r: 8,
    p: 1,
    maxmem: 1 << 26,
  }).toString('hex')

function readState(file: string): LoginState | null {
  try {
    const state = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LoginState>
    const hex = (value: unknown, length: number): value is string =>
      typeof value === 'string' && value.length === length && /^[0-9a-f]+$/.test(value)
    if (hex(state.generation, 48) && hex(state.salt, 32) && hex(state.check, 64)) {
      return state as LoginState
    }
  } catch {
    // No file yet, or one that cannot be read: a new generation is started below
  }
  return null
}

function writeState(file: string, state: LoginState): boolean {
  try {
    const draft = `${file}.${process.pid}.tmp`
    fs.writeFileSync(draft, JSON.stringify(state), { mode: 0o600 })
    fs.renameSync(draft, file)
    return true
  } catch {
    return false
  }
}

const shared = globalThis as unknown as {
  __socketLoginGeneration?: { login: string; file: string | null; generation: string }
}

/**
 * The generation of the dashboard login in use now. Worked out once per start of Studio. When
 * the file cannot be kept, the generation lives in memory only, so connections then end when
 * Studio restarts: safe, and a reason to give Studio a folder it can write.
 */
function loginGeneration(): string | null {
  const username = process.env.DASHBOARD_USERNAME
  const password = process.env.DASHBOARD_PASSWORD
  if (!username || !password) return null
  const login = JSON.stringify([username, password, process.env.AUTH_JWT_SECRET ?? ''])
  const file = stateFile()
  const known = shared.__socketLoginGeneration
  if (known && known.login === login && known.file === file) return known.generation

  const kept = file ? readState(file) : null
  let generation: string
  if (kept && safeEqual(kept.check, slowCheck(login, kept.salt))) {
    generation = kept.generation
  } else {
    generation = randomBytes(24).toString('hex')
    const salt = randomBytes(16).toString('hex')
    const saved = file
      ? writeState(file, { generation, salt, check: slowCheck(login, salt) })
      : false
    if (!saved) {
      console.warn(
        'Sign in with Socket: the login state could not be saved, so connected apps will have to sign in again after Studio restarts.'
      )
    }
  }
  shared.__socketLoginGeneration = { login, file, generation }
  return generation
}

/** For tests: forget what this process worked out. */
export const forgetLoginGeneration = () => {
  delete shared.__socketLoginGeneration
}

/**
 * The person behind a request that passed the dashboard login. Null when this server has no
 * dashboard login at all: then anyone who reaches it could approve, so nobody can.
 */
export function approverOf(_request?: unknown): Approver | null {
  if (!isDashboardAuthEnabled()) return null
  const stamp = loginGeneration()
  if (!stamp) return null
  return { id: 'dashboard', label: process.env.DASHBOARD_USERNAME as string, stamp }
}

/** Whether this person may let an app into this project, to read or also to write. */
export function mayApprove(_approver: Approver, _projectRef: string, _write: boolean): boolean {
  return true
}

/** Whether the login that approved a connection is still the login of this server. */
export function approvalStillStands(stamp: string | null | undefined): boolean {
  const current = loginGeneration()
  return !!current && !!stamp && safeEqual(stamp, current)
}
