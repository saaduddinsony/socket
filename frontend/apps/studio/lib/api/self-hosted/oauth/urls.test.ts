import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  authorizationServerMetadata,
  isSecureOrigin,
  parseResource,
  parseScopes,
  projectOfMcpPath,
  protectedResourceMetadata,
  publicOrigin,
} from './urls'

afterEach(() => vi.unstubAllEnvs())

describe('the address this server is reached at', () => {
  it('is the configured one when the request came in under its name', () => {
    vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://socket.example.com/')
    // A gateway in between reports plain http and drops the port
    expect(
      publicOrigin({ 'x-forwarded-host': 'socket.example.com', 'x-forwarded-proto': 'http' })
    ).toBe('https://socket.example.com')
    expect(publicOrigin({})).toBe('https://socket.example.com')
  })

  it('uses the fixed address, whatever the request says, when one is set', () => {
    vi.stubEnv('SOCKET_SIGN_IN_URL', 'https://socket.example.com/')
    expect(publicOrigin({ 'x-forwarded-host': 'evil.example', 'x-forwarded-proto': 'https' })).toBe(
      'https://socket.example.com'
    )
    expect(publicOrigin({ host: 'evil.example' })).toBe('https://socket.example.com')
    vi.unstubAllEnvs()
  })

  it('follows the request for another domain pointed at the dashboard', () => {
    vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://api.example.com')
    expect(
      publicOrigin({ 'x-forwarded-host': 'dash.example.com', 'x-forwarded-proto': 'https' })
    ).toBe('https://dash.example.com')
    expect(publicOrigin({ host: 'dash.example.com' })).toBe('http://dash.example.com')
  })

  it('does not build an address from a host that is not one', () => {
    vi.stubEnv('SUPABASE_PUBLIC_URL', '')
    expect(publicOrigin({ host: 'evil.example/path?x="' })).toBeNull()
    expect(publicOrigin({ host: 'a b' })).toBeNull()
  })

  it('offers sign-in over https, and over http on this computer only', () => {
    expect(isSecureOrigin('https://socket.example.com')).toBe(true)
    expect(isSecureOrigin('http://localhost:8000')).toBe(true)
    expect(isSecureOrigin('http://127.0.0.1:8000')).toBe(true)
    expect(isSecureOrigin('http://socket.example.com')).toBe(false)
    expect(isSecureOrigin('http://192.168.1.10:8000')).toBe(false)
    expect(isSecureOrigin(null)).toBe(false)
  })
})

describe('which project a sign-in is for', () => {
  const origin = 'https://socket.example.com'

  it('reads the project from the MCP address', () => {
    expect(parseResource(`${origin}/mcp`, origin)).toEqual({
      ref: 'default',
      resource: `${origin}/mcp`,
    })
    expect(parseResource(`${origin}/projects/shop/mcp`, origin)).toEqual({
      ref: 'shop',
      resource: `${origin}/projects/shop/mcp`,
    })
    // What follows the ? is how the app wants to use the address, not which address it is
    expect(parseResource(`${origin}/mcp?read_only=false`, origin)?.ref).toBe('default')
    expect(parseResource(undefined, origin)?.ref).toBe('default')
  })

  it('refuses an address of another server or one that is not an MCP address', () => {
    for (const resource of [
      'https://other.example.com/mcp',
      'http://socket.example.com/mcp',
      `${origin}:8443/mcp`,
      `${origin}/`,
      `${origin}/projects/shop`,
      `${origin}/projects/Shop!/mcp`,
      `${origin}/mcp/extra`,
      'https://user@socket.example.com/mcp',
      'not an address',
    ]) {
      expect(parseResource(resource, origin), resource).toBeNull()
    }
    expect(projectOfMcpPath('/projects/default/mcp')).toBeNull()
  })

  it('never gives more than was asked, and reading is the least', () => {
    expect(parseScopes(undefined)).toEqual(['database:read'])
    expect(parseScopes('offline_access')).toEqual(['database:read'])
    expect(parseScopes('admin everything')).toEqual(['database:read'])
    expect(parseScopes('database:write')).toEqual(['database:read', 'database:write'])
  })
})

describe('what apps are told', () => {
  it('names the exact MCP address and this server as where to sign in', () => {
    expect(protectedResourceMetadata('https://s.example', 'shop')).toMatchObject({
      resource: 'https://s.example/projects/shop/mcp',
      authorization_servers: ['https://s.example'],
    })
  })

  it('advertises what Claude needs to sign in without registering', () => {
    const metadata = authorizationServerMetadata('https://s.example')
    expect(metadata.issuer).toBe('https://s.example')
    expect(metadata.client_id_metadata_document_supported).toBe(true)
    expect(metadata.token_endpoint_auth_methods_supported).toContain('none')
    expect(metadata.code_challenge_methods_supported).toEqual(['S256'])
    expect(metadata.registration_endpoint).toBe('https://s.example/api/mcp/oauth/register')
  })
})
