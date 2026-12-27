import { describe, expect, it } from 'vitest'

import {
  caddyConfig,
  checkDomains,
  domainsContainer,
  flattenArguments,
  flattenYaml,
  hostsInRules,
  readTar,
  readTraefik,
  traefikLabels,
  writeTar,
} from './domains-lib.mjs'

const token = 'a'.repeat(32)
const shop = { host: 'api.shop.com', ref: 'abcdefghij', aliases: ['shop'], token }
const main = { host: 'api.example.com', ref: 'default', token }

const DOKPLOY = `
providers:
  swarm:
    exposedByDefault: false
  docker:
    exposedByDefault: false
    network: dokploy-network
  file:
    directory: /etc/dokploy/traefik/dynamic # apps
entryPoints:
  web:
    address: ':80'
  websecure:
    address: ":443"
    http:
      tls:
        certResolver: letsencrypt
certificatesResolvers:
  other:
    acme: {}
  letsencrypt:
    acme:
      httpChallenge:
        entryPoint: web
`

/** The routes of one domain, by what they do */
function routesOf(config, host) {
  const { routes } = config.apps.http.servers.domains
  return routes.find((route) => route.match?.[0].host[0] === host).handle[0].routes
}

describe('custom domains', () => {
  it('takes only names, refs and tokens it knows the shape of', () => {
    expect(checkDomains([shop, main]).map((domain) => domain.host)).toEqual([
      'api.example.com',
      'api.shop.com',
    ])
    for (const host of ['a`) || Host(`b.com', '*.shop.com', 'shop', '1.2.3.4', 'A.shop.com', '']) {
      expect(() => checkDomains([{ ...shop, host }])).toThrow('domain name')
    }
    expect(() => checkDomains([shop, shop])).toThrow('listed twice')
    expect(() => checkDomains([{ ...shop, ref: '../x' }])).toThrow()
    expect(() => checkDomains([{ ...shop, aliases: ['a b'] }])).toThrow()
    expect(() => checkDomains([{ ...shop, token: 'short' }])).toThrow('token')
  })

  it('leads a domain to the API of its own project and nowhere else', () => {
    const config = caddyConfig(checkDomains([shop, main]), { mode: 'caddy' })
    const [proof, api, full, rest] = routesOf(config, 'api.shop.com')
    expect(proof.handle[0].body).toBe(token)
    expect(api.match[0].path).toContain('/auth/v1/*')
    expect(api.match[0].path).toContain('/realtime/v1/*')
    expect(api.match[0].path).not.toContain('/functions/v1/*')
    expect(api.handle[0]).toEqual({
      handler: 'rewrite',
      uri: '/projects/abcdefghij{http.request.uri}',
    })
    expect(full.match[0].path).toContain('/projects/shop/storage/v1/*')
    expect(full.match[0].path.every((path) => /^\/projects\/(abcdefghij|shop)\//.test(path))).toBe(
      true
    )
    expect(rest.match).toBeUndefined()
    expect(rest.handle[0].status_code).toBe(404)

    const own = routesOf(config, 'api.example.com')
    expect(own).toHaveLength(3)
    expect(own[1].match[0].path).toContain('/functions/v1/*')
    expect(own[1].handle).toHaveLength(1)
    // Where to continue an upload: the gateway says its own port and http
    const [{ search_regexp: own_address, replace }] = own[1].handle[0].headers.response.replace.Location
    const fix = (address) => address.replace(new RegExp(own_address), replace)
    expect(fix('http://api.example.com:8000/storage/v1/upload/resumable/x')).toBe(
      'https://api.example.com/storage/v1/upload/resumable/x'
    )
    expect(fix('https://accounts.example.org/o/oauth2')).toBe('https://accounts.example.org/o/oauth2')
    expect(fix('https://apixexample.com/')).toBe('https://apixexample.com/')
    // Names nobody set up get nothing
    expect(config.apps.http.servers.domains.routes.at(-1).handle[0].status_code).toBe(404)
  })

  it('gets certificates itself, or leaves them to the Traefik in front of it', () => {
    const domains = checkDomains([shop])
    const alone = caddyConfig(domains, { mode: 'caddy', acmeCa: 'https://ca.example/dir' })
    expect(alone.apps.http.servers.domains.listen).toEqual([':443'])
    expect(alone.apps.tls.automation.policies[0].issuers[0].ca).toBe('https://ca.example/dir')

    const behind = caddyConfig(domains, { mode: 'traefik' })
    expect(behind.apps.http.servers.domains).toMatchObject({
      listen: [':80'],
      automatic_https: { disable: true },
    })
    expect(behind.apps.tls).toBeUndefined()
    // The address of the visitor, not the one of Traefik, reaches the sign-in guard
    const proxy = routesOf(behind, 'api.shop.com')[1].handle[1]
    expect(proxy.headers.request.set['X-Forwarded-For']).toBeDefined()
  })

  it('only opens ports of the server when nothing else answers there', () => {
    const spec = { network: 'default-network', volume: 'default_domains-data' }
    expect(domainsContainer({ ...spec, mode: 'traefik' }).HostConfig.PortBindings).toBeUndefined()
    const alone = domainsContainer({ ...spec, mode: 'caddy' }).HostConfig
    expect(Object.keys(alone.PortBindings)).toEqual(['80/tcp', '443/tcp', '443/udp'])
    expect(alone.CapDrop).toEqual(['ALL'])
    expect(alone.Binds).toEqual(['default_domains-data:/data'])
  })

  it('reads how Dokploy and Coolify start their Traefik', () => {
    expect(readTraefik(flattenYaml(DOKPLOY), ['bridge', 'dokploy-network'])).toEqual({
      https: 'websecure',
      http: 'web',
      resolver: 'letsencrypt',
      network: 'dokploy-network',
    })
    const coolify = flattenArguments([
      '--ping=true',
      '--entrypoints.http.address=:80',
      '--entrypoints.https.address=:443',
      '--providers.docker=true',
      '--providers.docker.exposedbydefault=false',
      '--certificatesresolvers.letsencrypt.acme.httpchallenge=true',
    ])
    expect(readTraefik(coolify, ['coolify'])).toEqual({
      https: 'https',
      http: 'http',
      resolver: 'letsencrypt',
      network: 'coolify',
    })
  })

  it('says why labels would not work', () => {
    const problem = (settings, networks = ['web']) => readTraefik(settings, networks).problem
    const settings = flattenYaml(DOKPLOY)
    expect(problem({})).toContain('Docker labels')
    expect(problem({ ...settings, 'providers.docker.swarmmode': 'true' })).toContain('Swarm')
    expect(problem({ ...settings, 'providers.docker.constraints': 'x' })).toContain('own choice')
    expect(problem({ ...settings, 'entrypoints.websecure.address': ':8443' })).toContain('443')
    expect(problem(settings, ['bridge'])).toContain('no network')
  })

  it('asks for one certificate per domain, under names that change with the domains', () => {
    const traefik = { https: 'websecure', http: 'web', resolver: 'letsencrypt', network: 'web' }
    const one = traefikLabels(['a.com'], traefik)
    const two = traefikLabels(['a.com', 'b.com'], traefik)
    const rules = Object.values(two).filter((value) => value.startsWith('Host('))
    expect(rules.sort()).toEqual(['Host(`a.com`)', 'Host(`a.com`)', 'Host(`b.com`)', 'Host(`b.com`)'])
    const routers = (labels) => Object.keys(labels).filter((key) => key.endsWith('.rule'))
    expect(routers(one).some((name) => routers(two).includes(name))).toBe(false)
  })

  it('finds the names other programs answer for', () => {
    expect([...hostsInRules('(Host(`A.com`, `b.com`) && PathPrefix(`/x`)) || HostSNI(`c.com`)')]).toEqual(
      ['a.com', 'b.com', 'c.com']
    )
  })

  it('writes archives it can read', () => {
    const files = { 'socket.json': '{}', 'roots.pem': 'x'.repeat(700) }
    const read = [...readTar(writeTar(files))].map(({ name, body }) => [name, body.toString()])
    expect(Object.fromEntries(read)).toEqual(files)
  })
})
