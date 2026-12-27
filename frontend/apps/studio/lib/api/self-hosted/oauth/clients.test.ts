import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  cleanClientName,
  clearClientCache,
  clientFromMetadata,
  InvalidClientError,
  isAllowedRedirectUri,
  KNOWN_CLIENTS,
  normalizeRegistration,
  redirectMatches,
  resolveMetadataClient,
} from './clients'
import { FetchFailedError } from './safe-fetch'

const CLAUDE = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
const CLAUDE_CODE = 'https://claude.ai/oauth/claude-code-client-metadata'

describe('where an app may be sent back to', () => {
  it('compares the address letter by letter', () => {
    const declared = ['https://claude.ai/api/mcp/auth_callback']
    expect(redirectMatches(declared, 'https://claude.ai/api/mcp/auth_callback')).toBe(true)
    for (const other of [
      'https://claude.ai/api/mcp/auth_callback/',
      'https://claude.ai/api/mcp/auth_callback?x=1',
      'https://claude.ai.evil.example/api/mcp/auth_callback',
      'https://evil.example/?https://claude.ai/api/mcp/auth_callback',
      'https://claude.ai:444/api/mcp/auth_callback',
      'http://claude.ai/api/mcp/auth_callback',
      'https://CLAUDE.ai/api/mcp/auth_callback',
    ]) {
      expect(redirectMatches(declared, other), other).toBe(false)
    }
  })

  it('ignores the port only for an app on the same computer', () => {
    const declared = KNOWN_CLIENTS[CLAUDE_CODE].redirect_uris
    expect(redirectMatches(declared, 'http://localhost:3118/callback')).toBe(true)
    expect(redirectMatches(declared, 'http://127.0.0.1:50999/callback')).toBe(true)
    expect(redirectMatches(declared, 'http://localhost:3118/other')).toBe(false)
    expect(redirectMatches(declared, 'http://localhost.evil.example:3118/callback')).toBe(false)
    expect(redirectMatches(declared, 'https://localhost:3118/callback')).toBe(false)
    expect(redirectMatches(declared, 'http://192.168.1.5:3118/callback')).toBe(false)
    // A port is part of an https address like everything else
    expect(redirectMatches(['https://app.example/cb'], 'https://app.example:8443/cb')).toBe(false)
  })

  it('never accepts an address that runs code or leaves by plain http', () => {
    for (const uri of [
      'javascript:alert(1)',
      'data:text/html,<script>',
      'file:///etc/passwd',
      'http://example.com/cb',
      'https://example.com/cb#fragment',
      'https://user:pw@example.com/cb',
      'https://example.com/a b',
      42,
      null,
    ]) {
      expect(isAllowedRedirectUri(uri), String(uri)).toBe(false)
    }
    expect(isAllowedRedirectUri('cursor://anysphere.cursor-mcp/oauth/callback')).toBe(true)
  })
})

describe('an app that names itself by an address', () => {
  beforeEach(() => clearClientCache())

  it('must be described by the very document at that address', () => {
    const doc = {
      client_id: CLAUDE,
      client_name: 'Claude',
      redirect_uris: ['https://claude.ai/cb'],
    }
    expect(clientFromMetadata(CLAUDE, doc, 'known')).toMatchObject({
      id: CLAUDE,
      name: 'Claude',
      host: 'claude.ai',
    })
    expect(() => clientFromMetadata('https://evil.example/app.json', doc, 'metadata')).toThrow(
      InvalidClientError
    )
  })

  it('refuses a description with a return address that is not allowed', () => {
    const doc = { client_id: CLAUDE, redirect_uris: ['http://evil.example/cb'] }
    expect(() => clientFromMetadata(CLAUDE, doc, 'metadata')).toThrow(InvalidClientError)
    expect(() => clientFromMetadata(CLAUDE, { client_id: CLAUDE }, 'metadata')).toThrow()
    expect(() =>
      clientFromMetadata(
        CLAUDE,
        {
          client_id: CLAUDE,
          redirect_uris: ['https://a.example/'],
          token_endpoint_auth_method: 'client_secret_post',
        },
        'metadata'
      )
    ).toThrow()
  })

  it('shows a made-up name as one short line', () => {
    expect(cleanClientName('Claude\n\n  Trusted by Socket\u202e', 'x')).toBe(
      'Claude Trusted by Socket'
    )
    expect(cleanClientName('a'.repeat(500), 'x')).toHaveLength(80)
    expect(cleanClientName('   ', 'fallback.example')).toBe('fallback.example')
    expect(cleanClientName(undefined, 'fallback.example')).toBe('fallback.example')
  })

  it('reads the document once and remembers it for an hour', async () => {
    const fetcher = vi.fn(async () => ({
      client_id: 'https://app.example/client.json',
      client_name: 'App',
      redirect_uris: ['https://app.example/cb'],
    }))
    const first = await resolveMetadataClient('https://app.example/client.json', fetcher, 0)
    await resolveMetadataClient('https://app.example/client.json', fetcher, 59 * 60 * 1000)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(first.kind).toBe('metadata')
    await resolveMetadataClient('https://app.example/client.json', fetcher, 61 * 60 * 1000)
    expect(fetcher).toHaveBeenCalledTimes(2)
  })

  it('knows Claude even when the server cannot reach the internet', async () => {
    const offline = vi.fn(async () => {
      throw new FetchFailedError('It could not be reached')
    })
    const claude = await resolveMetadataClient(CLAUDE, offline)
    expect(claude).toMatchObject({
      name: 'Claude',
      kind: 'known',
      redirectUris: ['https://claude.ai/api/mcp/auth_callback'],
    })
    const code = await resolveMetadataClient(CLAUDE_CODE, offline)
    expect(code.redirectUris).toEqual(['http://localhost/callback', 'http://127.0.0.1/callback'])
  })

  it('does not know an app that only looks like Claude', async () => {
    const offline = async () => {
      throw new FetchFailedError('It could not be reached')
    }
    for (const id of [
      'https://claude.ai.evil.example/oauth/mcp-oauth-client-metadata',
      'https://claude.ai/oauth/mcp-oauth-client-metadata/',
      'https://claude.ai/',
      'https://claude.ai',
      'https://claude.ai/oauth/../oauth/mcp-oauth-client-metadata',
    ]) {
      await expect(resolveMetadataClient(id, offline), id).rejects.toThrow(InvalidClientError)
    }
  })
})

describe('an app that registers itself', () => {
  it('is stored with a clean name and its return addresses', () => {
    expect(
      normalizeRegistration({
        client_name: 'Cursor',
        redirect_uris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'http://127.0.0.1/cb'],
        grant_types: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_method: 'none',
      })
    ).toEqual({
      name: 'Cursor',
      redirectUris: ['cursor://anysphere.cursor-mcp/oauth/callback', 'http://127.0.0.1/cb'],
    })
  })

  it.each([
    [{}],
    [{ redirect_uris: [] }],
    [{ redirect_uris: ['http://example.com/cb'] }],
    [{ redirect_uris: ['javascript:alert(1)'] }],
    [{ redirect_uris: Array(11).fill('https://a.example/cb') }],
    [
      {
        redirect_uris: ['https://a.example/cb'],
        token_endpoint_auth_method: 'client_secret_basic',
      },
    ],
    [{ redirect_uris: ['https://a.example/cb'], grant_types: ['client_credentials'] }],
    ['text'],
    [null],
  ])('refuses %j', (body) => {
    expect(() => normalizeRegistration(body)).toThrow(InvalidClientError)
  })
})

describe('names of apps Socket cannot recognise', () => {
  const doc = (name: string) => ({
    client_id: 'https://apps.example.com/app.json',
    client_name: name,
    redirect_uris: ['https://apps.example.com/callback'],
  })

  it.each(['Claude', 'claude code', 'CLAUDE  Desktop', 'Ｃｌａｕｄｅ', 'Claude-Code (official)'])(
    'does not show %s for an app that is not the recognised one',
    (name) => {
      expect(
        clientFromMetadata('https://apps.example.com/app.json', doc(name), 'metadata').name
      ).toBe('apps.example.com')
      expect(
        normalizeRegistration({ client_name: name, redirect_uris: ['http://localhost/callback'] })
          .name
      ).toBe('An app')
    }
  )

  it('keeps other names, and the name of the recognised app itself', () => {
    expect(
      clientFromMetadata('https://apps.example.com/app.json', doc('Cursor'), 'metadata').name
    ).toBe('Cursor')
    expect(
      normalizeRegistration({ client_name: 'My tool', redirect_uris: ['http://localhost/cb'] }).name
    ).toBe('My tool')
    const claude = 'https://claude.ai/oauth/mcp-oauth-client-metadata'
    expect(
      clientFromMetadata(
        claude,
        { client_id: claude, client_name: 'Claude', redirect_uris: ['https://claude.ai/cb'] },
        'known'
      ).name
    ).toBe('Claude')
  })
})
