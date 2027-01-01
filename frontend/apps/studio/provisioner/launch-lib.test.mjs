import crypto from 'node:crypto'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import {
  backupName,
  buildEnvFile,
  buildSecrets,
  helperTokenFile,
  ignoredSecrets,
  isHelperSecret,
  isPortConflict,
  knownSettings,
  nextGatewayPorts,
  parseEnv,
  randomSecret,
  SECRET_KEYS,
  settingsToApply,
  signApiKey,
  versionPlan,
  waitingResponse,
} from './launch-lib.mjs'
import { assertBackupName } from './update-lib.mjs'

const EXAMPLE = [
  '# Socket settings',
  'POSTGRES_DB=postgres',
  'KONG_HTTP_PORT=8000',
  'KONG_HTTPS_PORT=8443',
  'API_EXTERNAL_URL=http://localhost:8000',
  'SMTP_HOST=',
  'SOCKET_STUDIO_VERSION=latest',
  '',
].join('\n')

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'))

describe('secrets of a new install', () => {
  it('makes secrets of the length the stack expects', () => {
    expect(randomSecret(32)).toMatch(/^[A-Za-z0-9_-]{32}$/)
    const secrets = buildSecrets()
    expect(Object.keys(secrets)).toEqual(SECRET_KEYS)
    expect(secrets.JWT_SECRET).toHaveLength(48)
    expect(secrets.SECRET_KEY_BASE).toMatch(/^[a-f0-9]{64}$/)
    // A Fernet key is 32 bytes in URL-safe base64, padding included
    expect(secrets.API_KEY_ENCRYPTION_KEY).toMatch(/^[A-Za-z0-9_-]{43}=$/)
  })

  it('signs both API keys with the JWT secret of the install', () => {
    const secrets = buildSecrets({}, { now: 1_700_000_000_000 })
    for (const [key, role] of [
      ['ANON_KEY', 'anon'],
      ['SERVICE_ROLE_KEY', 'service_role'],
    ]) {
      const [head, body, signature] = secrets[key].split('.')
      expect(decode(head)).toEqual({ alg: 'HS256', typ: 'JWT' })
      expect(decode(body)).toEqual({
        role,
        iss: 'supabase',
        iat: 1_700_000_000,
        exp: 1_700_000_000 + 5 * 365 * 24 * 3600,
      })
      const expected = crypto
        .createHmac('sha256', secrets.JWT_SECRET)
        .update(`${head}.${body}`)
        .digest('base64url')
      expect(signature).toBe(expected)
    }
  })

  it('keeps what the operator gave and signs the keys with a given JWT secret', () => {
    const secrets = buildSecrets({
      JWT_SECRET: 'x'.repeat(40),
      DASHBOARD_PASSWORD: 'chosen',
    })
    expect(secrets.DASHBOARD_PASSWORD).toBe('chosen')
    expect(secrets.ANON_KEY).toBe(
      signApiKey('x'.repeat(40), 'anon', decode(secrets.ANON_KEY.split('.')[1]).iat * 1000)
    )
  })
})

describe('settings from the platform', () => {
  it('takes only settings Socket knows, and no empty ones', () => {
    const settings = knownSettings(EXAMPLE, {
      PATH: '/usr/bin',
      HOSTNAME: 'socket',
      SMTP_HOST: 'mail.example.com',
      POSTGRES_DB: '',
      DASHBOARD_PASSWORD: 'chosen',
    })
    expect(settings).toEqual({
      SMTP_HOST: 'mail.example.com',
      DASHBOARD_PASSWORD: 'chosen',
    })
  })

  it('uses SOCKET_PUBLIC_URL as the public address unless one is set', () => {
    expect(knownSettings(EXAMPLE, { SOCKET_PUBLIC_URL: 'https://api.example.com/' })).toEqual({
      API_EXTERNAL_URL: 'https://api.example.com',
    })
    expect(
      knownSettings(EXAMPLE, {
        SOCKET_PUBLIC_URL: 'https://api.example.com',
        API_EXTERNAL_URL: 'https://other.example.com',
      }).API_EXTERNAL_URL
    ).toBe('https://other.example.com')
  })

  it('refuses a value that would add lines to the .env file', () => {
    expect(() => knownSettings(EXAMPLE, { SMTP_HOST: 'a\nJWT_SECRET=b' })).toThrow(/single line/)
  })
})

describe('the .env file of a new install', () => {
  const secrets = buildSecrets()
  const text = buildEnvFile({
    exampleText: EXAMPLE,
    settings: { SMTP_HOST: 'mail.example.com' },
    secrets,
    version: '1.2.3',
    extra: { KONG_HTTP_PORT: '127.0.0.1:8000', SOCKET_OTHER: 'x' },
  })
  const values = parseEnv(text)

  it('holds the example settings, the given ones, the secrets and the version', () => {
    expect(values.POSTGRES_DB).toBe('postgres')
    expect(values.SMTP_HOST).toBe('mail.example.com')
    expect(values.KONG_HTTP_PORT).toBe('127.0.0.1:8000')
    expect(values.KONG_HTTPS_PORT).toBe('8443')
    expect(values.SOCKET_OTHER).toBe('x')
    expect(values.SOCKET_STUDIO_VERSION).toBe('1.2.3')
    for (const key of SECRET_KEYS) expect(values[key]).toBe(secrets[key])
    expect(text).toContain('# Socket settings')
  })

  it('starts a new server with every workflow code block in the code runner', () => {
    const exampleText = readFileSync(
      path.resolve(__dirname, '../../../../.env.example'),
      'utf8'
    )
    const text = buildEnvFile({ exampleText, secrets: buildSecrets(), version: '1.2.3' })
    expect(parseEnv(text).SOCKET_WORKFLOW_CODE_LEGACY).toBe('off')
    // An install that exists keeps what it has
    const envText = 'SOCKET_STUDIO_VERSION=1.0.0\n'
    expect(settingsToApply({ exampleText, envText, environment: {} })).toEqual({})
  })

  it('names every key once', () => {
    const keys = text
      .split('\n')
      .filter((line) => /^[A-Z_]+=/.test(line))
      .map((line) => line.split('=')[0])
    expect(new Set(keys).size).toBe(keys.length)
  })
})

describe('an install that exists', () => {
  const envText = `${EXAMPLE}JWT_SECRET=first\nPOSTGRES_PASSWORD=first\nSOCKET_STUDIO_VERSION=1.0.0\n`

  it('applies changed settings but never a secret or the version', () => {
    const changes = settingsToApply({
      exampleText: EXAMPLE,
      envText,
      environment: {
        SMTP_HOST: 'mail.example.com',
        POSTGRES_DB: 'postgres',
        JWT_SECRET: 'second',
        POSTGRES_PASSWORD: 'second',
        SOCKET_STUDIO_VERSION: '9.9.9',
      },
    })
    expect(changes).toEqual({ SMTP_HOST: 'mail.example.com' })
  })

  it('never changes the Postgres version of a server that has data', () => {
    const exampleText = `${EXAMPLE}SOCKET_POSTGRES=17\n`
    const environment = { SOCKET_POSTGRES: '17' }
    expect(settingsToApply({ exampleText, envText, environment })).toEqual({})
  })

  it('reports the secrets it did not use', () => {
    expect(
      ignoredSecrets({
        envText,
        environment: { JWT_SECRET: 'second', POSTGRES_PASSWORD: 'first' },
      })
    ).toEqual(['JWT_SECRET'])
  })

  it('updates only to a newer numbered version', () => {
    expect(versionPlan({ installed: '1.0.0', launcher: '1.1.0' })).toEqual({
      action: 'update',
      version: '1.1.0',
    })
    expect(versionPlan({ installed: '1.1.0', launcher: '1.1.0' })).toEqual({
      action: 'start',
    })
    expect(versionPlan({ installed: '1.2.0', launcher: '1.1.0' })).toEqual({
      action: 'start',
    })
    expect(versionPlan({ installed: '1.0.0', launcher: '' })).toEqual({
      action: 'start',
    })
    expect(versionPlan({ installed: 'latest', launcher: '1.1.0' })).toEqual({
      action: 'update',
      version: '1.1.0',
    })
  })
})

describe('small helpers', () => {
  it('names a backup the way the updater accepts', () => {
    const name = backupName(new Date('2026-01-02T03:04:05.678Z'))
    expect(name).toBe('socket-20260102T030405Z-manual.dump')
    expect(assertBackupName(name)).toBe(name)
  })

  it('recognises a taken port and moves the gateway to loopback ports', () => {
    expect(isPortConflict('Bind for 0.0.0.0:8000 failed: port is already allocated')).toBe(true)
    expect(isPortConflict('pull access denied')).toBe(false)
    expect(nextGatewayPorts(0)).toEqual({
      KONG_HTTP_PORT: '127.0.0.1:18000',
      KONG_HTTPS_PORT: '127.0.0.1:18443',
    })
    expect(nextGatewayPorts(1).KONG_HTTP_PORT).toBe('127.0.0.1:18010')
  })

  it('answers a browser while the install is not ready, without running its text', () => {
    const response = waitingResponse({ step: '<script>alert(1)</script>' })
    expect(response.startsWith('HTTP/1.1 503 ')).toBe(true)
    expect(response).not.toContain('<script>')
    const [head, body] = response.split('\r\n\r\n')
    expect(head).toContain(`Content-Length: ${Buffer.byteLength(body)}`)
    expect(waitingResponse({ error: 'no' })).toContain('Socket could not start')
  })
})

describe('the secret of the project helper', () => {
  it('finds the file of a helper that has a secret of its own', () => {
    const containerEnv = ['PATH=/usr/bin', 'SOCKET_PROVISIONER_TOKEN_FILE=/run/socket-helper/token']
    expect(helperTokenFile(containerEnv)).toBe('/run/socket-helper/token')
  })

  it('falls back to the older token when the helper names no file', () => {
    expect(helperTokenFile(['PATH=/usr/bin', 'JWT_SECRET=x'])).toBeNull()
    expect(helperTokenFile(['SOCKET_PROVISIONER_TOKEN_FILE='])).toBeNull()
    expect(helperTokenFile(['SOCKET_PROVISIONER_TOKEN_FILE=token'])).toBeNull()
    expect(helperTokenFile(undefined)).toBeNull()
  })

  it('accepts only what the helper writes', () => {
    expect(isHelperSecret('a'.repeat(64))).toBe(true)
    expect(isHelperSecret('cat: /run/socket-helper/token: No such file or directory')).toBe(false)
    expect(isHelperSecret('')).toBe(false)
  })
})
