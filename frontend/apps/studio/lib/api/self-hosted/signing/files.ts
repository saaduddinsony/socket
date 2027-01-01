// The signing keys as files, for the services that read them from one.
//
// Auth reads every *.env file of a project's settings folder, again when one changes. The
// other services of the default project find theirs in a volume of its own, because their
// settings come from docker-compose.yml and .env, which Socket cannot write (see keys-init
// in docker-compose.yml). All of it is made from signing.json (store.ts), so none of these
// files is a thing to lose.

import fs from 'node:fs'
import path from 'node:path'

import { quoteEnvValue } from '../auth-config'
import { SettingsError } from '../project-settings'
import { renderEnvFile } from '../service-config'
import {
  acceptedKeys,
  keyList,
  keyListForAuth,
  plainSecret,
  type Signing,
  signingForHelper,
} from './state'

// Read when used, so that tests can set them
const env: NodeJS.ProcessEnv = process.env

/** After the address (40) and the settings of the Auth pages (50) */
export const AUTH_KEYS_FILE = '60-keys.env'

/**
 * Auth signs with the key marked for it and names it in the token. A token without a name is
 * checked with the plain secret.
 */
export function authKeysFile(signing: Signing): string {
  return [
    '# Written by Socket Studio. The keys are changed under Settings > JWT keys.',
    `GOTRUE_JWT_SECRET=${quoteEnvValue(plainSecret(signing))}`,
    `GOTRUE_JWT_KEYS=${quoteEnvValue(JSON.stringify(keyListForAuth(signing)))}`,
    '',
  ].join('\n')
}

/** What Storage checks tokens with, and the keys it works with itself. */
export function storageKeysEnv(signing: Signing) {
  return {
    AUTH_JWT_SECRET: plainSecret(signing),
    PGRST_JWT_SECRET: plainSecret(signing),
    ANON_KEY: signing.current.anonKey,
    SERVICE_KEY: signing.current.serviceKey,
  }
}

/** A text in PostgREST's settings file: a dollar sign is written twice there. */
const postgrestText = (text: string) => text.replace(/[\\"]/g, '\\$&').replaceAll('$', '$$$$')

/** Every file of the default project's key volume, by name. */
export function projectKeyFiles(signing: Signing): Record<string, string> {
  const [older] = acceptedKeys(signing)
  const { keys: _, ...forServices } = signingForHelper(signing)!
  return {
    'data-api': JSON.stringify({ keys: keyList(signing) }),
    // For SQL that signs tokens of its own
    'data-api.conf': `app.settings.jwt_secret = "${postgrestText(signing.current.secret)}"\n`,
    // Realtime's management takes one secret, and starts with it. The list is what it writes for
    // the project on every start, so that it takes every accepted key from its first moment on.
    'realtime.env': renderEnvFile({
      API_JWT_JWKS: JSON.stringify({ keys: keyList(signing) }),
      API_JWT_SECRET: older.secret,
      METRICS_JWT_SECRET: older.secret,
    }),
    // For its health check, as curl reads settings
    'realtime-check': `header = "Authorization: Bearer ${older.anonKey}"\n`,
    // Read by the AI service and the functions runtime. The last one: the start of a server
    // looks at it to tell whether the others are there.
    'keys.json': JSON.stringify(forServices),
  }
}

const keysDir = () => env.SOCKET_PROJECT_KEYS_DIR

export function canWriteProjectKeys(): boolean {
  const dir = keysDir()
  if (!dir) return false
  try {
    fs.accessSync(dir, fs.constants.W_OK)
    return true
  } catch {
    return false
  }
}

/** Writes a file in one step. Returns whether it was different before. */
export function writeKeyFile(file: string, text: string): boolean {
  let before: string | undefined
  try {
    before = fs.readFileSync(file, 'utf8')
  } catch (error: any) {
    if (error?.code !== 'ENOENT') throw error
  }
  if (before === text) return false
  // The services run as other users
  fs.writeFileSync(`${file}.tmp`, text, { mode: 0o644 })
  fs.renameSync(`${file}.tmp`, file)
  return true
}

/** Writes the files of the default project's volume. Returns the names of those that changed. */
export function writeProjectKeys(signing: Signing): string[] {
  const dir = keysDir()
  if (!dir || !canWriteProjectKeys()) throw new SettingsError(NEEDS_UPDATE, 503)
  return Object.entries(projectKeyFiles(signing))
    .filter(([name, text]) => writeKeyFile(path.join(dir, name), text))
    .map(([name]) => name)
}

/** The secret that Realtime's management takes at its next start. Only another one needs a start. */
export function realtimeStartsWith(): string | undefined {
  const dir = keysDir()
  if (!dir) return undefined
  try {
    const text = fs.readFileSync(path.join(dir, 'realtime.env'), 'utf8')
    return /^API_JWT_SECRET=.*$/m.exec(text)?.[0]
  } catch (error: any) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

export const NEEDS_UPDATE =
  'This server cannot replace a signing secret yet. Update docker-compose.yml to the current release and run docker compose up -d.'
