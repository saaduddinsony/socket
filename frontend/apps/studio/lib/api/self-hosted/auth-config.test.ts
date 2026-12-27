import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AuthConfigError,
  getAuthConfig,
  getEmailTemplate,
  parseDuration,
  quoteEnvValue,
  renameSavedAuthSettings,
  updateAuthConfig,
} from './auth-config'

let dir: string
const readEnvFile = () => readFileSync(path.join(dir, '50-studio.env'), 'utf8')

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), 'auth-config-'))
  vi.stubEnv('AUTH_CONFIG_DIR', dir)
  vi.stubEnv('GOTRUE_SITE_URL', 'https://example.com')
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(dir, { recursive: true })
})

describe('auth config', () => {
  it('starts with the settings from docker-compose.yml', () => {
    vi.stubEnv('GOTRUE_DISABLE_SIGNUP', 'true')
    expect(getAuthConfig()).toMatchObject({
      SITE_URL: 'https://example.com',
      DISABLE_SIGNUP: true,
    })
  })

  it('uses the names of the Supabase API, which differ from those of Auth', () => {
    expect(getAuthConfig().REFRESH_TOKEN_ROTATION_ENABLED).toBe(true)
    updateAuthConfig({ REFRESH_TOKEN_ROTATION_ENABLED: false })
    expect(readEnvFile()).toContain('GOTRUE_SECURITY_REFRESH_TOKEN_ROTATION_ENABLED="false"')
  })

  it('writes only what was changed', () => {
    updateAuthConfig({ DISABLE_SIGNUP: true, SITE_URL: 'https://example.com' })
    expect(getAuthConfig().DISABLE_SIGNUP).toBe(true)
    expect(readEnvFile()).toContain('GOTRUE_DISABLE_SIGNUP="true"')
    expect(readEnvFile()).not.toContain('SITE_URL')
  })

  it('keeps no .json file, which the Auth service would read and refuse', () => {
    updateAuthConfig({ DISABLE_SIGNUP: true })
    expect(readdirSync(dir).sort()).toEqual(['50-studio.env', 'studio-settings.saved'])
  })

  it('takes over what an older release saved, for every project', () => {
    const project = path.join(dir, 'projects', 'abc')
    mkdirSync(project, { recursive: true })
    for (const folder of [dir, project]) {
      writeFileSync(path.join(folder, 'studio-settings.json'), '{"DISABLE_SIGNUP":true}')
    }
    // Read before it is renamed, while an update is still under way
    expect(getAuthConfig().DISABLE_SIGNUP).toBe(true)
    renameSavedAuthSettings()
    for (const folder of [dir, project]) {
      expect(existsSync(path.join(folder, 'studio-settings.json'))).toBe(false)
    }
    expect(getAuthConfig().DISABLE_SIGNUP).toBe(true)
    updateAuthConfig({ JWT_EXP: 7200 })
    expect(readEnvFile()).toContain('GOTRUE_DISABLE_SIGNUP="true"')
  })

  it('has the Auth service download edited email texts', () => {
    vi.stubEnv('STUDIO_INTERNAL_URL', 'http://studio:3001')
    updateAuthConfig({
      MAILER_TEMPLATES_RECOVERY_CONTENT: '<p>{{ .Token }}</p>',
    })
    expect(getEmailTemplate('recovery')).toBe('<p>{{ .Token }}</p>')
    expect(readEnvFile()).toContain(
      'http://studio:3001/api/platform/auth/default/templates/recovery'
    )
    expect(getEmailTemplate('../secret')).toBeNull()
  })

  it('writes a long time for "no limit", because Auth does not start with 0', () => {
    updateAuthConfig({ SESSIONS_TIMEBOX: 24 })
    updateAuthConfig({ SESSIONS_TIMEBOX: 0 })
    expect(getAuthConfig().SESSIONS_TIMEBOX).toBe(0)
    expect(readEnvFile()).toContain('GOTRUE_SESSIONS_TIMEBOX="876000h"')
  })

  it.each([
    { SITE_URL: 'not an address' },
    { DISABLE_SIGNUP: 'yes' },
    { SECURITY_CAPTCHA_ENABLED: true },
    { HOOK_SEND_EMAIL_ENABLED: true },
  ])('refuses %o and saves nothing', (updates) => {
    expect(() => updateAuthConfig(updates)).toThrow(AuthConfigError)
    expect(readEnvFile).toThrow('ENOENT')
  })

  it('turns passkeys on with the domain and addresses of the app', () => {
    updateAuthConfig({
      PASSKEY_ENABLED: true,
      WEBAUTHN_RP_ID: 'example.com',
      WEBAUTHN_RP_DISPLAY_NAME: 'My App',
      WEBAUTHN_RP_ORIGINS: 'https://example.com,https://app.example.com',
    })
    expect(readEnvFile()).toContain('GOTRUE_PASSKEY_ENABLED="true"')
    expect(readEnvFile()).toContain('GOTRUE_WEBAUTHN_RP_ID="example.com"')
    expect(readEnvFile()).toContain(
      'GOTRUE_WEBAUTHN_RP_ORIGINS="https://example.com,https://app.example.com"'
    )
  })

  it.each([
    { PASSKEY_ENABLED: true },
    { PASSKEY_ENABLED: true, WEBAUTHN_RP_ID: 'https://example.com', WEBAUTHN_RP_DISPLAY_NAME: 'A' },
    {
      PASSKEY_ENABLED: true,
      WEBAUTHN_RP_ID: 'example.com',
      WEBAUTHN_RP_DISPLAY_NAME: 'A',
      WEBAUTHN_RP_ORIGINS: 'example.com/path',
    },
    { HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true, HOOK_CUSTOM_ACCESS_TOKEN_URI: 'ftp://example.com' },
    { HOOK_SEND_SMS_ENABLED: true, HOOK_SEND_SMS_URI: 'https://example.com/sms' },
    {
      HOOK_SEND_SMS_ENABLED: true,
      HOOK_SEND_SMS_URI: 'https://example.com/sms',
      HOOK_SEND_SMS_SECRETS: 'not-a-secret',
    },
    { HOOK_BEFORE_USER_CREATED_URI: 'pg-functions://postgres/public/drop table' },
    { SAML_PRIVATE_KEY: 'chosen-by-the-caller' },
  ])('refuses %o, which Auth would not start with', (updates) => {
    expect(() => updateAuthConfig(updates)).toThrow(AuthConfigError)
    expect(readEnvFile).toThrow('ENOENT')
  })

  it('takes a hook that calls a database function or a signed HTTPS address', () => {
    updateAuthConfig({
      HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true,
      HOOK_CUSTOM_ACCESS_TOKEN_URI: 'pg-functions://postgres/public/custom_access_token',
      HOOK_SEND_EMAIL_ENABLED: true,
      HOOK_SEND_EMAIL_URI: 'https://example.com/send-email',
      HOOK_SEND_EMAIL_SECRETS: `v1,whsec_${'a'.repeat(44)}`,
    })
    expect(getAuthConfig().HOOK_SEND_EMAIL_ENABLED).toBe(true)
    expect(readEnvFile()).toContain(
      'GOTRUE_HOOK_CUSTOM_ACCESS_TOKEN_URI="pg-functions://postgres/public/custom_access_token"'
    )
    expect(readEnvFile()).toContain('GOTRUE_HOOK_SEND_EMAIL_SECRETS="v1,whsec_')
  })

  it('makes the SSO signing key once, keeps it and never shows it', () => {
    const result = updateAuthConfig({ SAML_ENABLED: true })
    expect(result).not.toHaveProperty('SAML_PRIVATE_KEY')
    expect(getAuthConfig()).not.toHaveProperty('SAML_PRIVATE_KEY')
    const key = /GOTRUE_SAML_PRIVATE_KEY="([A-Za-z0-9+/=]+)"/.exec(readEnvFile())?.[1]
    expect(Buffer.from(key!, 'base64').length).toBeGreaterThan(1100)

    updateAuthConfig({ SAML_ENABLED: false })
    updateAuthConfig({ SAML_ENABLED: true, SAML_ALLOW_ENCRYPTED_ASSERTIONS: true })
    expect(readEnvFile()).toContain(`GOTRUE_SAML_PRIVATE_KEY="${key}"`)
  })

  it('says so when the volume is missing', () => {
    vi.stubEnv('AUTH_CONFIG_DIR', '')
    expect(() => updateAuthConfig({ DISABLE_SIGNUP: true })).toThrow('read-only')
  })
})

it('escapes values so that none can add a setting of its own', () => {
  expect(quoteEnvValue('a"\nGOTRUE_X=1 $HOME \\')).toBe('"a\\"\\nGOTRUE_X=1 \\$HOME \\\\"')
})

it('reads Go durations', () => {
  expect(parseDuration('1h30m')).toBe(5400)
  expect(parseDuration('soon')).toBeUndefined()
})
