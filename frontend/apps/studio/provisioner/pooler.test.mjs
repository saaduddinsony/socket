import { describe, expect, it } from 'vitest'

import {
  assertPoolerRef,
  buildPoolerContainer,
  networkRanges,
  normalizePoolerSettings,
  normalizeRange,
  POOLER_DEFAULTS,
  POOLER_LABEL,
  poolerNames,
  poolerSettingsOf,
  publishedPorts,
} from './pooler.mjs'

const db = { Config: { Env: ['POSTGRES_DB=postgres', 'POSTGRES_PASSWORD=database-password-1'] } }
const network = {
  IPAM: {
    Config: [
      { Subnet: '172.20.0.0/16', Gateway: '172.20.0.1' },
      { Subnet: 'fd00::/64', Gateway: 'fd00::1' },
    ],
  },
}

const build = (settings = {}, ref = 'default') =>
  buildPoolerContainer({
    ref,
    image: 'sha256:studio',
    db,
    networkName: 'default_default',
    network,
    settings,
  })

const env = (item) =>
  Object.fromEntries(
    item.body.Env.map((line) => [
      line.slice(0, line.indexOf('=')),
      line.slice(line.indexOf('=') + 1),
    ])
  )

describe('pooler names', () => {
  it('names the default project and projects with a stack of their own', () => {
    expect(poolerNames('default')).toEqual({
      container: 'socket-default-pooler',
      volume: 'socket-default-pooler-certs',
      db: 'default-db',
    })
    expect(poolerNames('acmeshop').db).toBe('socket-acmeshop-db')
    expect(poolerNames('default', 'prod-').db).toBe('prod-db')
  })

  it('refuses anything that is not a project ref', () => {
    for (const bad of ['', 'abc', 'Acme', '../etc', 'a b c d', 'acme/shop', undefined]) {
      expect(() => assertPoolerRef(bad)).toThrow()
    }
  })
})

describe('allowed addresses', () => {
  it('writes addresses and ranges in their plain form', () => {
    expect(normalizeRange('203.0.113.7')).toBe('203.0.113.7/32')
    expect(normalizeRange(' 198.51.100.77/24 ')).toBe('198.51.100.0/24')
    expect(normalizeRange('0.0.0.0/0')).toBe('0.0.0.0/0')
    expect(normalizeRange('255.255.255.255/32')).toBe('255.255.255.255/32')
  })

  it('refuses what PgBouncer could misread', () => {
    for (const bad of [
      '',
      'all',
      'example.com',
      '300.1.1.1',
      '10.0.0.0/33',
      '10.0.0.1 trust',
      '10.0.0.1/32\nhost all all 0.0.0.0/0 trust',
      '::/0',
      '2001:db8::1',
      'samehost',
      '10.0.0.1/',
    ]) {
      expect(() => normalizeRange(bad), bad).toThrow()
    }
  })
})

describe('pooler settings', () => {
  it('keeps outside access off unless it is asked for', () => {
    expect(normalizePoolerSettings()).toEqual(POOLER_DEFAULTS)
    expect(normalizePoolerSettings({ outside: 'true', allowed: ['1.2.3.4'] }).outside).toBe(false)
    expect(normalizePoolerSettings({ outside: 1, allowed: ['1.2.3.4'] }).outside).toBe(false)
  })

  it('does not open to the outside with an empty list', () => {
    expect(() => normalizePoolerSettings({ outside: true })).toThrow(/at least one allowed address/)
    expect(normalizePoolerSettings({ outside: true, allowed: ['0.0.0.0/0'] }).allowed).toEqual([
      '0.0.0.0/0',
    ])
  })

  it('checks numbers, ports and host names', () => {
    expect(() => normalizePoolerSettings({ poolSize: 0 })).toThrow()
    expect(() => normalizePoolerSettings({ maxClients: 1e6 })).toThrow()
    expect(() => normalizePoolerSettings({ transactionPort: 80 })).toThrow()
    expect(() => normalizePoolerSettings({ transactionPort: 7000, sessionPort: 7000 })).toThrow()
    expect(() => normalizePoolerSettings({ poolSize: '15; drop' })).toThrow()
    expect(() => normalizePoolerSettings({ hosts: ['db.example.com,IP:1.2.3.4'] })).toThrow()
    expect(() => normalizePoolerSettings({ hosts: ['bad host'] })).toThrow()
    expect(() => normalizePoolerSettings({ allowed: '1.2.3.4' })).toThrow()
    expect(normalizePoolerSettings({ poolSize: '20', hosts: ['DB.Example.com'] })).toMatchObject({
      poolSize: 20,
      hosts: ['db.example.com'],
    })
  })
})

describe('the pooler container', () => {
  it('publishes no port while outside access is off', () => {
    const item = build({ allowed: ['203.0.113.7'] })
    expect(item.name).toBe('socket-default-pooler')
    expect(item.body.HostConfig.PortBindings).toBeUndefined()
    expect(item.body.ExposedPorts).toBeUndefined()
    expect(env(item).POOLER_PUBLIC).toBe('off')
    // A list that is kept for later is not handed to PgBouncer while the ports are closed
    expect(env(item).POOLER_ALLOWED).toBe('')
  })

  it('publishes the two ports for IPv4 only when outside access is on', () => {
    const item = build({ outside: true, allowed: ['203.0.113.7', '198.51.100.9/24'] })
    expect(item.body.HostConfig.PortBindings).toEqual({
      '6543/tcp': [{ HostIp: '0.0.0.0', HostPort: '6543' }],
      '5432/tcp': [{ HostIp: '0.0.0.0', HostPort: '6432' }],
    })
    expect(env(item).POOLER_PUBLIC).toBe('on')
    expect(env(item).POOLER_ALLOWED).toBe('203.0.113.7/32 198.51.100.0/24')
  })

  it('tells PgBouncer which addresses are the stack itself and which is Docker', () => {
    const values = env(build())
    expect(values.POOLER_INTERNAL_SUBNETS).toBe('172.20.0.0/16')
    expect(values.POOLER_GATEWAYS).toBe('172.20.0.1')
    expect(values.POOLER_DB_HOST).toBe('default-db')
    expect(values.POOLER_AUTH_PASSWORD).toBe('database-password-1')
  })

  it('will not start without knowing the network addresses', () => {
    expect(() =>
      buildPoolerContainer({
        ref: 'default',
        image: 'x',
        db,
        networkName: 'n',
        network: { IPAM: { Config: [] } },
        settings: {},
      })
    ).toThrow(/could not be read/)
    expect(
      networkRanges({ IPAM: { Config: [{ Subnet: 'fd00::/64', Gateway: 'fd00::1' }] } })
    ).toEqual({ subnets: [], gateways: [] })
  })

  it('runs from the helper image with nothing it does not need', () => {
    const { body } = build({}, 'acmeshop')
    expect(body.Image).toBe('sha256:studio')
    expect(body.HostConfig.CapDrop).toEqual(['ALL'])
    expect(body.HostConfig.ReadonlyRootfs).toBe(true)
    expect(body.HostConfig.SecurityOpt).toEqual(['no-new-privileges:true'])
    expect(body.HostConfig.Binds).toEqual(['socket-acmeshop-pooler-certs:/var/lib/socket-pooler'])
    expect(body.HostConfig.Memory).toBeGreaterThan(0)
    expect(body.Labels['socket.role']).toBe('pooler')
    expect(body.Labels['socket.project']).toBe('acmeshop')
    expect(env({ body }).POOLER_DB_HOST).toBe('socket-acmeshop-db')
  })

  it('carries its settings on itself and reports the ports Docker really publishes', () => {
    const settings = {
      outside: true,
      allowed: ['203.0.113.7'],
      transactionPort: 7001,
      sessionPort: 7002,
    }
    const { body } = build(settings)
    const info = { Config: { Labels: body.Labels }, HostConfig: body.HostConfig }
    expect(poolerSettingsOf(info)).toMatchObject({ outside: true, transactionPort: 7001 })
    expect(publishedPorts(info)).toEqual({ transaction: 7001, session: 7002 })

    const closed = build({ allowed: ['203.0.113.7'] }).body
    expect(publishedPorts({ HostConfig: closed.HostConfig })).toEqual({
      transaction: null,
      session: null,
    })
    expect(poolerSettingsOf({ Config: { Labels: {} } })).toBeNull()
    expect(poolerSettingsOf({ Config: { Labels: { [POOLER_LABEL]: '{broken' } } })).toBeNull()
  })
})
