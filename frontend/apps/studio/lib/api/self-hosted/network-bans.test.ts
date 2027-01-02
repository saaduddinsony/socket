import { describe, expect, it } from 'vitest'

import { canonicalCidr, classifyBan, NetworkBanError, parseCidr } from './network-bans'

describe('parseCidr / canonicalCidr', () => {
  it('reads a bare IPv4 address as a single host', () => {
    expect(canonicalCidr(parseCidr('203.0.113.5')!)).toBe('203.0.113.5')
  })

  it('normalises an IPv4 range to its network address', () => {
    expect(canonicalCidr(parseCidr('203.0.113.37/24')!)).toBe('203.0.113.0/24')
  })

  it('reads and shortens an IPv6 address', () => {
    expect(parseCidr('2001:db8:0:0:0:0:0:1')?.version).toBe(6)
    expect(canonicalCidr(parseCidr('2001:db8::/48')!)).toBe('2001:db8::/48')
  })

  it('rejects nonsense and bad prefixes', () => {
    expect(parseCidr('not-an-ip')).toBeNull()
    expect(parseCidr('203.0.113.5/33')).toBeNull()
    expect(parseCidr('2001:db8::/129')).toBeNull()
    expect(parseCidr('999.1.1.1')).toBeNull()
  })
})

describe('classifyBan', () => {
  it('accepts a public IPv4 address', () => {
    expect(classifyBan('203.0.113.9')).toEqual({ cidr: '203.0.113.9', version: 4, hitsRequester: false })
  })

  it('accepts a public IPv6 range', () => {
    expect(classifyBan('2001:db8::/48')).toMatchObject({ cidr: '2001:db8::/48', version: 6 })
  })

  it.each([
    ['loopback', '127.0.0.1'],
    ['private 10/8', '10.2.3.4'],
    ['private 192.168', '192.168.1.1'],
    ['private 172.16/12', '172.16.5.5'],
    ['link-local / metadata', '169.254.169.254'],
    ['IPv6 loopback', '::1'],
    ['IPv6 unique-local', 'fc00::1234'],
    ['IPv6 link-local', 'fe80::1'],
  ])('refuses a protected address (%s)', (_label, address) => {
    expect(() => classifyBan(address)).toThrow(NetworkBanError)
  })

  it('refuses a range that merely overlaps a protected range', () => {
    expect(() => classifyBan('10.0.0.0/7')).toThrow(NetworkBanError) // covers 10.0.0.0/8
  })

  it('refuses banning every address', () => {
    expect(() => classifyBan('0.0.0.0/0')).toThrow(/lock everyone out/)
    expect(() => classifyBan('::/0')).toThrow(/lock everyone out/)
  })

  it("refuses the server's own proxy address", () => {
    expect(() => classifyBan('198.51.100.7', { proxies: ['198.51.100.7'] })).toThrow(NetworkBanError)
  })

  it('refuses malformed and non-string input', () => {
    expect(() => classifyBan('garbage')).toThrow(NetworkBanError)
    expect(() => classifyBan('')).toThrow(NetworkBanError)
    expect(() => classifyBan(undefined)).toThrow(NetworkBanError)
    expect(() => classifyBan(42)).toThrow(NetworkBanError)
  })

  it('allows a range that covers the requester but flags it', () => {
    const result = classifyBan('203.0.113.0/24', { requesterIp: '203.0.113.9' })
    expect(result).toMatchObject({ cidr: '203.0.113.0/24', hitsRequester: true })
  })

  it('does not flag the requester when they are outside the range', () => {
    expect(classifyBan('203.0.113.0/24', { requesterIp: '198.51.100.1' }).hitsRequester).toBe(false)
  })
})
