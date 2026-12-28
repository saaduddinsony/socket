import { describe, expect, it } from 'vitest'

import { mergeKongConfig } from './kong.mjs'
import { checkSigning, dataApiEnv, dataApiSecret, serviceKeys } from './signing.mjs'

const OLD = 'old-secret-of-the-project-0123456789'
const NEW = 'new,secret of-0123456789'.replace(' ', '-')
const key = (name) => `head${name}.body${name}.sign${name}`
const k = (secret) => Buffer.from(secret).toString('base64url')

const signing = {
  secret: NEW,
  anonKey: key('NewAnon'),
  serviceKey: key('NewService'),
  plainSecret: OLD,
  acceptedSecrets: [OLD, NEW],
  acceptedServiceKeys: [key('OldService'), key('NewService')],
  keys: [
    { kid: 'socket-first-01234567', k: k(OLD) },
    { kid: 'socket-0123456789ab', k: k(NEW) },
  ],
}
const secrets = { jwtSecret: OLD, anonKey: key('OldAnon'), serviceKey: key('OldService') }

describe('the signing keys Studio sends', () => {
  it('are taken as they are, with the key made from the secret and not from the request', () => {
    expect(checkSigning(undefined)).toBeNull()
    const checked = checkSigning({
      ...signing,
      keys: [{ ...signing.keys[0], k: 'something-else', extra: 'x' }, signing.keys[1]],
    })
    expect(checked.keys[0]).toEqual({
      kty: 'oct',
      alg: 'HS256',
      use: 'sig',
      kid: 'socket-first-01234567',
      k: k(OLD),
    })
  })

  it('are refused when anything is missing or could end a line of settings', () => {
    for (const change of [
      { secret: '' },
      { secret: `${NEW}\nX=1` },
      { secret: "quote'-0123456789-0123" },
      { anonKey: 'no-token' },
      { acceptedSecrets: [] },
      { acceptedSecrets: [OLD, NEW, NEW] },
      { keys: [signing.keys[0]] },
      { keys: [{ kid: '../x' }, signing.keys[1]] },
      { acceptedServiceKeys: undefined },
    ]) {
      expect(() => checkSigning({ ...signing, ...change })).toThrow(/not valid/)
    }
  })
})

describe('what the services of a project get', () => {
  it('is what they always had until the secret is replaced', () => {
    expect(dataApiEnv(null, OLD)).toEqual({
      PGRST_JWT_SECRET: OLD,
      PGRST_APP_SETTINGS_JWT_SECRET: OLD,
    })
    expect(serviceKeys(secrets, null)).toEqual({
      ...secrets,
      otherSecrets: '',
      otherServiceKeys: '',
      publicKeys: '',
    })
  })

  it('is every accepted key for the Data API, and the one in use for SQL that signs', () => {
    const checked = checkSigning(signing)
    expect(JSON.parse(dataApiSecret(checked, OLD)).keys).toHaveLength(2)
    expect(dataApiEnv(checked, OLD).PGRST_APP_SETTINGS_JWT_SECRET).toBe(NEW)
  })

  it('is the key in use, with the other one as a list', () => {
    const keys = serviceKeys(secrets, checkSigning(signing))
    expect(keys).toMatchObject({ jwtSecret: NEW, serviceKey: key('NewService') })
    expect(JSON.parse(keys.otherSecrets)).toEqual([OLD])
    expect(JSON.parse(keys.otherServiceKeys)).toEqual([key('OldService')])
  })
})

describe('the gateway', () => {
  const KONG = `_format_version: '2.1'
consumers:
  - username: anon
    keyauth_credentials:
      - key: ${key('OldAnon')}
  - username: service_role
    keyauth_credentials:
      - key: ${key('OldService')}
acls:
  - consumer: anon
    group: anon
  - consumer: service_role
    group: admin
services:
  - name: rest
    routes: []
plugins:
  - name: post-function
    config:
      access:
        - |
          -- socket-keys-begin
          P['default'] = { anon = '${key('OldAnon')}', service = '${key('OldService')}', legacy = true, keys = {} }
          -- socket-keys-end
`
  const other = { kid: 'socket-first-01234567', anon: key('OldAnon'), service: key('OldService') }
  const now = { anonKey: key('NewAnon'), serviceKey: key('NewService') }
  const newest = 'socket-0123456789ab'
  const project = { ref: 'abcdef', aliases: [], ...now }

  it('accepts both pairs of a project while its secret is being replaced', () => {
    const merged = mergeKongConfig(KONG, [{ ...project, other, newest }])
    expect(merged).toContain(`- key: ${key('NewAnon')}\n      - key: ${key('OldAnon')}`)
    expect(merged).toContain(`- key: ${key('NewService')}\n      - key: ${key('OldService')}`)
    expect(merged).toContain(`other_service = '${key('OldService')}', id = 'abcdef', newest = '${newest}'`)
  })

  it('does not know the old pair any more once it has ended', () => {
    const merged = mergeKongConfig(KONG, [project])
    expect(merged.split('abcdef').join('')).not.toContain('newest =')
    expect(merged.match(new RegExp(key('OldService'), 'g'))).toHaveLength(2) // the default project's own
  })

  it('does the same for the first project, whose first keys it was started with', () => {
    const both = mergeKongConfig(KONG, [], { signing: now, other, newest })
    expect(both).toContain(`anon = '${key('NewAnon')}', service = '${key('NewService')}'`)
    expect(both).toContain(`- key: ${key('OldService')}`)
    expect(both).toContain('- consumer: socket_keys_service\n    group: admin')

    const ended = mergeKongConfig(KONG, [], { signing: now })
    expect(ended).not.toContain(key('OldAnon'))
    expect(ended).not.toContain(key('OldService'))
    expect(ended).toContain(`- key: ${key('NewService')}\n`)
  })

  it('refuses names and keys that could leave the text they stand in', () => {
    const set = (change) => () => mergeKongConfig(KONG, [{ ...project, other, newest, ...change }])
    expect(set({ newest: "x' }" })).toThrow()
    expect(set({ newest: undefined })).toThrow()
    expect(set({ other: { ...other, kid: 'a b' } })).toThrow()
    expect(set({ other: { ...other, anon: "a'b" } })).toThrow()
  })
})
