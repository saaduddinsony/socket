import { generateKeyPairSync } from 'node:crypto'
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'

import { currentStack, runWithProjectStack, type ProjectStack } from './project-stack'

import {
  AUTH_FIELDS,
  AUTH_HOOKS,
  INTERNAL_AUTH_KEYS,
  PROVIDERS_WITH_ADDITIONAL_CLIENT_IDS,
  type AuthField,
} from './auth-config.fields'

type AuthValue = string | number | boolean
export type AuthConfig = Record<string, AuthValue>

/** A problem with the request that its sender can solve. The message is shown as is. */
export class AuthConfigError extends Error {}

/** Not `.json`: the Auth service reads such files of this folder too, and refuses this one. */
const SETTINGS_FILE = 'studio-settings.saved'
/** What releases before 0.13.0 called it. Where it exists, one of them wrote it last. */
const OLD_SETTINGS_FILE = 'studio-settings.json'
/** GoTrue loads every `*.env` file of the folder, again whenever one changes. */
const ENV_FILE = '50-studio.env'

/**
 * GoTrue keeps the last value of a variable that disappears from the file, and
 * does not accept 0, so "no limit" has to be a very long time.
 */
const NO_LIMIT = '876000h'

const UNAVAILABLE =
  'Auth settings are read-only on this server. Update docker-compose.yml to the current version, which connects Studio to the Auth service, then run docker compose up -d.'

/** The folder the Auth service of the current request's project reads. */
const getDir = () => {
  const dir = process.env.AUTH_CONFIG_DIR
  const stack = currentStack()
  if (!dir || stack.kind === 'default') return dir
  return path.join(dir, 'projects', stack.ref)
}

export function isAuthConfigWritable() {
  const dir = getDir()
  if (!dir) return false
  try {
    accessSync(dir, constants.W_OK)
    return true
  } catch {
    return false
  }
}

const getEnvName = (key: string, field: AuthField) => `GOTRUE_${field.env ?? key}`

/** Go durations such as `1h30m`, in seconds. */
export function parseDuration(value: string): number | undefined {
  const units: Record<string, number> = { h: 3600, m: 60, s: 1, ms: 0.001 }
  let seconds = 0
  const rest = value.replace(/(\d+(?:\.\d+)?)(ms|h|m|s)/g, (_, amount, unit) => {
    seconds += Number(amount) * units[unit]
    return ''
  })
  return value !== '' && rest === '' ? seconds : undefined
}

/** Reads a value that docker-compose.yml gave to GoTrue. */
function parseEnvValue(field: AuthField, value: string | undefined): AuthValue {
  if (value === undefined || value === '') return field.type === 'string' ? '' : field.default
  switch (field.type) {
    case 'boolean':
      return ['true', '1', 't'].includes(value.toLowerCase())
    case 'integer':
      return Number.isFinite(Number(value)) ? Number(value) : field.default
    case 'hours':
      return (parseDuration(value) ?? 0) / 3600
    case 'seconds':
      return parseDuration(value) ?? field.default
    case 'test-otps':
      return value.replace(/:/g, '=')
    case 'email-template':
      // The variable holds an address, not the text
      return field.default
    default:
      return value
  }
}

/** What GoTrue runs with before Studio changed anything: .env, then GoTrue's defaults. */
function getBaseConfig(): AuthConfig {
  return Object.fromEntries(
    Object.entries(AUTH_FIELDS).map(([key, field]) => {
      const value = process.env[getEnvName(key, field)]
      return [key, value === undefined ? field.default : parseEnvValue(field, value)]
    })
  )
}

function readSaved(): AuthConfig {
  const dir = getDir()
  if (!dir) return {}
  for (const file of [OLD_SETTINGS_FILE, SETTINGS_FILE]) {
    try {
      return JSON.parse(readFileSync(path.join(dir, file), 'utf8'))
    } catch (error) {
      // Treating a damaged file as empty would drop every setting at the next save
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }
  return {}
}

/**
 * Gives the saved settings of every project the name this release uses. While the old name is
 * there, the Auth service keeps the settings it started with and refuses changes. Not to be
 * called before an update is over: the release before this one knows the old name only.
 */
export function renameSavedAuthSettings(): void {
  const root = process.env.AUTH_CONFIG_DIR
  if (!root) return
  const projects = path.join(root, 'projects')
  const folders = existsSync(projects) ? readdirSync(projects) : []
  for (const dir of [root, ...folders.map((name) => path.join(projects, name))]) {
    const old = path.join(dir, OLD_SETTINGS_FILE)
    if (existsSync(old)) renameSync(old, path.join(dir, SETTINGS_FILE))
  }
}

/** Splits `id,extra1,extra2` into the two fields that some provider forms use. */
function addAdditionalClientIds(config: AuthConfig): AuthConfig {
  const result = { ...config }
  for (const provider of PROVIDERS_WITH_ADDITIONAL_CLIENT_IDS) {
    result[`EXTERNAL_${provider}_ADDITIONAL_CLIENT_IDS`] = ''
  }
  return result
}

/** The settings GoTrue runs with, in the shape of the Supabase API. */
export function getAuthConfig(): AuthConfig {
  const config = addAdditionalClientIds({
    ...getBaseConfig(),
    ...readSaved(),
    // Shown by some forms, but fixed in this GoTrue version
    MFA_ALLOW_LOW_AAL: true,
    PASSWORD_REQUIRE_CURRENT_PASSWORD: false,
    SECURITY_SB_FORWARDED_FOR_ENABLED: false,
  })
  for (const key of INTERNAL_AUTH_KEYS) delete config[key]
  return config
}

/**
 * The key Auth signs its SAML requests with: RSA 2048, PKCS#1, base64. Made once, when
 * company SSO is first turned on, and kept after it is turned off, because the identity
 * providers that were set up hold the certificate that belongs to it.
 */
function createSamlPrivateKey() {
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicExponent: 0x10001,
  })
  return privateKey.export({ type: 'pkcs1', format: 'der' }).toString('base64')
}

const POSTGRES_NAME = /^[a-zA-Z_][a-zA-Z0-9_]{0,62}$/
const HOOK_SECRET =
  /^v1,whsec_[A-Za-z0-9+/=]{32,88}|^v1a,whpk_[A-Za-z0-9+/=]{44,}:whsk_[A-Za-z0-9+/=]{44,}$/

/** The reason GoTrue would refuse a hook, in words for the person who typed it. */
function hookProblem(uri: string, secrets: string): string | undefined {
  if (!URL.canParse(uri)) return 'needs a full address'
  const url = new URL(uri)
  if (url.protocol === 'pg-functions:') {
    const [, schema, name] = url.pathname.split('/')
    return POSTGRES_NAME.test(schema ?? '') && POSTGRES_NAME.test(name ?? '')
      ? undefined
      : 'needs a database function as pg-functions://postgres/<schema>/<function>'
  }
  const local = ['localhost', '127.0.0.1', '[::1]', 'host.docker.internal'].includes(url.hostname)
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) {
    return 'needs a database function or an https:// address'
  }
  const list = secrets.split('|').filter(Boolean)
  if (list.length === 0) return 'needs a secret, so the receiver can check who is calling'
  return list.every((secret) => HOOK_SECRET.test(secret))
    ? undefined
    : 'has a secret in the wrong format. It starts with v1,whsec_'
}

function validate(key: string, field: AuthField, value: unknown): AuthValue {
  const fail = (expected: string): never => {
    throw new AuthConfigError(`${key} must be ${expected}`)
  }

  if (value === null || value === undefined) {
    return field.type === 'string' && !field.oneOf ? '' : field.default
  }

  switch (field.type) {
    case 'boolean':
      return typeof value === 'boolean' ? value : fail('true or false')
    case 'integer': {
      const number = typeof value === 'string' && value !== '' ? Number(value) : value
      const { min = 0, max = Infinity } = field
      return typeof number === 'number' &&
        Number.isInteger(number) &&
        number >= min &&
        number <= max
        ? number
        : fail(`a whole number from ${min} to ${max}`)
    }
    case 'hours':
    case 'seconds':
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 876000
        ? value
        : fail('a number of 0 or more')
    case 'date':
      if (value === '') return ''
      return typeof value === 'string' && !Number.isNaN(Date.parse(value))
        ? new Date(value).toISOString().replace(/\.\d{3}Z$/, 'Z')
        : fail('a date')
    case 'test-otps':
      return typeof value === 'string' && /^(\+?\d+=\d+(,\+?\d+=\d+)*)?$/.test(value)
        ? value
        : fail('a list like 18005550123=789012,18005550124=123456')
    case 'sms-template': {
      if (typeof value !== 'string') return fail('text')
      // Anything else in braces could be a template GoTrue refuses to start with
      const text = value.replace(/\{\{\s*\.Code\s*\}\}/g, '')
      return text.includes('{{') || text.includes('}}')
        ? fail('text where {{ .Code }} is the only variable')
        : value
    }
    case 'string':
      if (typeof value !== 'string' || value.includes('\0')) return fail('text')
      return !field.oneOf || field.oneOf.includes(value)
        ? value
        : fail(`one of ${field.oneOf.filter(Boolean).join(', ')}`)
    case 'email-template':
      return typeof value === 'string' ? value : fail('text')
  }
}

/** Combinations that GoTrue refuses to start with. */
function validateCombination(config: AuthConfig, saved: AuthConfig) {
  if ('SITE_URL' in saved && !URL.canParse(String(config.SITE_URL))) {
    throw new AuthConfigError('SITE_URL must be a full address, such as https://example.com')
  }
  if (config.SECURITY_CAPTCHA_ENABLED && !String(config.SECURITY_CAPTCHA_SECRET).trim()) {
    throw new AuthConfigError('Captcha protection needs a secret')
  }
  if (config.PASSKEY_ENABLED) {
    const origins = String(config.WEBAUTHN_RP_ORIGINS)
      .split(',')
      .map((origin) => origin.trim())
    if (!String(config.WEBAUTHN_RP_ID).trim() || !String(config.WEBAUTHN_RP_DISPLAY_NAME).trim()) {
      throw new AuthConfigError('Passkeys need a name and the domain of your app')
    }
    if (/[:/]/.test(String(config.WEBAUTHN_RP_ID))) {
      throw new AuthConfigError('The passkey domain is a bare domain, such as example.com')
    }
    if (origins.some((origin) => !URL.canParse(origin) || new URL(origin).origin !== origin)) {
      throw new AuthConfigError(
        'Passkeys need the addresses of your app, such as https://example.com, separated by commas'
      )
    }
  }
  if (config.SAML_EXTERNAL_URL && !URL.canParse(String(config.SAML_EXTERNAL_URL))) {
    throw new AuthConfigError('The SSO address must be a full address, such as https://example.com')
  }
  for (const hook of AUTH_HOOKS) {
    const uri = String(config[`HOOK_${hook}_URI`] ?? '')
    if (!uri && !config[`HOOK_${hook}_ENABLED`]) continue
    const problem = uri
      ? hookProblem(uri, String(config[`HOOK_${hook}_SECRETS`] ?? ''))
      : 'needs a database function or an https:// address'
    if (problem)
      throw new AuthConfigError(`The ${hook.toLowerCase().replace(/_/g, ' ')} hook ${problem}`)
  }
  if (config.MAILER_AUTOCONFIRM && config.MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS) {
    throw new AuthConfigError(
      'Skipping email confirmation and allowing sign-ins with unverified emails exclude each other. Turn one of them off.'
    )
  }
}

function toEnvValue(key: string, field: AuthField, value: AuthValue): string {
  switch (field.type) {
    case 'hours':
      return value === 0 ? NO_LIMIT : `${Math.max(1, Math.round(Number(value) * 3600))}s`
    case 'seconds':
      return `${value}s`
    case 'test-otps':
      return String(value).replace(/=/g, ':')
    case 'email-template': {
      const name = field.env!.replace('MAILER_TEMPLATES_', '').toLowerCase()
      const studioUrl = process.env.STUDIO_INTERNAL_URL ?? 'http://studio:3001'
      const stack = currentStack()
      const ref = stack.kind === 'default' ? 'default' : stack.ref
      return `${studioUrl}/api/platform/auth/${ref}/templates/${name}`
    }
    default:
      return String(value)
  }
}

/** Double quotes with the escapes that GoTrue's parser (godotenv) understands. */
export function quoteEnvValue(value: string) {
  const escaped = value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\$/g, '\\$')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
  return `"${escaped}"`
}

export function toEnvFile(saved: AuthConfig) {
  const lines = Object.entries(saved)
    .filter(([key]) => key in AUTH_FIELDS)
    .map(([key, value]) => {
      const field = AUTH_FIELDS[key]
      return `${getEnvName(key, field)}=${quoteEnvValue(toEnvValue(key, field, value))}`
    })
  return ['# Written by Socket Studio. Change these settings in Studio.', ...lines, ''].join('\n')
}

function writeAtomically(file: string, content: string) {
  // GoTrue runs as another user, so the file has to be readable for it
  writeFileSync(`${file}.tmp`, content, { mode: 0o644 })
  renameSync(`${file}.tmp`, file)
}

/** Saves settings and hands them to GoTrue, which applies them within seconds. */
export function updateAuthConfig(updates: Record<string, unknown>): AuthConfig {
  if (!isAuthConfigWritable()) throw new AuthConfigError(UNAVAILABLE)

  const current = getAuthConfig()
  const saved = readSaved()
  const requested = { ...updates }

  for (const provider of PROVIDERS_WITH_ADDITIONAL_CLIENT_IDS) {
    const additionalKey = `EXTERNAL_${provider}_ADDITIONAL_CLIENT_IDS`
    const idKey = `EXTERNAL_${provider}_CLIENT_ID`
    if (requested[additionalKey]) {
      const id = requested[idKey] ?? current[idKey]
      requested[idKey] = [id, requested[additionalKey]].filter(Boolean).join(',')
    }
    delete requested[additionalKey]
  }

  const unsupported: string[] = []
  for (const [key, value] of Object.entries(requested)) {
    const field = (INTERNAL_AUTH_KEYS as readonly string[]).includes(key)
      ? undefined
      : AUTH_FIELDS[key]
    if (field) {
      const valid = validate(key, field, value)
      if (key in saved || valid !== current[key]) saved[key] = valid
      // Forms send all their fields. Only a change that would be lost is a problem.
    } else if (![null, undefined, '', false, current[key]].includes(value as AuthValue)) {
      unsupported.push(key)
    }
  }
  if (unsupported.length > 0) {
    throw new AuthConfigError(
      `Not available on a self-hosted server: ${unsupported.join(', ')}. Nothing was saved.`
    )
  }

  const next = { ...current, ...saved }
  validateCombination(next, saved)
  for (const key of INTERNAL_AUTH_KEYS) delete next[key]
  // GoTrue refuses SAML without a key, and would keep running with its old settings
  if (next.SAML_ENABLED && !saved.SAML_PRIVATE_KEY && !getBaseConfig().SAML_PRIVATE_KEY) {
    saved.SAML_PRIVATE_KEY = createSamlPrivateKey()
  }

  const dir = getDir()!
  writeAtomically(path.join(dir, SETTINGS_FILE), JSON.stringify(saved, null, 2))
  rmSync(path.join(dir, OLD_SETTINGS_FILE), { force: true })
  writeAtomically(path.join(dir, ENV_FILE), toEnvFile(saved))
  // A project on a joined server: its Auth service reads a copy there. If the server is out
  // of contact now, the regular sync hands it over when it is back.
  const { ref, serverId } = currentStack()
  if (serverId) {
    void import('./metadata')
      .then((metadata) => metadata.pushRemoteAuthConfig(ref, serverId))
      .catch((error) => console.error(`Auth settings of ${ref} did not reach its server yet:`, error))
  }
  return next
}

/**
 * Gives one project the sign-in settings of another. The address of a project is not among
 * them: that is a file of its own, see custom-domains/auth-address.ts.
 */
export function copyAuthConfig(from: ProjectStack, to: ProjectStack): boolean {
  const saved = runWithProjectStack(from, readSaved)
  if (Object.keys(saved).length === 0) return false
  return runWithProjectStack(to, () => {
    const dir = getDir()
    if (!dir) return false
    mkdirSync(dir, { recursive: true })
    writeAtomically(path.join(dir, SETTINGS_FILE), JSON.stringify(saved, null, 2))
    rmSync(path.join(dir, OLD_SETTINGS_FILE), { force: true })
    writeAtomically(path.join(dir, ENV_FILE), toEnvFile(saved))
    return true
  })
}

/**
 * Writes the current project's file for the Auth service again when an earlier version of
 * Socket wrote it differently. Returns whether it did.
 */
export function refreshAuthEnvFile(): boolean {
  const dir = getDir()
  if (!dir) return false
  const saved = readSaved()
  if (Object.keys(saved).length === 0) return false
  const file = path.join(dir, ENV_FILE)
  const wanted = toEnvFile(saved)
  if (readFileSync(file, 'utf8') === wanted) return false
  writeAtomically(file, wanted)
  return true
}

/** The text of an email by the name used in its address, for GoTrue to download. */
export function getEmailTemplate(name: string): string | null {
  const key = `MAILER_TEMPLATES_${name.toUpperCase()}_CONTENT`
  return key in AUTH_FIELDS ? String(getAuthConfig()[key]) : null
}
