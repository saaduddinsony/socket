import crypto from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { addressProblem } from './address'
import { getIntegrationSecrets, projectsWithSecrets, setIntegrationSecrets } from './secrets'
import { isSignedByStripe } from './stripe/signature'

let folder: string
beforeEach(() => {
  folder = mkdtempSync(path.join(os.tmpdir(), 'socket-integrations-'))
  vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', folder)
})
afterEach(() => {
  vi.unstubAllEnvs()
  rmSync(folder, { recursive: true, force: true })
})

describe('the keys of other services', () => {
  const file = () => path.join(folder, '.socket-integrations.json')

  it('are kept per project and per service, in a file only Studio can read', () => {
    setIntegrationSecrets('shop', 'stripe', { key: 'key-one' })
    setIntegrationSecrets('blog', 'stripe', { key: 'key-two' })
    expect(statSync(file()).mode & 0o777).toBe(0o600)
    expect(getIntegrationSecrets('shop', 'stripe')).toEqual({ key: 'key-one' })
    expect(getIntegrationSecrets('shop', 'vercel')).toBeUndefined()
    expect(projectsWithSecrets('stripe')).toEqual(['shop', 'blog'])

    setIntegrationSecrets('shop', 'stripe', undefined)
    expect(projectsWithSecrets('stripe')).toEqual(['blog'])
    expect(readFileSync(file(), 'utf8')).not.toContain('key-one')
  })

  it('are not found under the name of something every object has', () => {
    setIntegrationSecrets('shop', 'stripe', { key: 'key-one' })
    expect(getIntegrationSecrets('constructor', 'stripe')).toBeUndefined()
  })

  it('are not lost when the file is damaged', () => {
    writeFileSync(file(), '{"shop":')
    expect(() => setIntegrationSecrets('blog', 'stripe', { key: 'x' })).toThrow()
    expect(readFileSync(file(), 'utf8')).toBe('{"shop":')
  })

  it('are refused where there is no folder for them', () => {
    vi.stubEnv('SOCKET_INTEGRATION_SECRETS_DIR', '')
    vi.stubEnv('SNIPPETS_MANAGEMENT_FOLDER', '')
    expect(getIntegrationSecrets('shop', 'stripe')).toBeUndefined()
    expect(() => setIntegrationSecrets('shop', 'stripe', { key: 'x' })).toThrow(/no folder/)
    expect(existsSync(file())).toBe(false)
  })
})

describe('an address another company has to reach', () => {
  it.each([
    'http://localhost:8000',
    'https://192.168.1.4',
    'https://10.0.0.2',
    'https://172.20.0.3',
    'https://[::1]',
    'https://socket.local',
    'https://kong',
    'http://socket.example.com',
    '',
  ])('refuses %s', (address) => {
    expect(addressProblem(address, 'Stripe')).toBeTruthy()
  })

  it('takes a public one', () => {
    expect(addressProblem('https://socket.example.com/projects/shop', 'Stripe')).toBeUndefined()
    expect(addressProblem('https://172.15.0.1', 'Stripe')).toBeUndefined()
  })
})

describe("Stripe's signature", () => {
  const now = 1_700_000_000_000
  const payload = Buffer.from('{"id":"evt_1"}')
  const sign = (secret: string, seconds = now / 1000, body = payload) =>
    crypto.createHmac('sha256', secret).update(`${seconds}.`).update(body).digest('hex')

  it('lets a signed message in, also beside an older signature', () => {
    const header = `t=${now / 1000},v1=${'0'.repeat(64)},v1=${sign('right')}`
    expect(isSignedByStripe(payload, header, 'right', now)).toBe(true)
  })

  it.each([
    ['no header', undefined],
    ['another secret', `t=${now / 1000},v1=${sign('wrong')}`],
    ['another body', `t=${now / 1000},v1=${sign('right', now / 1000, Buffer.from('{}'))}`],
    ['an old message', `t=${now / 1000 - 600},v1=${sign('right', now / 1000 - 600)}`],
    ['a changed time', `t=${now / 1000 + 1},v1=${sign('right')}`],
    ['another scheme', `t=${now / 1000},v0=${sign('right')}`],
    ['nonsense', 'v1=,t'],
  ])('refuses %s', (_what, header) => {
    expect(isSignedByStripe(payload, header, 'right', now)).toBe(false)
  })

  it('refuses everything while no secret is saved', () => {
    expect(isSignedByStripe(payload, `t=${now / 1000},v1=${sign('')}`, '', now)).toBe(false)
  })
})
