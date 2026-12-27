import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'

import {
  checkPublicHttpsUrl,
  fetchPublicJson,
  FetchFailedError,
  isPublicAddress,
  resolvePublic,
  UnsafeAddressError,
} from './safe-fetch'

describe('which addresses count as the public internet', () => {
  it.each([
    '127.0.0.1',
    '127.8.9.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.1.1',
    '169.254.169.254', // cloud metadata
    '100.64.0.1',
    '0.0.0.0',
    '192.0.0.8',
    '198.18.0.1',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    'fe80::1',
    'fc00::1',
    'fd12:3456::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.1.2.3',
    '::ffff:a9fe:a9fe', // 169.254.169.254 written in hex
    '64:ff9b::a00:1', // NAT64 of 10.0.0.1
    '64:ff9b:1::808:808', // local-use NAT64, whatever the last 32 bits are
    '64:ff9b:0:1::808:808',
    '2002:7f00:1::', // 6to4 of 127.0.0.1
    '2001:db8::1',
    '2001::1', // Teredo
    'not-an-address',
    '',
  ])('refuses %s', (address) => {
    expect(isPublicAddress(address)).toBe(false)
  })

  it.each([
    '8.8.8.8',
    '1.1.1.1',
    '172.15.0.1',
    '172.32.0.1',
    '160.79.104.10',
    '2606:4700::1111',
    '::ffff:8.8.8.8',
  ])('accepts %s', (address) => {
    expect(isPublicAddress(address)).toBe(true)
  })
})

describe('which addresses may be fetched at all', () => {
  it.each([
    'http://example.com/app.json',
    'https://127.0.0.1/app.json',
    'https://2130706433/app.json', // 127.0.0.1 as one number
    'https://0x7f.1/app.json',
    'https://[::1]/app.json',
    'https://localhost/app.json',
    'https://db/app.json',
    'https://studio.internal/app.json',
    'https://printer.local/app.json',
    'https://user:pass@example.com/app.json',
    'https://example.com:8443/app.json',
    'https://example.com/app.json#x',
    'file:///etc/passwd',
    'nonsense',
  ])('refuses %s', (url) => {
    expect(() => checkPublicHttpsUrl(url)).toThrow(UnsafeAddressError)
  })

  it('accepts an ordinary https address', () => {
    expect(checkPublicHttpsUrl('https://claude.ai/oauth/x').hostname).toBe('claude.ai')
  })

  it('refuses a name when even one of its addresses is private', async () => {
    const resolver = async () => [
      { address: '8.8.8.8', family: 4 },
      { address: '10.0.0.7', family: 4 },
    ]
    await expect(resolvePublic('mixed.example.com', resolver)).rejects.toThrow(UnsafeAddressError)
  })

  it('refuses a public name that points at this server', async () => {
    const resolver = async () => [{ address: '127.0.0.1', family: 4 }]
    await expect(
      fetchPublicJson('https://rebind.example.com/app.json', { resolver })
    ).rejects.toThrow(UnsafeAddressError)
  })
})

/** A stand-in for https.request that answers from memory and records what it was asked. */
function fakeTransport(answer: { status?: number; type?: string; body?: string; hang?: boolean }) {
  const calls: any[] = []
  const transport = ((options: any, onResponse: (response: any) => void) => {
    calls.push(options)
    const request = new EventEmitter() as any
    request.destroy = vi.fn()
    request.end = () => {
      if (answer.hang) return
      const response = new EventEmitter() as any
      response.statusCode = answer.status ?? 200
      response.headers = { 'content-type': answer.type ?? 'application/json' }
      response.resume = vi.fn()
      onResponse(response)
      queueMicrotask(() => {
        response.emit('data', Buffer.from(answer.body ?? '{}'))
        response.emit('end')
      })
    }
    return request
  }) as any
  return { transport, calls }
}

const resolver = async () => [{ address: '93.184.216.34', family: 4 }]

describe('fetching a document from a public address', () => {
  it('connects to the address that was checked, and never looks the name up again', async () => {
    const { transport, calls } = fakeTransport({ body: '{"ok":true}' })
    expect(await fetchPublicJson('https://example.com/app.json', { resolver, transport })).toEqual({
      ok: true,
    })
    const lookup = calls[0].lookup
    const seen = await new Promise((resolve) =>
      lookup('anything-else.example', {}, (_: unknown, address: string) => resolve(address))
    )
    expect(seen).toBe('93.184.216.34')
    expect(calls[0].agent).toBe(false)
    expect(calls[0].servername).toBe('example.com')
  })

  it('does not follow a redirect', async () => {
    const { transport, calls } = fakeTransport({ status: 302 })
    await expect(
      fetchPublicJson('https://example.com/app.json', { resolver, transport })
    ).rejects.toThrow(FetchFailedError)
    expect(calls).toHaveLength(1)
  })

  it('refuses an answer that is not JSON, too large, or too slow', async () => {
    const html = fakeTransport({ type: 'text/html', body: '<html>' })
    await expect(
      fetchPublicJson('https://example.com/a', { resolver, transport: html.transport })
    ).rejects.toThrow('JSON')

    const large = fakeTransport({ body: `"${'x'.repeat(5000)}"` })
    await expect(
      fetchPublicJson('https://example.com/a', {
        resolver,
        transport: large.transport,
        maxBytes: 1000,
      })
    ).rejects.toThrow('too large')

    const slow = fakeTransport({ hang: true })
    await expect(
      fetchPublicJson('https://example.com/a', {
        resolver,
        transport: slow.transport,
        timeoutMs: 20,
      })
    ).rejects.toThrow('too long')
  })
})

describe('one host the server owner named may be private', () => {
  it('still refuses a private name by default', () => {
    expect(() => checkPublicHttpsUrl('https://keycloak.corp.internal/x')).toThrow(UnsafeAddressError)
  })

  it('accepts exactly that host, and only that host', () => {
    const allow = 'keycloak.corp.internal'
    expect(checkPublicHttpsUrl('https://keycloak.corp.internal/x', allow).hostname).toBe(
      'keycloak.corp.internal'
    )
    // a different private host is still refused even when one host is allowed
    expect(() => checkPublicHttpsUrl('https://other.corp.internal/x', allow)).toThrow(
      UnsafeAddressError
    )
    // the match is exact: a subdomain of the allowed host is not the allowed host
    expect(() => checkPublicHttpsUrl('https://sso.keycloak.corp.internal/x', allow)).toThrow(
      UnsafeAddressError
    )
    // the allowance never drops https, a login or a numeric address
    expect(() => checkPublicHttpsUrl('http://keycloak.corp.internal/x', allow)).toThrow(
      UnsafeAddressError
    )
    expect(() => checkPublicHttpsUrl('https://10.0.0.5/x', '10.0.0.5')).toThrow(UnsafeAddressError)
  })

  it('lets that one host resolve to a private address, but no other', async () => {
    const privateResolver = async () => [{ address: '10.10.0.9', family: 4 }]
    const { transport } = fakeTransport({ body: '{"ok":true}' })
    expect(
      await fetchPublicJson('https://keycloak.corp.internal/.well-known/openid-configuration', {
        resolver: privateResolver,
        transport,
        allowHost: 'keycloak.corp.internal',
      })
    ).toEqual({ ok: true })
    // the same private address is refused for a host the owner did not name
    await expect(
      fetchPublicJson('https://keycloak.corp.internal/x', {
        resolver: privateResolver,
        transport,
        allowHost: 'other.corp.internal',
      })
    ).rejects.toThrow(UnsafeAddressError)
  })
})

describe('posting a form to a public address', () => {
  it('POSTs and returns the JSON answer', async () => {
    const { transport, calls } = fakeTransport({ body: '{"access_token":"x"}' })
    const out = await (await import('./safe-fetch')).fetchPublicJsonPost(
      'https://id.example.com/token',
      { grant_type: 'authorization_code', code: 'abc' },
      { resolver, transport, headers: { authorization: 'Basic zzz' } }
    )
    expect(out).toEqual({ access_token: 'x' })
    expect(calls[0].method).toBe('POST')
    expect(calls[0].headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(calls[0].headers.authorization).toBe('Basic zzz')
    expect(calls[0].servername).toBe('id.example.com')
  })

  it('applies the same guard: a private address is refused', async () => {
    const privateResolver = async () => [{ address: '10.0.0.5', family: 4 }]
    const post = (await import('./safe-fetch')).fetchPublicJsonPost
    await expect(
      post('https://id.example.com/token', { a: 'b' }, { resolver: privateResolver })
    ).rejects.toThrow(UnsafeAddressError)
  })
})
