// The decisions of the launcher that need no Docker and no network, so they can be tested alone.

import crypto from 'node:crypto'

import { compareVersions } from './update-lib.mjs'

/** Written once, when the install is made, and never changed by the launcher afterwards. */
export const SECRET_KEYS = [
  'POSTGRES_PASSWORD',
  'JWT_SECRET',
  'ANON_KEY',
  'SERVICE_ROLE_KEY',
  'DASHBOARD_USERNAME',
  'DASHBOARD_PASSWORD',
  'PG_META_CRYPTO_KEY',
  'SECRET_KEY_BASE',
  'API_KEY_ENCRYPTION_KEY',
]

/** Settings the launcher or the updater owns. The platform's variables never change them. */
const OWN_KEYS = ['SOCKET_STUDIO_VERSION']

/**
 * Settings that count only when a server is set up. The Postgres version belongs to the data:
 * a server that has data moves to another one from the dashboard.
 */
const FIRST_KEYS = ['SOCKET_POSTGRES']

const KEY_LINE = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/

const base64url = (buffer) => buffer.toString('base64url')

/** The same shape as gen-keys.py: URL-safe characters, exactly `length` of them. */
export function randomSecret(length = 32, random = crypto.randomBytes) {
  return base64url(random(length)).slice(0, length)
}

/** An API key as the services expect it: an HS256 token that names a role, valid five years. */
export function signApiKey(jwtSecret, role, now = Date.now()) {
  const issued = Math.floor(now / 1000)
  const head = base64url(Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })))
  const body = base64url(
    Buffer.from(
      JSON.stringify({
        role,
        iss: 'supabase',
        iat: issued,
        exp: issued + 5 * 365 * 24 * 3600,
      })
    )
  )
  const signature = base64url(
    crypto.createHmac('sha256', jwtSecret).update(`${head}.${body}`).digest()
  )
  return `${head}.${body}.${signature}`
}

/**
 * The secrets of a new install. A value the operator gave is kept, and the two API keys are
 * always signed with the JWT secret that ends up in the file, so they can never disagree.
 */
export function buildSecrets(given = {}, { now = Date.now(), random = crypto.randomBytes } = {}) {
  const pick = (key, make) => (given[key] ? given[key] : make())
  const jwtSecret = pick('JWT_SECRET', () => randomSecret(48, random))
  return {
    POSTGRES_PASSWORD: pick('POSTGRES_PASSWORD', () => randomSecret(32, random)),
    JWT_SECRET: jwtSecret,
    ANON_KEY: pick('ANON_KEY', () => signApiKey(jwtSecret, 'anon', now)),
    SERVICE_ROLE_KEY: pick('SERVICE_ROLE_KEY', () => signApiKey(jwtSecret, 'service_role', now)),
    DASHBOARD_USERNAME: pick('DASHBOARD_USERNAME', () => 'supabase'),
    DASHBOARD_PASSWORD: pick('DASHBOARD_PASSWORD', () => randomSecret(16, random)),
    PG_META_CRYPTO_KEY: pick('PG_META_CRYPTO_KEY', () => randomSecret(32, random)),
    SECRET_KEY_BASE: pick('SECRET_KEY_BASE', () => random(32).toString('hex')),
    // A Fernet key: 32 random bytes, URL-safe base64 with its padding
    API_KEY_ENCRYPTION_KEY: pick('API_KEY_ENCRYPTION_KEY', () =>
      random(32).toString('base64').replace(/\+/g, '-').replace(/\//g, '_')
    ),
  }
}

/** KEY=value lines of a .env file as an object. Later lines win, as they do for Compose. */
export function parseEnv(text) {
  const values = {}
  for (const line of String(text ?? '').split('\n')) {
    if (line.trimStart().startsWith('#')) continue
    const match = KEY_LINE.exec(line)
    if (match) values[match[1]] = match[2].trim()
  }
  return values
}

/** A value that fits on one line of a .env file and means the same to Compose. */
function assertEnvValue(key, value) {
  if (/[\r\n]/.test(value)) throw new Error(`${key} must be a single line`)
  return value
}

/**
 * The settings the platform passed to the launcher that Socket knows: the ones named in
 * .env.example, and the secrets. Everything else in the launcher's environment (PATH, the
 * platform's own variables) is left out. Empty values count as not set.
 */
export function knownSettings(exampleText, environment) {
  const known = new Set([...Object.keys(parseEnv(exampleText)), ...SECRET_KEYS])
  const settings = {}
  for (const key of known) {
    const value = environment[key]
    if (typeof value === 'string' && value !== '') settings[key] = assertEnvValue(key, value)
  }
  if (environment.SOCKET_PUBLIC_URL && !settings.API_EXTERNAL_URL) {
    settings.API_EXTERNAL_URL = assertEnvValue(
      'SOCKET_PUBLIC_URL',
      environment.SOCKET_PUBLIC_URL.replace(/\/+$/, '')
    )
  }
  return settings
}

/**
 * The .env file of a new install: .env.example with the operator's settings in place, then
 * the secrets, then the version the install runs.
 */
export function buildEnvFile({ exampleText, settings = {}, secrets, version, extra = {} }) {
  const values = { ...settings, ...extra }
  const lines = String(exampleText ?? '')
    .replace(/\n+$/, '')
    .split('\n')
    .map((line) => {
      if (line.trimStart().startsWith('#')) return line
      const match = KEY_LINE.exec(line)
      if (!match || SECRET_KEYS.includes(match[1]) || OWN_KEYS.includes(match[1])) return line
      return match[1] in values ? `${match[1]}=${values[match[1]]}` : line
    })
    .filter((line) => {
      const match = KEY_LINE.exec(line)
      return !match || !(SECRET_KEYS.includes(match[1]) || OWN_KEYS.includes(match[1]))
    })
  const example = parseEnv(exampleText)
  for (const [key, value] of Object.entries(extra)) {
    if (!(key in example)) lines.push(`${key}=${value}`)
  }
  lines.push(
    '',
    '# Written when this server was set up. Changing these locks you out of your data.'
  )
  for (const key of SECRET_KEYS) lines.push(`${key}=${secrets[key]}`)
  if (version) lines.push('', `SOCKET_STUDIO_VERSION=${version}`)
  return `${lines.join('\n')}\n`
}

/**
 * Settings to change in the .env file of an install that already exists, from the variables
 * the platform passes now. Secrets and the installed version are never among them: the
 * database was created with those secrets, and the version belongs to the updater.
 */
export function settingsToApply({ exampleText, envText, environment }) {
  const current = parseEnv(envText)
  const wanted = knownSettings(exampleText, environment)
  const changes = {}
  for (const [key, value] of Object.entries(wanted)) {
    if (SECRET_KEYS.includes(key) || OWN_KEYS.includes(key) || FIRST_KEYS.includes(key)) continue
    if (current[key] !== value) changes[key] = value
  }
  return changes
}

/** Secrets the platform passes that differ from the ones the install was made with. */
export function ignoredSecrets({ envText, environment }) {
  const current = parseEnv(envText)
  return SECRET_KEYS.filter(
    (key) =>
      typeof environment[key] === 'string' &&
      environment[key] !== '' &&
      key in current &&
      current[key] !== environment[key]
  )
}

/**
 * What to do with an install that exists, given the version of the launcher's image.
 * An image without a version (a build that is not a release) never changes the install.
 */
export function versionPlan({ installed, launcher }) {
  const known = (value) => /^\d+\.\d+\.\d+$/.test(String(value ?? ''))
  if (!known(launcher)) return { action: 'start' }
  // An install that never recorded a version predates releases: every release is newer
  if (!known(installed)) return { action: 'update', version: launcher }
  return compareVersions(launcher, installed) > 0
    ? { action: 'update', version: launcher }
    : { action: 'start' }
}

/** The name Studio gives a backup made by hand. The updater accepts only these names. */
export function backupName(now = new Date()) {
  const stamp = now.toISOString().replace(/[-:]|\.\d{3}/g, '')
  return `socket-${stamp}-manual.dump`
}

/** Compose could not publish a port because something else on the server has it. */
export function isPortConflict(message) {
  return /port is already allocated|address already in use|ports are not available/i.test(
    String(message ?? '')
  )
}

/**
 * The host ports of the gateway for the next try after a conflict. The launcher reaches the
 * gateway over Docker's network, so these ports only matter to someone on the server itself.
 */
export function nextGatewayPorts(attempt) {
  const http = 18000 + attempt * 10
  return {
    KONG_HTTP_PORT: `127.0.0.1:${http}`,
    KONG_HTTPS_PORT: `127.0.0.1:${http + 443}`,
  }
}

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)

/** What a browser gets while the install is not ready: a page that reloads itself. */
export function waitingResponse({ step, error }) {
  const body = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="5"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Socket is starting</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#000;color:#fff;font:16px/1.5 system-ui,sans-serif}main{max-width:32rem;padding:2rem}h1{font-size:1.5rem;margin:0 0 .5rem}p{margin:.25rem 0;color:#a3a3a3}</style></head><body><main><h1>${error ? 'Socket could not start' : 'Socket is starting'}</h1><p>${escapeHtml(error || step || 'Starting')}</p><p>${error ? 'The log of this service has the details.' : 'This page reloads by itself.'}</p></main></body></html>`
  return [
    'HTTP/1.1 503 Service Unavailable',
    'Content-Type: text/html; charset=utf-8',
    `Content-Length: ${Buffer.byteLength(body)}`,
    'Retry-After: 5',
    'Cache-Control: no-store',
    'Connection: close',
    '',
    body,
  ].join('\r\n')
}

/** Where the project helper keeps a secret of its own, from the environment Docker reports for it. */
export function helperTokenFile(containerEnv) {
  const prefix = 'SOCKET_PROVISIONER_TOKEN_FILE='
  const entry = (containerEnv || []).find((line) => line.startsWith(prefix))
  const file = entry ? entry.slice(prefix.length).trim() : ''
  return file.startsWith('/') ? file : null
}

export function isHelperSecret(value) {
  return /^[0-9a-f]{64}$/.test(value)
}
