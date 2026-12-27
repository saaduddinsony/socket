import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createThirdPartyIssuer,
  deleteThirdPartyIssuer,
  issuerType,
  listThirdPartyIssuers,
  publicSigningKeys,
  refreshThirdPartyKeys,
  ThirdPartyAuthError,
} from './third-party-auth'
import { THIRD_PARTY_AUTH_SETUP } from './third-party-auth.sql'

const executeQuery = vi.hoisted(() => vi.fn())
vi.mock('./query', () => ({ executeQuery }))

const ISSUER = 'https://shop.clerk.accounts.dev'
const KEY = { kty: 'RSA', kid: 'k1', alg: 'RS256', use: 'sig', n: 'abc', e: 'AQAB' }

/** What the provider answers, by address */
let web: Record<string, unknown>
/** The statements sent to the database, in order */
let statements: { query: string; parameters?: unknown[] }[]
let rows: Record<string, unknown>[]

beforeEach(() => {
  web = {
    [`${ISSUER}/.well-known/openid-configuration`]: {
      issuer: ISSUER,
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
    },
    [`${ISSUER}/.well-known/jwks.json`]: { keys: [{ ...KEY, d: 'private', extra: 'x' }] },
  }
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const answer = web[String(input)]
    if (answer === undefined) return new Response('no', { status: 404 })
    return new Response(typeof answer === 'string' ? answer : JSON.stringify(answer))
  })
  statements = []
  rows = []
  executeQuery.mockImplementation(async (options: { query: string; parameters?: unknown[] }) => {
    statements.push(options)
    const { query } = options
    if (query.includes('to_regclass')) return { data: [{ installed: true }] }
    if (query.startsWith('insert')) {
      return { data: [{ id: 'new', oidc_issuer_url: options.parameters?.[1] }] }
    }
    if (query.startsWith('delete') && query.includes('returning')) return { data: rows }
    if (query.startsWith('select')) return { data: rows }
    return { data: [] }
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  executeQuery.mockReset()
})

const refused = async (promise: Promise<unknown>) => {
  const error = await promise.then(
    () => undefined,
    (e) => e
  )
  expect(error).toBeInstanceOf(ThirdPartyAuthError)
  return error as ThirdPartyAuthError
}

describe('the keys taken from a provider', () => {
  it('keeps the public parts of signing keys only', () => {
    expect(
      publicSigningKeys({
        keys: [
          { ...KEY, d: 'private', p: 'x', x5c: ['cert'] },
          { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'e1' },
          { ...KEY, kid: 'enc', use: 'enc' },
          { kty: 'oct', k: 'c2VjcmV0' },
          { kty: 'RSA', n: 'abc' },
          { ...KEY, kid: 'hs', alg: 'HS256' },
        ],
      })
    ).toEqual([
      { kty: 'RSA', n: 'abc', e: 'AQAB', kid: 'k1', alg: 'RS256', use: 'sig' },
      { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', kid: 'e1', use: 'sig' },
    ])
  })

  it('takes nothing from an answer that is not a key set', () => {
    expect(publicSigningKeys(null)).toEqual([])
    expect(publicSigningKeys({ keys: 'x' })).toEqual([])
    expect(publicSigningKeys({ keys: [null, 'x', {}] })).toEqual([])
  })
})

describe('naming a provider by its issuer', () => {
  it.each([
    ['https://securetoken.google.com/my-app', 'firebase'],
    ['https://cognito-idp.eu-west-1.amazonaws.com/eu-west-1_abc', 'awsCognito'],
    ['https://shop.eu.auth0.com/', 'auth0'],
    ['https://shop.clerk.accounts.dev', 'clerk'],
    ['https://clerk.shop.example', 'clerk'],
    ['https://api.workos.com/user_management/client_1', 'workos'],
    ['https://login.shop.example', 'custom'],
    // not fooled by a name that only contains a provider's
    ['https://auth0.com.attacker.example', 'custom'],
  ])('%s is %s', (issuer, type) => {
    expect(issuerType(issuer)).toBe(type)
  })
})

describe('adding a provider', () => {
  it('reads its keys, saves the public parts and hands them to the data API', async () => {
    const created = await createThirdPartyIssuer({ oidc_issuer_url: `${ISSUER}/` })
    expect(created.oidc_issuer_url).toBe(ISSUER)

    expect(statements[0].query).toBe(THIRD_PARTY_AUTH_SETUP)
    const insert = statements.find((s) => s.query.startsWith('insert'))!
    expect(insert.parameters).toEqual([
      'clerk',
      ISSUER,
      `${ISSUER}/.well-known/jwks.json`,
      JSON.stringify({
        keys: [{ kty: 'RSA', n: 'abc', e: 'AQAB', kid: 'k1', alg: 'RS256', use: 'sig' }],
      }),
    ])
    expect(statements.at(-1)!.query).toBe('select _socket_auth.apply($1)')
  })

  it('saves the issuer the way the provider writes it', async () => {
    const auth0 = 'https://shop.eu.auth0.com'
    web[`${auth0}/.well-known/openid-configuration`] = {
      issuer: `${auth0}/`,
      jwks_uri: `${auth0}/.well-known/jwks.json`,
    }
    web[`${auth0}/.well-known/jwks.json`] = { keys: [KEY] }
    await createThirdPartyIssuer({ oidc_issuer_url: auth0 })
    expect(statements.find((s) => s.query.startsWith('insert'))!.parameters?.[1]).toBe(`${auth0}/`)
  })

  it.each([
    ['nothing', undefined],
    ['an address without https', 'http://shop.clerk.accounts.dev'],
    ['an address with a password', 'https://user:pw@shop.clerk.accounts.dev'],
    ['this server itself', 'https://localhost/issuer'],
    ['something that is not an address', 'clerk'],
  ])('refuses %s', async (_, address) => {
    await refused(createThirdPartyIssuer({ oidc_issuer_url: address }))
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(statements).toEqual([])
  })

  it('refuses keys that are typed in, which would go stale', async () => {
    await refused(createThirdPartyIssuer({ custom_jwks: { keys: [KEY] } }))
    await refused(createThirdPartyIssuer({ jwks_url: `${ISSUER}/.well-known/jwks.json` }))
    expect(statements).toEqual([])
  })

  it('refuses a provider that describes itself under another name', async () => {
    web[`${ISSUER}/.well-known/openid-configuration`] = {
      issuer: 'https://other.example',
      jwks_uri: `${ISSUER}/.well-known/jwks.json`,
    }
    expect((await refused(createThirdPartyIssuer({ oidc_issuer_url: ISSUER }))).message).toMatch(
      /another name/
    )
    expect(statements).toEqual([])
  })

  it('refuses keys that are not served over https', async () => {
    web[`${ISSUER}/.well-known/openid-configuration`] = {
      issuer: ISSUER,
      jwks_uri: 'http://shop.clerk.accounts.dev/jwks',
    }
    await refused(createThirdPartyIssuer({ oidc_issuer_url: ISSUER }))
    expect(statements).toEqual([])
  })

  it('refuses a provider without a usable key, or one that cannot be reached', async () => {
    web[`${ISSUER}/.well-known/jwks.json`] = { keys: [{ kty: 'oct', k: 'c2VjcmV0' }] }
    expect((await refused(createThirdPartyIssuer({ oidc_issuer_url: ISSUER }))).status).toBe(502)

    delete web[`${ISSUER}/.well-known/openid-configuration`]
    expect((await refused(createThirdPartyIssuer({ oidc_issuer_url: ISSUER }))).status).toBe(502)

    vi.mocked(globalThis.fetch).mockRejectedValue(new Error('no network'))
    expect((await refused(createThirdPartyIssuer({ oidc_issuer_url: ISSUER }))).status).toBe(502)
    expect(statements).toEqual([])
  })

  it('refuses a provider that is already there, with or without a final slash', async () => {
    rows = [{ issuer: `${ISSUER}/` }]
    expect((await refused(createThirdPartyIssuer({ oidc_issuer_url: ISSUER }))).status).toBe(409)
    expect(statements.some((s) => s.query.startsWith('insert'))).toBe(false)
  })

  it('takes the provider out again when its keys cannot be handed to the data API', async () => {
    const before = executeQuery.getMockImplementation()!
    executeQuery.mockImplementation(async (options: { query: string }) => {
      if (options.query === 'select _socket_auth.apply($1)') {
        statements.push(options)
        return { error: new Error('no secret') }
      }
      return before(options)
    })
    await expect(createThirdPartyIssuer({ oidc_issuer_url: ISSUER })).rejects.toThrow('no secret')
    expect(statements.at(-1)).toMatchObject({
      query: 'delete from _socket_auth.third_party_issuers where id = $1',
      parameters: ['new'],
    })
  })
})

describe('listing and removing providers', () => {
  it('lists nothing, and touches nothing, in a database that never had one', async () => {
    executeQuery.mockImplementation(async (options: { query: string }) => {
      statements.push(options)
      return { data: [{ installed: false }] }
    })
    expect(await listThirdPartyIssuers()).toEqual([])
    expect(statements).toHaveLength(1)
    await refreshThirdPartyKeys()
    expect(statements).toHaveLength(2)
  })

  it('removes a provider and takes its keys away from the data API', async () => {
    rows = [{ id: '0b0e7a4e-5d0c-4f5e-9d67-0a6a1d7c9f10' }]
    await deleteThirdPartyIssuer('0b0e7a4e-5d0c-4f5e-9d67-0a6a1d7c9f10')
    expect(statements.at(-1)!.query).toBe('select _socket_auth.apply($1)')
  })

  it('refuses an id that is not one, and a provider that is not there', async () => {
    await refused(deleteThirdPartyIssuer("x'; drop table users; --"))
    expect(statements).toEqual([])
    expect(
      (await refused(deleteThirdPartyIssuer('0b0e7a4e-5d0c-4f5e-9d67-0a6a1d7c9f10'))).status
    ).toBe(404)
    expect(statements.some((s) => s.query.includes('apply'))).toBe(false)
  })
})

describe('keeping keys current', () => {
  const issuer = (resolvedAt: number) => ({
    id: 'i1',
    oidc_issuer_url: ISSUER,
    jwks_url: `${ISSUER}/.well-known/jwks.json`,
    resolved_at: new Date(resolvedAt).toISOString(),
  })
  const NOW = Date.UTC(2026, 0, 2)

  it('reads keys again after an hour', async () => {
    rows = [issuer(NOW - 61 * 60 * 1000)]
    await refreshThirdPartyKeys(NOW)
    const update = statements.find((s) => s.query.startsWith('update'))!
    expect(update.parameters?.[0]).toBe('i1')
    expect(statements.at(-1)!.query).toBe('select _socket_auth.apply($1)')
  })

  it('leaves fresh keys alone and still checks the data API has them', async () => {
    rows = [issuer(NOW - 5 * 60 * 1000)]
    await refreshThirdPartyKeys(NOW)
    expect(globalThis.fetch).not.toHaveBeenCalled()
    expect(statements.at(-1)!.query).toBe('select _socket_auth.apply($1)')
  })

  it('keeps the keys from last time when the provider cannot be reached', async () => {
    rows = [issuer(NOW - 2 * 60 * 60 * 1000)]
    vi.mocked(globalThis.fetch).mockRejectedValue(new Error('no network'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await refreshThirdPartyKeys(NOW)
    expect(statements.some((s) => s.query.startsWith('update'))).toBe(false)
    expect(statements.at(-1)!.query).toBe('select _socket_auth.apply($1)')
  })
})
