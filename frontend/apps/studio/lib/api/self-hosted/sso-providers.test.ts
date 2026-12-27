import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  createSsoProvider,
  deleteSsoProvider,
  listSsoProviders,
  parseDomains,
  SsoProviderError,
} from './sso-providers'

vi.mock('./project-stack', () => ({
  currentStack: () => ({ apiUrl: 'http://kong:8000', serviceKey: 'service-key' }),
}))

const answer = (status: number, body: unknown) =>
  new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
const fetchMock = vi.fn()
// The test setup watches the real fetch, so it is replaced per test and put back after
beforeEach(() => void vi.spyOn(globalThis, 'fetch').mockImplementation(fetchMock))
afterEach(() => {
  fetchMock.mockReset()
  vi.restoreAllMocks()
})

const row = {
  id: '5b3e0f1c-6a1e-4b7e-9d53-1c2f0a9e8d77',
  created_at: '2026-01-02T03:04:05Z',
  domains: [{ domain: 'example.com' }],
  saml: { entity_id: 'https://idp.example.com/saml', metadata_url: null },
}

describe('company SSO providers', () => {
  it('lists the providers of the project with the service key', async () => {
    fetchMock.mockResolvedValue(answer(200, { items: [row] }))
    expect(await listSsoProviders()).toEqual([
      {
        id: row.id,
        domains: ['example.com'],
        entityId: 'https://idp.example.com/saml',
        metadataUrl: null,
        createdAt: row.created_at,
      },
    ])
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://kong:8000/auth/v1/admin/sso/providers')
    expect(init.headers.apikey).toBe('service-key')
  })

  it('adds a provider by its metadata address and tidies the domains', async () => {
    fetchMock.mockResolvedValue(answer(201, row))
    await createSsoProvider({
      metadataUrl: ' https://idp.example.com/metadata ',
      domains: 'Example.com, example.com  other.example.org',
    })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
      type: 'saml',
      metadata_url: 'https://idp.example.com/metadata',
      domains: ['example.com', 'other.example.org'],
    })
  })

  it.each([
    [{ domains: 'example.com' }, 'metadata'],
    [{ metadataUrl: 'https://a.example', metadataXml: '<x/>' }, 'metadata'],
    [{ metadataUrl: 'http://idp.example.com/metadata' }, 'https://'],
    [{ metadataUrl: 'https://idp.example.com/m', domains: 'not a domain!' }, 'not a domain'],
    [{ metadataXml: 'x'.repeat(600 * 1024) }, 'too large'],
  ])('refuses %o before asking the Auth service', async (input, reason) => {
    await expect(createSsoProvider(input)).rejects.toThrow(reason)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('passes on why the Auth service refused', async () => {
    fetchMock.mockResolvedValue(answer(422, { msg: 'SAML Metadata does not contain an IDP' }))
    await expect(createSsoProvider({ metadataXml: '<x/>' })).rejects.toThrow(
      'SAML Metadata does not contain an IDP'
    )
  })

  it('says that SSO is off when the Auth service has no such address', async () => {
    fetchMock.mockResolvedValue(answer(404, '404 page not found'))
    await expect(listSsoProviders()).rejects.toMatchObject({ status: 409 })
  })

  it('removes a provider only by a real id', async () => {
    await expect(deleteSsoProvider('../users')).rejects.toBeInstanceOf(SsoProviderError)
    expect(fetchMock).not.toHaveBeenCalled()
    fetchMock.mockResolvedValue(answer(200, row))
    await deleteSsoProvider(row.id)
    expect(fetchMock.mock.calls[0][0]).toBe(
      `http://kong:8000/auth/v1/admin/sso/providers/${row.id}`
    )
    expect(fetchMock.mock.calls[0][1].method).toBe('DELETE')
  })

  it('reads domains from a list or from text', () => {
    expect(parseDomains(['A.example.com'])).toEqual(['a.example.com'])
    expect(parseDomains('')).toEqual([])
    expect(() => parseDomains('https://example.com')).toThrow(SsoProviderError)
  })
})
