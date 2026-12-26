import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  AuthConfigError,
  getAuthConfig,
  getEmailTemplate,
  parseDuration,
  quoteEnvValue,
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
