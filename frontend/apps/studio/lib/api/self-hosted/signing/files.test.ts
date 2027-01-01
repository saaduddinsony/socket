import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  authKeysFile,
  canWriteProjectKeys,
  projectKeyFiles,
  realtimeStartsWith,
  storageKeysEnv,
  writeProjectKeys,
} from './files'
import { newSigningKey, prepare, retire, signToken, switchOver } from './state'
import {
  canKeepSigning,
  dropSigning,
  forgetSigningForTests,
  keepSigning,
  readSigning,
  refsWithSigning,
  sealSigning,
  storedSigning,
} from './store'

// As someone may have typed it into .env
const FIRST = 'odd "secret" with $dollars \\ and more'
const first = {
  kid: 'socket-first-01234567',
  secret: FIRST,
  anonKey: signToken({ role: 'anon' }, FIRST),
  serviceKey: signToken({ role: 'service_role' }, FIRST),
  createdAt: '',
}
const next = newSigningKey(first)
const prepared = prepare({ current: first }, next)
const switched = switchOver(prepared)
const settled = retire(switched)

let folder: string
beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), 'signing-'))
  vi.stubEnv('SOCKET_BACKUP_DIR', folder)
  vi.stubEnv('SOCKET_PROJECT_KEYS_DIR', folder)
  fs.writeFileSync(
    path.join(folder, 'server-keys.json'),
    JSON.stringify({
      version: 1,
      keys: [{ id: '0123456789ab', key: Buffer.alloc(32, 7).toString('base64url') }],
    })
  )
})
afterEach(() => {
  vi.unstubAllEnvs()
  forgetSigningForTests()
})

describe('the files services read', () => {
  it('give PostgREST a secret for SQL as it reads its settings', () => {
    expect(projectKeyFiles(prepared)['data-api.conf']).toBe(
      'app.settings.jwt_secret = "odd \\"secret\\" with $$dollars \\\\ and more"\n'
    )
    expect(projectKeyFiles(switched)['data-api.conf']).toContain(next.secret)
  })

  it('keep the older key where only one is taken, until it ends', () => {
    expect(projectKeyFiles(switched)['realtime-check']).toContain(first.anonKey)
    expect(projectKeyFiles(settled)['realtime-check']).toContain(next.anonKey)
    expect(projectKeyFiles(settled)['realtime.env']).toContain(next.secret)
    expect(storageKeysEnv(switched)).toMatchObject({
      AUTH_JWT_SECRET: FIRST,
      SERVICE_KEY: next.serviceKey,
    })
  })

  it('give Realtime every accepted key for its start', () => {
    const list = (signing: typeof settled) =>
      JSON.parse(/^API_JWT_JWKS='(.*)'$/m.exec(projectKeyFiles(signing)['realtime.env'])![1]).keys
    expect(list(switched).map((key: { kid: string }) => key.kid)).toEqual([first.kid, next.kid])
    expect(list(settled).map((key: { kid: string }) => key.kid)).toEqual([next.kid])
  })

  it('hold nothing of a key that ended', () => {
    const all = [...Object.values(projectKeyFiles(settled)), authKeysFile(settled)].join('\n')
    expect(all).not.toContain(first.serviceKey)
    expect(all).not.toContain('dollars')
    expect(all).not.toContain(Buffer.from(FIRST).toString('base64url'))
  })

  it('are written only when they differ, keys.json last', () => {
    expect(canWriteProjectKeys()).toBe(true)
    const written = writeProjectKeys(prepared)
    expect(written).toEqual([
      'data-api',
      'data-api.conf',
      'realtime.env',
      'realtime-check',
      'keys.json',
    ])
    expect(writeProjectKeys(prepared)).toEqual([])
    // Realtime needs no restart for this step, only for the next one
    const startsWith = realtimeStartsWith()
    expect(startsWith).toMatch(/^API_JWT_SECRET='odd /)
    expect(writeProjectKeys(switched)).toEqual(['data-api.conf', 'keys.json'])
    expect(realtimeStartsWith()).toBe(startsWith)
    writeProjectKeys(settled)
    expect(realtimeStartsWith()).toBe(`API_JWT_SECRET='${next.secret}'`)
    vi.stubEnv('SOCKET_PROJECT_KEYS_DIR', path.join(folder, 'missing'))
    expect(canWriteProjectKeys()).toBe(false)
    expect(() => writeProjectKeys(prepared)).toThrow(/Update docker-compose.yml/)
  })
})

describe('where the keys are kept', () => {
  it('is a sealed file, one entry per project', () => {
    expect(canKeepSigning()).toBe(true)
    expect(readSigning('default')).toBeUndefined()
    keepSigning('default', sealSigning('default', switched))
    keepSigning('abcdef', sealSigning('abcdef', prepared))
    expect(readSigning('default')).toEqual(switched)
    expect(readSigning('abcdef')).toEqual(prepared)
    expect(refsWithSigning()).toEqual(['default', 'abcdef'])

    const text = fs.readFileSync(path.join(folder, 'signing.json'), 'utf8')
    for (const secret of [FIRST, next.secret, next.serviceKey]) expect(text).not.toContain(secret)
    expect(fs.statSync(path.join(folder, 'signing.json')).mode & 0o777).toBe(0o600)

    dropSigning('abcdef')
    expect(readSigning('abcdef')).toBeUndefined()
    expect(readSigning('default')).toEqual(switched)
  })

  it('does not open for another project', () => {
    keepSigning('abcdef', sealSigning('default', switched))
    expect(readSigning('abcdef')).toBeUndefined()
  })

  it('is read again when another process wrote it', () => {
    keepSigning('default', sealSigning('default', prepared))
    expect(readSigning('default')?.step).toBe('prepared')
    const { changedAt, sealed } = sealSigning('default', settled)
    fs.writeFileSync(
      path.join(folder, 'signing.json'),
      JSON.stringify({ version: 1, projects: { default: { changedAt, sealed } } })
    )
    expect(readSigning('default')?.step).toBe('settled')
    expect(storedSigning('default')?.applied).toBeUndefined()
  })

  it('needs a key of the server', () => {
    vi.stubEnv('SOCKET_BACKUP_DIR', path.join(folder, 'elsewhere'))
    expect(canKeepSigning()).toBe(false)
    expect(readSigning('default')).toBeUndefined()
  })
})
