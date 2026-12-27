import { readFileSync } from 'node:fs'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { normalizeHostname, type CustomDomainInfo } from '.'
import { authAddressFile, SIGN_IN_SERVICES } from './auth-address'
import { checkDns } from './check'
import { toSupabaseHostname } from './supabase-shape'
import { forwardingExample } from '@/components/interfaces/Settings/General/CustomDomainConfig/CustomDomainPanel.utils'

const names = vi.hoisted(() => ({ current: {} as Record<string, string[]> }))
vi.mock('node:dns/promises', () => {
  const resolve4 = async (host: string) => {
    if (!names.current[host]) throw new Error('ENOTFOUND')
    return names.current[host]
  }
  const resolve6 = async () => {
    throw new Error('ENODATA')
  }
  return { default: { resolve4, resolve6 }, resolve4, resolve6 }
})
vi.mock('../query', () => ({ executeQuery: vi.fn(async () => ({ data: [], error: undefined })) }))

describe('custom domains', () => {
  beforeEach(() => {
    vi.stubEnv('SUPABASE_PUBLIC_URL', 'https://socket.example.org')
    names.current = { 'socket.example.org': ['8.8.8.8'] }
  })
  afterEach(() => vi.unstubAllEnvs())

  it('understands what people type', () => {
    expect(normalizeHostname(' HTTPS://Api.Shop.com/ ')).toBe('api.shop.com')
    expect(normalizeHostname('api.shöp.com')).toBe('api.xn--shp-tna.com')
    for (const value of [
      '',
      'shop',
      'a.com/x',
      'a.com:81',
      '1.2.3.4',
      'a_b.com',
      '*.a.com',
      null,
    ]) {
      expect(() => normalizeHostname(value)).toThrow()
    }
    expect(() => normalizeHostname('socket.example.org')).toThrow('address of the dashboard')
  })

  it('compares where a name leads with where this server is', async () => {
    expect((await checkDns('api.shop.com')).problem).toContain('no DNS record')
    names.current['api.shop.com'] = ['1.1.1.1']
    expect((await checkDns('api.shop.com')).problem).toContain('1.1.1.1, which is not this server')
    names.current['api.shop.com'] = ['8.8.8.8', '1.1.1.1']
    expect((await checkDns('api.shop.com')).problem).toContain('also points to 1.1.1.1')
    names.current['api.shop.com'] = ['8.8.8.8']
    expect((await checkDns('api.shop.com')).ok).toBe(true)
  })

  it('puts the address of a project into its emails and sign-ins', () => {
    const own = authAddressFile('abcdefghij', 'https://socket.example.org', 'api.shop.com')
    expect(own).toContain('API_EXTERNAL_URL="https://api.shop.com"')
    expect(own).toContain('GOTRUE_MAILER_URLPATHS_RECOVERY="/auth/v1/verify"')
    expect(own).toContain(
      'GOTRUE_EXTERNAL_GOOGLE_REDIRECT_URI="https://api.shop.com/auth/v1/callback"'
    )
    // Without a domain the path of the project has to be in the links
    const normal = authAddressFile('abcdefghij', 'https://socket.example.org', null)
    expect(normal).toContain('API_EXTERNAL_URL="https://socket.example.org/projects/abcdefghij"')
    expect(normal).toContain(
      'GOTRUE_MAILER_URLPATHS_RECOVERY="/projects/abcdefghij/auth/v1/verify"'
    )
  })

  it('knows every sign-in service of docker-compose.yml', () => {
    const compose = readFileSync(path.resolve(process.cwd(), '../../../docker-compose.yml'), 'utf8')
    const listed = [...compose.matchAll(/GOTRUE_EXTERNAL_([A-Z_]+)_REDIRECT_URI:/g)].map(
      (m) => m[1]
    )
    expect([...SIGN_IN_SERVICES].sort()).toEqual([...new Set(listed)].sort())
  })

  it('describes a domain the way the Supabase CLI reads it', () => {
    const info: CustomDomainInfo = {
      domain: {
        hostname: 'api.shop.com',
        state: 'dns',
        detail: 'No record',
        proxied: false,
        created_at: '2026-01-01T00:00:00.000Z',
        checked_at: null,
      },
      record: { type: 'CNAME', value: 'socket.example.org' },
      mode: 'caddy',
      reason: null,
      forward: { path: '' },
    }
    expect(toSupabaseHostname({ ...info, domain: null })).toBeNull()
    expect(toSupabaseHostname(info)).toMatchObject({
      status: '2_initiated',
      custom_hostname: 'api.shop.com',
      data: {
        result: {
          custom_origin_server: 'socket.example.org',
          status: 'pending',
          verification_errors: ['No record'],
        },
      },
    })
    const active = { ...info, domain: { ...info.domain!, state: 'active' as const, detail: null } }
    expect(toSupabaseHostname(active)).toMatchObject({
      status: '5_services_reconfigured',
      data: { result: { status: 'active', ssl: { status: 'active' } } },
    })
  })

  it('shows how to send a domain here with nginx, for the API of one project only', () => {
    const stack = forwardingExample('api.shop.com', '/projects/abcdefghij')
    expect(stack).toContain('proxy_pass http://127.0.0.1:8000/projects/abcdefghij$request_uri;')
    expect(stack).not.toContain('location / ')
    expect(forwardingExample('api.shop.com', '')).toContain('realtime')
  })
})
