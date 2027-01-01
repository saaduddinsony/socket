// The sign-in settings of a project, as a bundle carries them in auth/config.json: under the
// names of the management API, and never a secret. A list says what travels, so whatever a later
// version adds stays behind until somebody puts it there. Pure, like bundle.ts.
//
// An address, and a service that has its secret here already, stay as they are. Else a folder
// could have this install send a secret of its own to another place, or its people to another site.

import type { AuthField } from '../auth-config.fields'
import { BundleError, type ImportMode } from './bundle'

type Value = string | number | boolean
export type SignInConfig = Record<string, Value>

export type SignInAnswer = {
  changed: string[]
  /** The bundle has another value, and the one of this install stays */
  kept: string[]
  left_out: { name: string; why: string }[]
  /** Services that wait switched off until somebody enters this */
  missing_secrets: string[]
  /** The bundle would change these, and whoever sent it may not */
  waiting: string[]
}

const PLAIN =
  /^(DISABLE_SIGNUP|JWT_EXP|EXTERNAL_(EMAIL|ANONYMOUS_USERS|WEB3_ETHEREUM|WEB3_SOLANA)_ENABLED|MAILER_[A-Z_]+|PASSWORD_[A-Z_]+|SMTP_MAX_FREQUENCY|SECURITY_(MANUAL_LINKING_ENABLED|REFRESH_TOKEN_REUSE_INTERVAL)|REFRESH_TOKEN_ROTATION_ENABLED|SESSIONS_[A-Z_]+|MFA_(MAX_ENROLLED_FACTORS|TOTP_ENROLL_ENABLED|TOTP_VERIFY_ENABLED)|RATE_LIMIT_[A-Z_]+|SMS_(AUTOCONFIRM|MAX_FREQUENCY|OTP_EXP|OTP_LENGTH|TEMPLATE)|MFA_PHONE_(OTP_LENGTH|MAX_FREQUENCY|TEMPLATE))$/
const ADDRESSES = new Set([
  'SITE_URL',
  'URI_ALLOW_LIST',
  'WEBAUTHN_RP_ID',
  'WEBAUTHN_RP_DISPLAY_NAME',
  'WEBAUTHN_RP_ORIGINS',
])
/** It means the computer that somebody works on, wherever it goes */
const LOCAL = /^(https?:\/\/)?(localhost|127\.|\[::1\])/i
/** They need something that the install has to have first */
const LAST = new Set([
  'PASSKEY_ENABLED',
  'EXTERNAL_PHONE_ENABLED',
  'MFA_PHONE_ENROLL_ENABLED',
  'MFA_PHONE_VERIFY_ENABLED',
])
/** A text that nobody changed is left out, because each edition has words of its own */
const WORDS = /^(MAILER_(SUBJECTS|TEMPLATES)_|SMS_TEMPLATE$|MFA_PHONE_TEMPLATE$)/
const SERVICE = /^EXTERNAL_([A-Z0-9_]+)_(ENABLED|CLIENT_ID|URL|EMAIL_OPTIONAL|SKIP_NONCE_CHECK)$/
const HOOK = /^HOOK_([A-Z_]+)_(ENABLED|URI)$/
const SECRET = /^SMTP_PASS$|_SECRETS?$|_(AUTH_TOKEN|ACCESS_KEY|API_KEY|PRIVATE_KEY)$/

type Fields = Record<string, AuthField>

const serviceOf = (name: string, fields: Fields) => {
  const service = SERVICE.exec(name)?.[1]
  return service && `EXTERNAL_${service}_SECRET` in fields ? service : undefined
}

export function exportSignIn(config: SignInConfig, fields: Fields): SignInConfig {
  const travels = (name: string, value: Value) => {
    if (SECRET.test(name) || !(name in fields)) return false
    if (ADDRESSES.has(name)) return value !== ''
    if (LAST.has(name)) return true
    if (WORDS.test(name)) return value !== fields[name].default
    if (PLAIN.test(name)) return true
    const service = serviceOf(name, fields)
    if (service) {
      return !!config[`EXTERNAL_${service}_CLIENT_ID`] && !(name.endsWith('_URL') && value === '')
    }
    const hook = HOOK.exec(name)?.[1]
    return !!hook && String(config[`HOOK_${hook}_URI`] ?? '').startsWith('pg-functions://')
  }
  return Object.fromEntries(
    Object.entries(config)
      .filter(([name, value]) => travels(name, value))
      .sort(([a], [b]) => (a < b ? -1 : 1))
  )
}

const fits = (field: AuthField, value: unknown) =>
  field.type === 'boolean'
    ? typeof value === 'boolean'
    : ['integer', 'hours', 'seconds'].includes(field.type)
      ? typeof value === 'number' && Number.isFinite(value)
      : typeof value === 'string'

/** Looks at the settings of a bundle before anything is written */
export function planSignIn(
  wanted: unknown,
  here: {
    config: SignInConfig
    fields: Fields
    /** Whether the project has this function of the database once the bundle is in */
    has: (schema: string, name: string) => boolean
  },
  mode: ImportMode
): { write: SignInConfig; answer: SignInAnswer } {
  if (!wanted || typeof wanted !== 'object' || Array.isArray(wanted)) {
    throw new BundleError('auth/config.json must be an object')
  }
  const { config, fields, has } = here
  const from = wanted as Record<string, unknown>
  const write: SignInConfig = {}
  const kept: string[] = []
  const missing: string[] = []
  const left_out: SignInAnswer['left_out'] = []
  const services = new Map<string, [string, Value][]>()

  for (const [name, value] of Object.entries(from)) {
    const leave = (why: string) => void left_out.push({ name, why })
    if (SECRET.test(name) && value !== '' && value !== null) {
      throw new BundleError(
        `auth/config.json holds ${name}, and a bundle never holds a secret. Enter it in the dashboard.`
      )
    }
    if (!(name in fields) || SECRET.test(name)) {
      leave('This edition does not have it')
      continue
    }
    if (!fits(fields[name], value)) {
      leave('Not a value that this setting can have')
      continue
    }
    const one = value as Value
    const service = serviceOf(name, fields)
    if (service) {
      services.set(service, [...(services.get(service) ?? []), [name, one]])
      continue
    }
    if (one === config[name]) continue
    if (ADDRESSES.has(name)) {
      if (name !== 'URI_ALLOW_LIST' && LOCAL.test(String(one))) {
        leave('It is the address of a computer that somebody works on')
      } else if (!config[name] || config[name] === fields[name].default) write[name] = one
      else kept.push(name)
      continue
    }
    const hook = HOOK.exec(name)?.[1]
    if (hook) {
      const at = /^pg-functions:\/\/[^/]*\/([^/?]+)\/([^/?]+)$/.exec(
        String(from[`HOOK_${hook}_URI`] ?? '')
      )
      if (!at) leave('Only a hook that calls a function of the database travels')
      else if (!has(at[1], at[2])) leave(`The function ${at[1]}.${at[2]} is not here`)
      else if (!config[`HOOK_${hook}_URI`] || mode === 'replace') write[name] = one
      else kept.push(name)
      continue
    }
    if (!LAST.has(name) && !PLAIN.test(name)) {
      leave('It is set on each install')
      continue
    }
    // Somebody chose it here
    if (mode !== 'replace' && config[name] !== fields[name].default) kept.push(name)
    else if (
      LAST.has(name) &&
      one === true &&
      !ready(name, {
        ...config,
        ...write,
        ...addressesOf(from, config, fields),
      })
    ) {
      leave(
        name === 'PASSKEY_ENABLED'
          ? 'Passkeys need the domain and the addresses of your app first'
          : 'Codes by phone need a service that sends them first'
      )
    } else write[name] = one
  }

  for (const [service, values] of services) {
    const differs = values.filter(([name, value]) => value !== config[name])
    if (differs.length === 0) continue
    const secret = `EXTERNAL_${service}_SECRET`
    if (config[secret] || (config[`EXTERNAL_${service}_CLIENT_ID`] && mode !== 'replace')) {
      kept.push(...differs.map(([name]) => name))
      continue
    }
    for (const [name, value] of differs) {
      // Without its secret nobody could sign in with it, so it waits switched off
      if (name !== `EXTERNAL_${service}_ENABLED`) write[name] = value
      else if (value === true) missing.push(secret)
    }
  }
  return {
    write,
    answer: {
      changed: Object.keys(write).sort(),
      kept: kept.sort(),
      left_out,
      missing_secrets: missing.sort(),
      waiting: [],
    },
  }
}

/** The addresses that the install will have once the bundle is in */
const addressesOf = (from: Record<string, unknown>, config: SignInConfig, fields: Fields) =>
  Object.fromEntries(
    [...ADDRESSES]
      .filter((name) => !config[name] || config[name] === fields[name]?.default)
      .filter((name) => typeof from[name] === 'string' && !LOCAL.test(from[name] as string))
      .map((name) => [name, from[name] as string])
  )

const ready = (name: string, config: SignInConfig) =>
  name === 'PASSKEY_ENABLED'
    ? !!config.WEBAUTHN_RP_ID && !!config.WEBAUTHN_RP_DISPLAY_NAME && !!config.WEBAUTHN_RP_ORIGINS
    : config.HOOK_SEND_SMS_ENABLED === true ||
      Object.entries(config).some(
        ([key, value]) => key.startsWith('SMS_') && SECRET.test(key) && !!value
      )
