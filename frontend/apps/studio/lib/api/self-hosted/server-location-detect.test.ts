import { describe, expect, it, vi } from 'vitest'

import {
  countryOfAddress,
  detectFromHostingCompany,
  detectFromOwnAddress,
  ipv4ToNumber,
  isBehindCloudflare,
  isPublicAddress,
  PROBES,
  type Fetcher,
} from './server-location-detect'

/** A pretend metadata address that answers the given paths and nothing else. */
function metadata(answers: Record<string, string | ((init: RequestInit) => string | null)>) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetcher: Fetcher = async (url, init) => {
    calls.push({ url, init })
    const path = url.replace('http://169.254.169.254', '')
    const answer = answers[path]
    const body = typeof answer === 'function' ? answer(init) : answer
    return body == null ? new Response('not found', { status: 404 }) : new Response(body, { status: 200 })
  }
  return { fetcher, calls }
}

const header = (init: RequestInit, name: string) => (init.headers as Record<string, string>)?.[name]

describe('detectFromHostingCompany', () => {
  it('reads the region on Oracle Cloud, in the format its documentation gives', async () => {
    const { fetcher, calls } = metadata({
      '/opc/v2/instance/canonicalRegionName': (init) =>
        header(init, 'Authorization') === 'Bearer Oracle' ? 'ap-singapore-1\n' : null,
    })
    expect(await detectFromHostingCompany(fetcher)).toEqual({
      name: 'Singapore',
      latitude: 1.35,
      longitude: 103.82,
      accuracy: 'region',
      via: 'Oracle Cloud ap-singapore-1',
    })
    // Every question goes to the one fixed address, and never follows a redirect
    calls.forEach(({ url, init }) => {
      expect(url.startsWith('http://169.254.169.254/')).toBe(true)
      expect(init.redirect).toBe('error')
    })
  })

  it.each([
    ['us-ashburn-1', 'Ashburn, United States'],
    ['eu-frankfurt-1', 'Frankfurt, Germany'],
    ['ap-mumbai-1', 'Mumbai, India'],
    ['me-jeddah-1', 'Jeddah, Saudi Arabia'],
  ])('knows the Oracle region %s', async (region, name) => {
    const { fetcher } = metadata({ '/opc/v2/instance/canonicalRegionName': region })
    expect((await detectFromHostingCompany(fetcher))?.name).toBe(name)
  })

  it('keeps an Oracle region it has no city for, by its code and without a pin', async () => {
    const { fetcher } = metadata({ '/opc/v2/instance/canonicalRegionName': 'xx-newplace-1' })
    expect(await detectFromHostingCompany(fetcher)).toMatchObject({ name: 'xx-newplace-1', latitude: null })
  })

  it('reads AWS with its token step, and without it where the token is refused', async () => {
    const withToken = metadata({
      '/latest/api/token': 'AQAEAFakeTokenFakeTokenFakeToken==',
      '/latest/meta-data/placement/region': (init) =>
        header(init, 'X-aws-ec2-metadata-token') ? 'eu-central-1' : null,
    })
    expect(await detectFromHostingCompany(withToken.fetcher)).toMatchObject({
      name: 'Frankfurt, Germany',
      via: 'AWS eu-central-1',
    })
    const older = metadata({ '/latest/meta-data/placement/region': 'ap-south-1' })
    expect((await detectFromHostingCompany(older.fetcher))?.name).toBe('Mumbai, India')
  })

  it('reads Google Cloud, Azure, Hetzner and DigitalOcean', async () => {
    const google = metadata({ '/computeMetadata/v1/instance/zone': 'projects/123456/zones/asia-southeast1-b' })
    expect(await detectFromHostingCompany(google.fetcher)).toMatchObject({
      name: 'Singapore',
      via: 'Google Cloud asia-southeast1',
    })
    const azure = metadata({
      '/metadata/instance/compute/location?api-version=2021-02-01&format=text': 'centralindia',
    })
    expect((await detectFromHostingCompany(azure.fetcher))?.name).toBe('Pune, India')
    const hetzner = metadata({ '/hetzner/v1/metadata/availability-zone': 'fsn1-dc14' })
    expect((await detectFromHostingCompany(hetzner.fetcher))?.name).toBe('Falkenstein, Germany')
    const ocean = metadata({ '/metadata/v1/region': 'blr1' })
    expect((await detectFromHostingCompany(ocean.fetcher))?.name).toBe('Bengaluru, India')
  })

  it('ignores answers that are not a region: pages, long text, odd characters', async () => {
    for (const answer of ['<html>login</html>', 'x'.repeat(500), 'ap-singapore-1; rm -rf', '']) {
      const everything = Object.fromEntries(PROBES.map((item) => [item.path, answer]))
      expect(await detectFromHostingCompany(metadata(everything).fetcher)).toBeNull()
    }
  })

  it('gives nothing when no company answers, or the network fails', async () => {
    expect(await detectFromHostingCompany(metadata({}).fetcher)).toBeNull()
    const failing: Fetcher = async () => {
      throw new Error('unreachable')
    }
    expect(await detectFromHostingCompany(failing)).toBeNull()
  })

  it('asks only for the paths in its fixed list', async () => {
    const { fetcher, calls } = metadata({})
    await detectFromHostingCompany(fetcher)
    const allowed = new Set([...PROBES.map((item) => item.path), '/latest/api/token'])
    calls.forEach(({ url }) => expect(allowed.has(url.replace('http://169.254.169.254', ''))).toBe(true))
  })
})

/** A tiny list in the shipped layout: 0.0.0.0 unassigned, 8.0.0.0 US, 103.0.0.0 BD, 200.0.0.0 unassigned. */
function list(): Buffer {
  const ranges: [string, string][] = [
    ['0.0.0.0', 'ZZ'],
    ['8.0.0.0', 'US'],
    ['103.0.0.0', 'BD'],
    ['200.0.0.0', 'ZZ'],
  ]
  const codes = ['BD', 'US', 'ZZ']
  const buffer = Buffer.alloc(16 + ranges.length * 5 + codes.length * 2)
  buffer.write('SKIP4C01', 0, 'ascii')
  buffer.writeUInt32LE(ranges.length, 8)
  buffer.writeUInt32LE(codes.length, 12)
  ranges.forEach(([start, code], i) => {
    buffer.writeUInt32LE(ipv4ToNumber(start) ?? 0, 16 + i * 4)
    buffer[16 + ranges.length * 4 + i] = codes.indexOf(code)
  })
  buffer.write(codes.join(''), 16 + ranges.length * 5, 'ascii')
  return buffer
}

describe('address lookup', () => {
  it('reads an address as a number, and refuses what is not one', () => {
    expect(ipv4ToNumber('1.2.3.4')).toBe(16909060)
    expect(ipv4ToNumber('255.255.255.255')).toBe(4294967295)
    expect(ipv4ToNumber('1.2.3')).toBeNull()
    expect(ipv4ToNumber('1.2.3.256')).toBeNull()
    expect(ipv4ToNumber('example.org')).toBeNull()
  })

  it('finds the country of an address, at the edges of a range too', () => {
    const data = list()
    expect(countryOfAddress(data, ipv4ToNumber('8.0.0.0')!)).toBe('US')
    expect(countryOfAddress(data, ipv4ToNumber('102.255.255.255')!)).toBe('US')
    expect(countryOfAddress(data, ipv4ToNumber('103.0.0.0')!)).toBe('BD')
    expect(countryOfAddress(data, ipv4ToNumber('1.1.1.1')!)).toBeNull()
    expect(countryOfAddress(data, ipv4ToNumber('250.0.0.1')!)).toBeNull()
    expect(countryOfAddress(Buffer.from('not the list'), 1)).toBeNull()
  })

  it('tells private and proxy addresses from a server address', () => {
    expect(isPublicAddress(ipv4ToNumber('10.1.2.3')!)).toBe(false)
    expect(isPublicAddress(ipv4ToNumber('172.20.0.5')!)).toBe(false)
    expect(isPublicAddress(ipv4ToNumber('169.254.169.254')!)).toBe(false)
    expect(isPublicAddress(ipv4ToNumber('103.5.6.7')!)).toBe(true)
    expect(isBehindCloudflare(ipv4ToNumber('104.21.5.9')!)).toBe(true)
    expect(isBehindCloudflare(ipv4ToNumber('103.5.6.7')!)).toBe(false)
  })
})

describe('detectFromOwnAddress', () => {
  const lookup = (address: string | null) => ({
    resolve: vi.fn(async () => address),
    list: async () => list(),
  })

  it('gives the country of the address the domain points at, marked as rough', async () => {
    expect(await detectFromOwnAddress('backend.example.org', lookup('103.5.6.7'))).toMatchObject({
      name: 'Bangladesh',
      accuracy: 'country',
    })
  })

  it('takes an address used directly, with a port, without asking DNS', async () => {
    const dns = lookup(null)
    expect((await detectFromOwnAddress('8.8.4.4:8000', dns))?.name).toBe('United States')
    expect(dns.resolve).not.toHaveBeenCalled()
  })

  it('gives nothing behind Cloudflare, on a private address, for localhost or an unknown name', async () => {
    expect(await detectFromOwnAddress('example.org', lookup('104.21.5.9'))).toBeNull()
    expect(await detectFromOwnAddress('example.org', lookup('192.168.1.10'))).toBeNull()
    expect(await detectFromOwnAddress('localhost:8000', lookup('103.5.6.7'))).toBeNull()
    expect(await detectFromOwnAddress('example.org', lookup(null))).toBeNull()
    expect(await detectFromOwnAddress('example.org', lookup('1.1.1.1'))).toBeNull()
  })
})

describe('the list that ships with Studio', () => {
  it('is readable and knows a few well-known addresses', async () => {
    const { promises: fs } = await import('fs')
    const path = await import('path')
    const data = await fs.readFile(path.join(process.cwd(), 'public', 'geo', 'ipv4-country.bin'))
    expect(countryOfAddress(data, ipv4ToNumber('8.8.8.8')!)).toBe('US')
    expect(countryOfAddress(data, ipv4ToNumber('10.0.0.1')!)).toBeNull()
  })
})
