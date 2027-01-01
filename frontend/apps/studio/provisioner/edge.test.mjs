import { describe, expect, it } from 'vitest'

import {
  assertDomain,
  detectEdge,
  DOMAIN_CHECK_PATH,
  EDGE_IMAGE,
  edgeContainer,
  ownEdgeCaddyfile,
  sameEdge,
  traefikLabels,
  traefikNames,
} from './edge.mjs'
import { DOMAIN_CHECK_SERVICE, mergeKongConfig } from './kong.mjs'

const container = (name, image, extra = {}) => ({
  name,
  image,
  labels: {},
  networks: ['default-network'],
  ports: [],
  ...extra,
})
const gateway = { networks: ['default-network', 'dokploy-network'], labels: {} }
const kong = container('default-kong', 'kong:2.8.1', { ports: [8000, 8443] })

describe('assertDomain', () => {
  it.each(['api.example.com', 'a-b.example.co.uk', 'xn--bcher-kva.example.org'])(
    'accepts %s',
    (name) => expect(assertDomain(name)).toBe(name)
  )

  it.each([
    'example',
    'API.example.com',
    '*.example.com',
    'a b.example.com',
    'api.example.com`) || Host(`evil.com',
    'api.example.com\n  - evil',
    "api.example.com'",
    '-api.example.com',
    '10.0.0.1',
    '',
    undefined,
  ])('refuses %s', (name) => expect(() => assertDomain(name)).toThrow())
})

describe('detectEdge', () => {
  it("finds a deploy platform's Traefik on a network Socket shares with it", () => {
    const edge = detectEdge(
      [kong, container('dokploy-traefik', 'traefik:v3.6.1', { networks: ['dokploy-network'], ports: [80, 443] })],
      gateway
    )
    expect(edge).toMatchObject({
      kind: 'traefik',
      proxy: 'dokploy-traefik',
      network: 'dokploy-network',
      certResolver: 'letsencrypt',
      entrypoint: 'websecure',
      webEntrypoint: 'web',
    })
  })

  it('uses the names Coolify gives its entry points', () => {
    const edge = detectEdge(
      [container('coolify-proxy', 'traefik:v3.1', { networks: ['dokploy-network'], ports: [80, 443] })],
      gateway
    )
    expect(edge).toMatchObject({ kind: 'traefik', entrypoint: 'https', webEntrypoint: 'http' })
  })

  it('does not take a Traefik it cannot reach for its own', () => {
    const edge = detectEdge(
      [container('other-traefik', 'traefik:v3', { networks: ['elsewhere'], ports: [80, 443] })],
      gateway
    )
    expect(edge).toEqual({ kind: 'platform', proxy: 'other-traefik', platform: 'other' })
  })

  it("knows OpenShip's edge, which takes no orders from containers", () => {
    const edge = detectEdge(
      [kong, container('openship-edge', 'openresty/openresty:alpine', { networks: ['openship'], ports: [80, 443] })],
      gateway
    )
    expect(edge).toEqual({ kind: 'platform', proxy: 'openship-edge', platform: 'openship' })
  })

  it('serves the domains itself when nothing holds ports 80 and 443', () => {
    expect(detectEdge([kong], gateway)).toEqual({ kind: 'own' })
  })

  it('reads the certificate resolver and entry point from the labels of the main domain', () => {
    const names = traefikNames([], {
      labels: {
        'traefik.http.routers.app-1-websecure.tls.certresolver': 'myresolver',
        'traefik.http.routers.app-1-websecure.entrypoints': 'tls',
        'traefik.http.routers.app-1-web.entrypoints': 'web',
      },
    })
    expect(names).toMatchObject({ certResolver: 'myresolver', entrypoint: 'tls' })
  })

  it('ignores label values that could not be written into a label again', () => {
    const names = traefikNames([], {
      labels: { 'traefik.http.routers.x.tls.certresolver': 'bad name`' },
    })
    expect(names.certResolver).toBe('letsencrypt')
  })
})

describe('traefikLabels', () => {
  const names = {
    network: 'dokploy-network',
    certResolver: 'letsencrypt',
    entrypoint: 'websecure',
    webEntrypoint: 'web',
  }

  it('routes every domain to the forwarder, with a certificate, and sends HTTP on to HTTPS', () => {
    const labels = traefikLabels(['api.example.com', 'b.example.org'], names)
    expect(labels['traefik.http.routers.socket-domains.rule']).toBe(
      'Host(`api.example.com`) || Host(`b.example.org`)'
    )
    expect(labels['traefik.http.routers.socket-domains.tls.certresolver']).toBe('letsencrypt')
    expect(labels['traefik.http.services.socket-domains.loadbalancer.server.port']).toBe('8000')
    expect(labels['traefik.docker.network']).toBe('dokploy-network')
    expect(labels['traefik.http.routers.socket-domains-web.middlewares']).toBe(
      'socket-domains-https'
    )
  })

  it('refuses a name that would change the rule', () => {
    expect(() => traefikLabels(['a.example.com`) || PathPrefix(`/'], names)).toThrow()
    expect(() => traefikLabels(['a.example.com'], { ...names, certResolver: 'x y' })).toThrow()
  })
})

describe('edgeContainer', () => {
  const input = { prefix: 'default-', stackNetwork: 'default-network', env: {} }
  const traefik = {
    kind: 'traefik',
    proxy: 'dokploy-traefik',
    network: 'dokploy-network',
    certResolver: 'letsencrypt',
    entrypoint: 'websecure',
    webEntrypoint: 'web',
  }

  it('is not needed without domains', () => {
    expect(edgeContainer({ ...input, edge: { kind: 'own' }, domains: [] })).toBeNull()
    expect(edgeContainer({ ...input, edge: traefik, domains: [], standby: true })).toBeNull()
  })

  it('is never started where another program holds the ports', () => {
    expect(
      edgeContainer({ ...input, edge: { kind: 'platform' }, domains: ['api.example.com'] })
    ).toBeNull()
  })

  it('behind Traefik opens no port and carries the domains in its labels', () => {
    const wanted = edgeContainer({ ...input, edge: traefik, domains: ['b.example.org', 'a.example.com'] })
    expect(wanted.name).toBe('default-edge')
    expect(wanted.networks).toEqual(['dokploy-network', 'default-network'])
    expect(wanted.body.HostConfig.PortBindings).toBeUndefined()
    expect(wanted.body.Labels['traefik.http.routers.socket-domains.rule']).toBe(
      'Host(`a.example.com`) || Host(`b.example.org`)'
    )
    expect(wanted.body.Env[0]).toContain('reverse_proxy default-kong:8000')
    expect(wanted.body.Env[0]).toContain('auto_https off')
  })

  it('on its own opens ports 80 and 443, keeps certificates in a volume and asks Studio per name', () => {
    const wanted = edgeContainer({ ...input, edge: { kind: 'own' }, domains: ['api.example.com'] })
    expect(wanted.body.Image).toBe(EDGE_IMAGE)
    expect(wanted.networks).toEqual(['default-network'])
    expect(wanted.body.HostConfig.PortBindings['443/tcp']).toEqual([{ HostPort: '443' }])
    expect(wanted.body.HostConfig.PortBindings['80/tcp']).toEqual([{ HostPort: '80' }])
    expect(wanted.body.HostConfig.Binds).toEqual(['default_edge-data:/data'])
    expect(wanted.body.HostConfig.CapDrop).toEqual(['ALL'])
    expect(wanted.body.Env[0]).toContain(
      'ask http://default-studio:3001/api/self-hosted/domain-ask'
    )
    // The domains are not in its settings: a new one does not restart it
    expect(wanted.body.Env[0]).not.toContain('api.example.com')
    expect(wanted.body.Labels).toEqual({ 'socket.edge': 'own' })
  })

  it('on its own also runs while domains are waiting for their DNS record', () => {
    const wanted = edgeContainer({ ...input, edge: { kind: 'own' }, domains: [], standby: true })
    expect(wanted).not.toBeNull()
    expect(wanted.body.Env[0]).toContain(`handle ${DOMAIN_CHECK_PATH}`)
  })

  it('is the same container when asked twice, and another one when a domain is added behind Traefik', () => {
    const first = edgeContainer({ ...input, edge: traefik, domains: ['a.example.com'] })
    const running = {
      Config: { Image: first.body.Image, Labels: { ...first.body.Labels }, Env: [...first.body.Env] },
    }
    expect(sameEdge(running, first)).toBe(true)
    const second = edgeContainer({ ...input, edge: traefik, domains: ['a.example.com', 'b.example.org'] })
    expect(sameEdge(running, second)).toBe(false)
    expect(sameEdge(null, first)).toBe(false)
  })

  it('refuses settings that could change the edge configuration', () => {
    expect(() =>
      ownEdgeCaddyfile({ gatewayHost: 'default-kong', askUrl: 'http://x/ask\n}\nevil {' })
    ).toThrow()
    expect(() =>
      ownEdgeCaddyfile({ gatewayHost: 'default-kong', askUrl: 'http://x/ask', email: 'a@b {' })
    ).toThrow()
    expect(() =>
      edgeContainer({
        ...input,
        edge: { kind: 'own' },
        domains: ['a.example.com'],
        env: { SOCKET_EDGE_HTTPS_PORT: '443; rm' },
      })
    ).toThrow()
  })
})

describe('gateway routes for custom domains', () => {
  const KONG = `_format_version: '2.1'
consumers:
  - username: anon
acls:
  - consumer: anon
    group: anon
services:
  - name: rest-v1
    url: http://rest:3000/
    routes:
      - name: rest-v1-all
        paths:
          - /rest/v1
    plugins:
      - name: cors
        config:
          origins:
            - '*'
`
  const project = {
    ref: 'acmeshop',
    anonKey: 'a'.repeat(40),
    serviceKey: 'b'.repeat(40),
  }
  const check = { token: 'c'.repeat(64), domains: ['api.example.com', 'www.default.example.org'] }

  it('serves a project on its domain without an ID in the address', () => {
    const merged = mergeKongConfig(KONG, [{ ...project, domains: ['api.example.com'] }])
    expect(merged).toContain(`      - name: p-acmeshop-rest-domain
        strip_path: true
        hosts:
          - 'api.example.com'
        paths:
          - /rest/v1
`)
    expect(merged).toContain('      - name: p-acmeshop-auth-verify-domain')
    expect(merged).toContain('      - name: p-acmeshop-storage-domain')
    // The address with the ID keeps working
    expect(merged).toContain('          - /projects/acmeshop/rest/v1\n')
  })

  it("answers not found for everything else on a project's domain", () => {
    const merged = mergeKongConfig(KONG, [{ ...project, domains: ['api.example.com'] }])
    expect(merged).toContain(`  - name: p-acmeshop-domain-root
    url: http://127.0.0.1:9
    routes:
      - name: p-acmeshop-domain-root
        hosts:
          - 'api.example.com'
        paths:
          - /
`)
    expect(merged).toContain("return kong.response.exit(404, { message = 'Not found' })")
  })

  it('adds no domain routes to a project without a domain', () => {
    const merged = mergeKongConfig(KONG, [project])
    expect(merged).not.toContain('-domain')
    expect(merged).not.toContain('hosts:')
  })

  it('does not carry the domains of one configuration into the next', () => {
    mergeKongConfig(KONG, [{ ...project, domains: ['api.example.com'] }])
    expect(mergeKongConfig(KONG, [project])).not.toContain('api.example.com')
  })

  it('answers the check on every custom domain, also when only the default project has one', () => {
    const merged = mergeKongConfig(KONG, [], { domainCheck: check })
    expect(merged).toContain(`  - name: ${DOMAIN_CHECK_SERVICE}\n`)
    expect(merged).toContain(`          - ${DOMAIN_CHECK_PATH}\n`)
    expect(merged).toContain("          - 'www.default.example.org'\n")
    expect(merged).toContain(`return kong.response.exit(200, { socket = '${check.token}' })`)
    expect(merged).toContain('  - username: anon\n')
    for (const key of ['consumers', 'acls', 'services']) {
      expect(merged.match(new RegExp(`^${key}:`, 'gm'))).toHaveLength(1)
    }
  })

  it('leaves the configuration alone without projects and without domains', () => {
    expect(mergeKongConfig(KONG, [], { domainCheck: { token: check.token, domains: [] } })).toBe(KONG)
    expect(mergeKongConfig(KONG, [])).toBe(KONG)
  })

  it('refuses a domain or a check value that could change the configuration', () => {
    expect(() =>
      mergeKongConfig(KONG, [{ ...project, domains: ["a.example.com'\n  - evil"] }])
    ).toThrow()
    expect(() =>
      mergeKongConfig(KONG, [], { domainCheck: { token: "x' }) os.exit() --", domains: ['a.example.com'] } })
    ).toThrow()
    expect(() =>
      mergeKongConfig(KONG, [
        { ...project, domains: ['a.example.com'] },
        { ...project, ref: 'other', anonKey: 'd'.repeat(40), serviceKey: 'e'.repeat(40), domains: ['a.example.com'] },
      ])
    ).toThrow(/twice/)
  })
})
