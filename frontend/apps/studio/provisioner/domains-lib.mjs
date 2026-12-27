// What it takes to answer on a project's own domain. Pure functions: no Docker, no network.
//
// One small Caddy container ("<prefix>domains") answers for every custom domain of the
// server. It lets a domain reach the API of its own project and nothing else: not the
// dashboard, not another project. How HTTPS gets there depends on the server:
//
//   caddy    ports 80 and 443 are free: the container takes them and gets the certificates
//   traefik  a Traefik already answers on them (Dokploy, Coolify): the container stands
//            behind it and labels on it tell Traefik about the domains, certificates included
//   manual   something else answers on them: whoever runs it sends the domain to Socket
//
// Nothing of this exists on a server without custom domains.

import crypto from 'node:crypto'

import { assertProjectAlias, assertProjectRef } from './spec.mjs'

/** Apache-2.0, for Intel/AMD and ARM. Pulled when the first domain is set up. */
export const CADDY_IMAGE = 'caddy:2.10.2-alpine'
export const CONFIG_DIR = '/etc/caddy'
export const CONFIG_FILE = 'socket.json'
export const ROOTS_FILE = 'roots.pem'
/** Answers with the token of the domain, so Studio can see that a request got this far */
export const PROOF_PATH = '/.well-known/socket-domain'

/** A full lowercase name, as it is sent in a request. International names in their xn-- form. */
const LABEL = '[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?'
const HOSTNAME = new RegExp(`^(${LABEL}\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$`)

export function assertHostname(value) {
  if (typeof value !== 'string' || value.length > 253 || !HOSTNAME.test(value)) {
    throw new Error('This is not a domain name')
  }
  return value
}

/** What a project with a stack of its own answers on, and what the default project has besides. */
const PROJECT_APIS = ['auth', 'rest', 'graphql', 'storage', 'realtime']
const DEFAULT_APIS = [...PROJECT_APIS, 'functions']

const under = (prefix) => [prefix, `${prefix}/*`]

/** Checks a list of domains as Studio sends it and returns only what may be used of it. */
export function checkDomains(input) {
  if (!Array.isArray(input)) throw new Error('domains must be a list')
  const seen = new Set()
  return input
    .map((entry) => {
      const host = assertHostname(entry?.host)
      if (seen.has(host)) throw new Error(`The domain ${host} is listed twice`)
      seen.add(host)
      if (!/^[a-f0-9]{32}$/.test(String(entry.token))) throw new Error('A domain has no token')
      const ref = entry.ref === 'default' ? 'default' : assertProjectRef(entry.ref)
      const aliases = ref === 'default' ? [] : (entry.aliases ?? []).map(assertProjectAlias)
      return { host, ref, aliases: [...new Set(aliases)].sort(), token: entry.token }
    })
    .sort((a, b) => (a.host < b.host ? -1 : 1))
}

function domainRoute({ host, ref, aliases, token }, { gateway, keepForwardedFor }) {
  const own = ref === 'default'
  const apis = (own ? DEFAULT_APIS : PROJECT_APIS).map((api) => `/${api}/v1`)
  const forward = {
    handler: 'reverse_proxy',
    upstreams: [{ dial: gateway }],
    // A stream (server-sent events, a large file) goes out as it comes in
    flush_interval: -1,
    headers: {
      ...(keepForwardedFor && {
        request: {
          // The proxy in front already wrote down who is asking. Adding its own address
          // would make every visitor look the same to the sign-in guard of the gateway.
          set: { 'X-Forwarded-For': ['{http.request.header.X-Forwarded-For}'] },
        },
      }),
      response: {
        // Where to continue an upload. The services behind the gateway know its own port and
        // not that people came over HTTPS.
        replace: {
          Location: [
            {
              search_regexp: `^https?://${host.replaceAll('.', '\\.')}(:\\d+)?/`,
              replace: `https://${host}/`,
            },
          ],
        },
      },
    },
  }
  return {
    match: [{ host: [host] }],
    terminal: true,
    handle: [
      {
        handler: 'subroute',
        routes: [
          {
            match: [{ path: [PROOF_PATH] }],
            handle: [{ handler: 'static_response', status_code: 200, body: token }],
            terminal: true,
          },
          {
            match: [{ path: apis.flatMap(under) }],
            handle: [
              ...(own ? [] : [{ handler: 'rewrite', uri: `/projects/${ref}{http.request.uri}` }]),
              forward,
            ],
            terminal: true,
          },
          // Services write the full address into some of their answers (where to continue an
          // upload, for example). It has the project in it, and has to work here as well.
          ...(own
            ? []
            : [
                {
                  match: [
                    {
                      path: [ref, ...aliases].flatMap((id) =>
                        apis.flatMap((api) => under(`/projects/${id}${api}`))
                      ),
                    },
                  ],
                  handle: [forward],
                  terminal: true,
                },
              ]),
          {
            handle: [
              {
                handler: 'static_response',
                status_code: 404,
                headers: { 'Content-Type': ['application/json'] },
                body: '{"message":"Not found"}',
              },
            ],
          },
        ],
      },
    ],
  }
}

/**
 * The configuration of the Caddy container.
 * @param {ReturnType<typeof checkDomains>} domains
 * @param {{mode: 'caddy' | 'traefik', gateway?: string, acmeCa?: string, acmeRoots?: boolean, acmeEmail?: string}} options
 */
export function caddyConfig(
  domains,
  { mode, gateway = 'kong:8000', acmeCa, acmeRoots = false, acmeEmail }
) {
  const behindProxy = mode === 'traefik'
  const server = {
    listen: [behindProxy ? ':80' : ':443'],
    routes: [
      ...domains.map((domain) =>
        domainRoute(domain, { gateway, keepForwardedFor: behindProxy })
      ),
      { handle: [{ handler: 'static_response', status_code: 404 }] },
    ],
    ...(behindProxy && { automatic_https: { disable: true } }),
  }
  const issuer = {
    module: 'acme',
    ...(acmeCa && { ca: acmeCa }),
    ...(acmeEmail && { email: acmeEmail }),
    ...(acmeRoots && { trusted_roots_pem_files: [`${CONFIG_DIR}/${ROOTS_FILE}`] }),
  }
  const ownIssuer = acmeCa || acmeEmail || acmeRoots
  return {
    admin: { listen: 'localhost:2019' },
    logging: { logs: { default: { level: 'WARN' } } },
    apps: {
      http: { servers: { domains: server } },
      ...(!behindProxy &&
        ownIssuer && { tls: { automation: { policies: [{ issuers: [issuer] }] } } }),
    },
  }
}

/** Labels that make a Traefik answer for the domains with a certificate of its own for each. */
export function traefikLabels(hosts, { network, https, http, resolver }) {
  // Two containers with the same router names and other rules cancel each other out. A new
  // set of domains gets new names, so the old container answers until the new one does.
  const generation = crypto.createHash('sha256').update(JSON.stringify(hosts)).digest('hex')
  const service = `socket-domains-${generation.slice(0, 8)}`
  const labels = {
    'traefik.enable': 'true',
    ...(network && { 'traefik.docker.network': network }),
    [`traefik.http.services.${service}.loadbalancer.server.port`]: '80',
    ...(http && { [`traefik.http.middlewares.${service}.redirectscheme.scheme`]: 'https' }),
  }
  for (const host of hosts) {
    const name = `${service}-${crypto.createHash('sha256').update(host).digest('hex').slice(0, 8)}`
    const router = `traefik.http.routers.${name}`
    // A router of its own for each domain: one that points elsewhere does not keep the
    // others from getting a certificate
    labels[`${router}.rule`] = `Host(\`${assertHostname(host)}\`)`
    labels[`${router}.entrypoints`] = https
    labels[`${router}.tls`] = 'true'
    labels[`${router}.tls.certresolver`] = resolver
    labels[`${router}.service`] = service
    if (http) {
      labels[`${router}-http.rule`] = `Host(\`${host}\`)`
      labels[`${router}-http.entrypoints`] = http
      labels[`${router}-http.middlewares`] = service
      labels[`${router}-http.service`] = service
    }
  }
  return labels
}

/** The body for Docker's "create container". */
export function domainsContainer({ mode, network, labels = {}, volume, image = CADDY_IMAGE }) {
  return {
    Image: image,
    Cmd: ['caddy', 'run', '--config', `${CONFIG_DIR}/${CONFIG_FILE}`],
    Labels: { 'socket.role': 'domains', ...labels },
    ...(mode === 'caddy' && { ExposedPorts: { '80/tcp': {}, '443/tcp': {}, '443/udp': {} } }),
    HostConfig: {
      RestartPolicy: { Name: 'unless-stopped' },
      NetworkMode: network,
      // The certificates and the account they belong to. Without this volume, every new
      // container would ask for new ones, and the authority only gives a few per week.
      Binds: [`${volume}:/data`],
      CapDrop: ['ALL'],
      CapAdd: ['NET_BIND_SERVICE'],
      SecurityOpt: ['no-new-privileges:true'],
      Memory: 256 * 1024 * 1024,
      ...(mode === 'caddy' && {
        PortBindings: {
          '80/tcp': [{ HostPort: '80' }],
          '443/tcp': [{ HostPort: '443' }],
          '443/udp': [{ HostPort: '443' }],
        },
      }),
    },
  }
}

// ---------------------------------------------------------------------------
// Reading how a Traefik was started
// ---------------------------------------------------------------------------

/**
 * Turns the plain YAML of a Traefik file into `{'entrypoints.web.address': ':80'}`: nested
 * keys, scalars and lists of scalars. That is all such a file is made of.
 */
export function flattenYaml(text) {
  const result = {}
  const stack = []
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.replace(/(^|\s)#.*$/, '')
    if (!line.trim() || /^(---|\.\.\.)/.test(line)) continue
    const indent = line.length - line.trimStart().length
    const content = line.trim()
    if (content.startsWith('- ')) {
      const parent = stack.filter((level) => level.indent <= indent).at(-1)
      if (!parent || /^- [^'"]*:\s/.test(content)) continue
      const key = parent.path
      result[key] = [result[key], unquote(content.slice(2))].filter(Boolean).join(',')
      continue
    }
    const match = /^("[^"]+"|'[^']+'|[^:\s]+)\s*:(?:\s+(.*))?$/.exec(content)
    if (!match) continue
    while (stack.length && stack.at(-1).indent >= indent) stack.pop()
    const path = settingName([stack.at(-1)?.path, unquote(match[1])].filter(Boolean).join('.'))
    const value = (match[2] ?? '').trim()
    if (value === '' || value === '{}') {
      if (value === '{}') result[path] = 'true'
      else result[path] ??= ''
      stack.push({ indent, path })
    } else {
      result[path] = unquote(value)
    }
  }
  return result
}

/** Setting names can be written in any case. Names that people give to things keep theirs. */
const settingName = (path) =>
  path
    .split('.')
    .map((part, index, all) =>
      index === 1 && /^(entrypoints|certificatesresolvers)$/i.test(all[0])
        ? part
        : part.toLowerCase()
    )
    .join('.')

const unquote = (value) => value.trim().replace(/^(['"])(.*)\1$/, '$2')

/** The same map from `--entrypoints.web.address=:80` and TRAEFIK_ENTRYPOINTS_WEB_ADDRESS. */
export function flattenArguments(args = [], env = []) {
  const result = {}
  for (const line of env) {
    const match = /^TRAEFIK_([A-Z0-9_]+)=(.*)$/s.exec(line)
    if (match) result[match[1].toLowerCase().replaceAll('_', '.')] = match[2]
  }
  const words = args.flatMap((arg) => String(arg).split(/\s+(?=--)/))
  for (const word of words) {
    const match = /^--?([A-Za-z0-9_.@-]+)(?:=(.*))?$/s.exec(word.trim())
    if (match) result[settingName(match[1])] = unquote(match[2] ?? 'true')
  }
  return result
}

const portOf = (address) => /:(\d+)(?:\/tcp)?$/.exec(address ?? '')?.[1]

/**
 * What the labels need to know about a Traefik. `problem` says why labels cannot work.
 * @param {Record<string, string>} settings  from flattenYaml and flattenArguments
 * @param {string[]} networks  the Docker networks it is on
 */
export function readTraefik(settings, networks) {
  const names = (section) => [
    ...new Set(
      Object.keys(settings)
        .filter((key) => key.startsWith(`${section}.`))
        .map((key) => key.slice(section.length + 1).split('.')[0])
    ),
  ]
  const has = (section) =>
    (section in settings && settings[section] !== 'false') || names(section).length > 0

  if (!has('providers.docker')) {
    return { problem: 'Its Traefik does not look at Docker labels' }
  }
  if (settings['providers.docker.swarmmode'] === 'true') {
    return { problem: 'Its Traefik only looks at Docker Swarm services' }
  }
  if (settings['providers.docker.constraints']) {
    return { problem: 'Its Traefik only looks at containers with labels of its own choice' }
  }
  const entrypoints = names('entrypoints')
  const onPort = (port) =>
    entrypoints.find((name) => portOf(settings[`entrypoints.${name}.address`]) === port)
  const https = onPort('443')
  if (!https) return { problem: 'Its Traefik has no entry point on port 443' }
  const resolvers = names('certificatesresolvers')
  const preferred = settings[`entrypoints.${https}.http.tls.certresolver`]
  const resolver =
    resolvers.find((name) => name.toLowerCase() === preferred?.toLowerCase()) ??
    resolvers.find((name) => /^lets-?encrypt$/i.test(name)) ??
    resolvers[0]
  if (!resolver) return { problem: 'Its Traefik is not set up to get certificates' }
  const usable = networks.filter((name) => !['bridge', 'host', 'none', 'ingress'].includes(name))
  const wanted = settings['providers.docker.network']
  const network = usable.includes(wanted) ? wanted : usable[0]
  if (!network) return { problem: 'Its Traefik is on no network that Socket can join' }
  return { https, http: onPort('80') ?? null, resolver, network }
}

/** The files of a tar archive, as Docker answers when asked for a path of a container. */
export function* readTar(buffer) {
  let offset = 0
  while (offset + 512 <= buffer.length) {
    const header = buffer.subarray(offset, offset + 512)
    const text = (from, to) => header.toString('utf8', from, to).replace(/\0.*$/s, '')
    const name = text(0, 100)
    if (!name) return
    const size = parseInt(text(124, 136).trim(), 8) || 0
    const type = text(156, 157)
    offset += 512
    if (type === '0' || type === '') yield { name, body: buffer.subarray(offset, offset + size) }
    offset += Math.ceil(size / 512) * 512
  }
}

/** A tar archive with a few small files, as Docker takes it to put them into a container. */
export function writeTar(files) {
  const blocks = []
  for (const [name, content] of Object.entries(files)) {
    const body = Buffer.from(content)
    const header = Buffer.alloc(512)
    header.write(name, 0, 100)
    header.write('0000644\0', 100)
    header.write('0000000\0', 108)
    header.write('0000000\0', 116)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124)
    header.write('00000000000\0', 136)
    header.write('        ', 148)
    header.write('0', 156)
    header.write('ustar\x0000', 257, 'latin1')
    const sum = header.reduce((total, byte) => total + byte, 0)
    header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148)
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512))
  }
  return Buffer.concat([...blocks, Buffer.alloc(1024)])
}

/** Every name in the `Host(...)` rules of a text: a label, or a file of a Traefik. */
export function hostsInRules(text) {
  const hosts = new Set()
  for (const rule of String(text).matchAll(/Host(?:SNI)?\(([^)]*)\)/gi)) {
    for (const [, name] of rule[1].matchAll(/[`"']([^`"']+)[`"']/g)) hosts.add(name.toLowerCase())
  }
  return hosts
}
