// Adds the routes and keys of project stacks to the gateway's configuration.
// Pure functions: the text goes in, the text comes out.

import { enabledServices } from './services/index.mjs'
import { assertProjectAlias, assertProjectRef, projectNames } from './spec.mjs'

const REST_HEADERS = [
  'Accept',
  'Authorization',
  'Content-Type',
  'X-Requested-With',
  'apikey',
  'x-supabase-api-version',
  'x-client-info',
  'accept-profile',
  'content-profile',
  'prefer',
  'Range',
]
const STORAGE_HEADERS = [
  'Accept',
  'Authorization',
  'Content-Type',
  'X-Requested-With',
  'apikey',
  'x-supabase-api-version',
  'x-client-info',
  'x-upsert',
  // What storage-js sends along with a file that is no Blob or form
  'cache-control',
  'x-metadata',
  'tus-resumable',
  'upload-length',
  'upload-metadata',
  'upload-offset',
  'upload-defer-length',
  'upload-concat',
  'x-source',
]
const STORAGE_EXPOSED = [
  'Content-Length',
  'Content-Range',
  'Location',
  'Tus-Resumable',
  'Tus-Version',
  'Tus-Extension',
  'Tus-Max-Size',
  'Upload-Offset',
  'Upload-Length',
  'Upload-Expires',
  'Upload-Metadata',
]

const quote = (value) => `'${String(value).replace(/'/g, "''")}'`
const list = (indent, values) => values.map((value) => `${indent}- ${quote(value)}`).join('\n')

/**
 * While a project's first keys are being replaced, the ones it does not work with itself are
 * accepted too, with the same rights. See lib/api/self-hosted/signing.
 * @param {{kid: string, anon: string, service: string} | null | undefined} other
 */
function assertOther(other) {
  if (!other) return null
  if (typeof other.kid !== 'string' || !/^[a-z0-9-]{8,64}$/.test(other.kid)) {
    throw new Error('The name of a signing key is not valid')
  }
  return {
    kid: other.kid,
    anon: assertKey('anonKey', other.anon),
    service: assertKey('serviceKey', other.service),
  }
}

function assertKey(name, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{16,}$/.test(value)) {
    throw new Error(`${name} is not a valid API key`)
  }
  return value
}

/** A key made in the dashboard: its text and the role of the token it stands for. */
function assertDashboardKey(entry) {
  const key = entry?.key
  if (typeof key !== 'string' || !/^sb_(publishable|secret)_[A-Za-z0-9_-]{16,}$/.test(key)) {
    throw new Error('A dashboard API key is not valid')
  }
  if (entry.role !== 'anon' && entry.role !== 'service') {
    throw new Error('A dashboard API key has no valid role')
  }
  return { key, role: entry.role }
}

const newestName = ({ newest }) => {
  if (typeof newest !== 'string' || !/^[a-z0-9-]{8,64}$/.test(newest)) {
    throw new Error('The name of a signing key is not valid')
  }
  return newest
}

function credentials(keys) {
  return keys.map((key) => `      - key: ${key}`).join('\n')
}

const KEYS_BEGIN = '-- socket-keys-begin'
const KEYS_END = '-- socket-keys-end'

/**
 * The table the gateway's last plugin works from (volumes/api/kong.yml): per project the
 * two signed tokens, whether they are still accepted as keys, and the dashboard keys. While
 * its signing secret is being replaced also the other two tokens, and the name of the newer
 * secret: whatever does not carry that name still works with the old one.
 * Every value was checked to hold no quote, so it is safe inside a Lua string.
 */
function keyTable(indent, entries) {
  const lines = entries.map(({ ref, aliases, anon, service, legacy, keys, other, newest }) => {
    const known = keys.map(({ key, role }) => `['${key}'] = '${role}'`).join(', ')
    const pair = other ? `, other_anon = '${other.anon}', other_service = '${other.service}'` : ''
    const name = newest ? `, id = '${ref}', newest = '${newest}'` : ''
    const own = `${indent}P['${ref}'] = { anon = '${anon}', service = '${service}', legacy = ${legacy ? 'true' : 'false'}, keys = { ${known} }${pair}${name} }`
    // The IDs people gave the project are other addresses of the same project
    return [own, ...(aliases ?? []).map((alias) => `${indent}P['${alias}'] = P['${ref}']`)].join('\n')
  })
  return [`${indent}local P = {}`, ...lines].join('\n')
}

function cors(origin, headers, exposed) {
  return `      - name: cors
        config:
          origins:
            - ${quote(origin)}
          methods:
${list('            ', ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])}
          headers:
${list('            ', headers)}
          exposed_headers:
${list('            ', exposed)}
          credentials: true
          max_age: 3600`
}

const GRAPHQL_PROFILE = `      - name: request-transformer
        config:
          add:
            headers:
              - 'Content-Profile: graphql_public'`

/**
 * Lets a request through only with one of this project's own API keys.
 * @param {string} ref
 * @param {{serviceKeyOnly?: boolean, hideKey?: boolean}} [options]
 */
function keyAuth(ref, { serviceKeyOnly = false, hideKey = true } = {}) {
  return `      - name: key-auth
        config:
          hide_credentials: ${hideKey ? 'true' : 'false'}
      - name: acl
        config:
          hide_groups_header: true
          allow:
            - p_${ref}_admin${serviceKeyOnly ? '' : `\n            - p_${ref}_anon`}`
}

/** Sends the request on under another host name, for a service that reads the project from it. */
function hostHeader(host) {
  if (!/^[a-z0-9.-]+$/.test(host)) throw new Error('Not a host name')
  return `      - name: request-transformer
        config:
          replace:
            headers:
              - ${quote(`Host:${host}`)}`
}

/** What a browser may do with a file it opens from Storage. Same as the default route in kong.yml. */
export const FILE_CONTENT_POLICY =
  "script-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'"

// Files are served from the same address as the dashboard, so a file that holds a
// script (an SVG or XML file can) must not run it in a browser that opens it
function fileHeaders() {
  return `      - name: pre-function
        config:
          header_filter:
            - |
              kong.response.set_header('Content-Security-Policy', [[${FILE_CONTENT_POLICY}]])
              kong.response.set_header('X-Content-Type-Options', 'nosniff')`
}

/**
 * The plugin that slows password guessing, as the default Auth route has it in the
 * gateway's own configuration. Empty when that configuration is older.
 */
export function readSignInGuard(baseYaml) {
  const match = /^ *# socket-signin-guard:start\n([\s\S]*?)\n *# socket-signin-guard:end$/m.exec(
    baseYaml
  )
  return match ? match[1] : ''
}

/** Auth addresses that answer without an API key: [route name, path in Auth, path after /auth/v1]. */
export const OPEN_AUTH_PATHS = [
  ['jwks', '/.well-known/jwks.json', '/.well-known/jwks.json'],
  [
    'well-known-oauth',
    '/.well-known/oauth-authorization-server',
    '/.well-known/oauth-authorization-server',
  ],
  ['well-known-openid', '/.well-known/openid-configuration', '/.well-known/openid-configuration'],
  ['sso-acs', '/sso/saml/acs', '/sso/saml/acs'],
  ['sso-metadata', '/sso/saml/metadata', '/sso/saml/metadata'],
  // The consent addresses (/oauth/authorizations/...) stay behind the key
  ['oauth-authorize', '/oauth/authorize', '/oauth/authorize$'],
  ['oauth-token', '/oauth/token', '/oauth/token$'],
  ['oauth-userinfo', '/oauth/userinfo', '/oauth/userinfo$'],
  ['oauth-register', '/oauth/clients/register', '/oauth/clients/register$'],
]

/** One route of a project. `options.readTimeoutSeconds` lets it wait longer than Kong's 60 seconds. */
export function service(ref, aliases, name, url, path, plugins, options = {}) {
  // The project's own ID first, then the IDs people gave it: all lead to the same service.
  // A path that ends in a dollar sign is a pattern and must be quoted.
  const paths = [ref, ...aliases]
    .map((id) => `/projects/${id}${path}`)
    .map((full) => `          - ${path.endsWith('$') ? quote(full) : full}`)
    .join('\n')
  // Kong waits 60 seconds for an answer unless a route asks for longer
  const seconds = Number(options.readTimeoutSeconds)
  const timeout =
    Number.isInteger(seconds) && seconds > 0 && seconds <= 3600
      ? `    read_timeout: ${seconds * 1000}\n`
      : ''
  return `  - name: p-${ref}-${name}
    url: ${url}
${timeout}    routes:
      - name: p-${ref}-${name}-route
        strip_path: true
        paths:
${paths}${plugins.length ? `\n    plugins:\n${plugins.join('\n')}` : ''}`
}

/** Lets only the service key of the project through. */
function serviceKeyOnly(ref) {
  return `      - name: key-auth
        config:
          hide_credentials: true
      - name: acl
        config:
          hide_groups_header: true
          allow:
            - p_${ref}_admin`
}

/**
 * A read copy's own address. It answers what the project's Data API answers, with the same
 * keys, and says where writes go instead of passing on one that can only fail.
 */
function readsOnly(target) {
  return `      - name: pre-function
        config:
          access:
            - |
              local method = kong.request.get_method()
              local path = kong.request.get_path()
              if method == 'GET' or method == 'HEAD' or method == 'OPTIONS' then return end
              if method == 'POST' and string.find(path, '/rest/v1/rpc/', 1, true) then return end
              return kong.response.exit(405, { code = 'read_copy', message = 'This is a read copy. It answers reads only: send this request to ${target} instead.' })`
}

/** The cross-origin setting the default routes were started with. */
export function readCorsOrigin(baseYaml) {
  const match = /^\s+origins:\s*\n\s+-\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(baseYaml)
  return match ? match[1].trim() : '*'
}

/**
 * @param {string} baseYaml  the gateway's configuration as it was started
 * @param {{ref: string, anonKey: string, serviceKey: string, other?: object, newest?: string, aliases?: string[], legacy?: boolean, keys?: {key: string, role: string}[], services?: Record<string, boolean>}[]} projects
 * @param {{legacy?: boolean, keys?: {key: string, role: string}[], signing?: {anonKey: string, serviceKey: string}, other?: object, newest?: string}} [defaults]
 *   the default project's dashboard keys, and its first keys once those were replaced
 * @param {{ref: string, of: string}[]} [copies]  read copies and the project each is a copy of
 */
// A plausible IPv4/IPv6 address or CIDR. Studio validates before storing; this is a second guard
// so a malformed value can never be written into the gateway's configuration.
const CIDR = /^[0-9a-fA-F:.]+(\/\d{1,3})?$/
const V4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})(\/(\d{1,2}))?$/

/**
 * An IPv4 address's IPv4-mapped IPv6 form, written as two hex groups (::ffff:cb00:7105).
 * @param {string} dotted e.g. "203.0.113.5"
 */
function mappedV6(dotted) {
  const o = dotted.split('.').map(Number)
  const hi = ((o[0] << 8) | o[1]).toString(16)
  const lo = ((o[2] << 8) | o[3]).toString(16)
  return `::ffff:${hi}:${lo}`
}

/**
 * The deny list to give Kong: the valid entries, and for each IPv4 one its IPv4-mapped IPv6 form
 * too. An IPv4 client that reaches Kong over IPv6 (for example behind an IPv6 load balancer)
 * arrives as the mapped address, so without the mapped form the ban would miss it.
 * @param {string[] | undefined} cidrs
 */
function expandDeny(cidrs) {
  const out = []
  for (const value of cidrs ?? []) {
    if (typeof value !== 'string' || !CIDR.test(value)) continue
    out.push(value)
    const m = V4.exec(value)
    if (m) {
      const prefix = m[3] === undefined ? 32 : Number(m[3])
      out.push(`${mappedV6(m[1])}/${96 + prefix}`)
    }
  }
  return out
}

/**
 * The ip-restriction plugin that turns a banned address away, or null when a project has no bans.
 * Kong resolves the real client address from the trusted-proxy settings on the gateway (so a
 * forged X-Forwarded-For cannot slip past), and this denies that address.
 * @param {string[] | undefined} cidrs
 */
function ipRestriction(cidrs) {
  const deny = expandDeny(cidrs)
  if (!deny.length) return null
  return `      - name: ip-restriction
        config:
          status: 403
          message: ${quote('Your network is not allowed to reach this project.')}
          deny:
${list('            ', deny)}`
}

// The base gateway file serves the first (default) project directly, under fixed service names.
// A ban on that project is enforced by attaching ip-restriction to those services — its public
// API only. The dashboard, /mcp, pg-meta and the internal join/compute routes are never covered,
// so a mistaken ban can always be undone from the dashboard.
const DEFAULT_BAN_EXCLUDE = new Set([
  'dashboard',
  'mcp',
  'mcp-oauth-discovery',
  'meta',
  'compute-workers',
  'socket-link',
  'post-function',
])

/** The names of the base file's services that a default-project ban should cover. */
export function defaultPublicServices(baseYaml) {
  const names = []
  for (const block of baseYaml.split(/\n(?=  - name: )/)) {
    const nm = /- name: (\S+)/.exec(block)
    if (!nm || DEFAULT_BAN_EXCLUDE.has(nm[1])) continue
    // Only real services (a route with a path), never the global post-function.
    if (/\n\s*routes:/.test(block) && /paths:/.test(block)) names.push(nm[1])
  }
  return names
}

/**
 * Top-level, service-scoped ip-restriction entries for the first project's public services, to
 * be merged under the base file's `plugins:`. Empty when the default project has no bans.
 */
function defaultBanPlugins(baseYaml, cidrs) {
  const deny = expandDeny(cidrs)
  if (!deny.length) return ''
  const denyLines = list('          ', deny)
  return defaultPublicServices(baseYaml)
    .map(
      (service) => `  - name: ip-restriction
    service: ${service}
    config:
      status: 403
      message: ${quote('Your network is not allowed to reach this project.')}
      deny:
${denyLines}`
    )
    .join('\n')
}

/**
 * Removes the start-time default-ban plugin (socket-default-bans) from the base. That plugin only
 * exists to enforce the first project's bans in the seconds between a gateway restart and the next
 * push; the live configuration carries the bans as ip-restriction instead, so the pushed config
 * must not also carry the baked plugin, or a lifted ban would linger in it.
 */
function stripDefaultBans(baseYaml) {
  return baseYaml.replace(
    /^[ \t]*# socket-default-bans:start\n[\s\S]*?\n[ \t]*# socket-default-bans:end\n/m,
    ''
  )
}

export function mergeKongConfig(baseYaml, projects, defaults = {}, copies = []) {
  baseYaml = stripDefaultBans(baseYaml)
  const defaultKeys = (defaults.keys ?? []).map(assertDashboardKey)
  const defaultLegacy = defaults.legacy !== false
  const defaultOther = assertOther(defaults.other)
  if (
    !projects.length &&
    !copies.length &&
    !defaultKeys.length &&
    defaultLegacy &&
    !defaults.signing &&
    !(defaults.networkBans ?? []).length
  ) {
    return baseYaml
  }
  const origin = readCorsOrigin(baseYaml)
  const signInGuard = readSignInGuard(baseYaml)
  const consumers = []
  const acls = []
  const services = []
  const seen = new Set()
  const table = []
  const replaced = []
  // The ban plugin for each project, so its read-replica copies can deny the same addresses.
  const banPluginByRef = new Map()

  // The default project's dashboard keys join the groups of its first two keys, so every
  // route's own key check and access list keep deciding who gets in.
  for (const role of ['anon', 'service']) {
    const keys = defaultKeys.filter((entry) => entry.role === role).map((entry) => entry.key)
    if (defaultOther) keys.push(defaultOther[role])
    if (!keys.length) continue
    consumers.push(`  - username: socket_keys_${role}\n    keyauth_credentials:\n${credentials(keys)}`)
    acls.push(`  - consumer: socket_keys_${role}\n    group: ${role === 'service' ? 'admin' : 'anon'}`)
  }

  for (const project of projects) {
    const ref = assertProjectRef(project.ref)
    if (seen.has(ref)) throw new Error(`Project ${ref} is listed twice`)
    seen.add(ref)
    const aliases = [...new Set(project.aliases ?? [])].map(assertProjectAlias)
    for (const alias of aliases) {
      if (seen.has(alias)) throw new Error(`The project ID ${alias} is listed twice`)
      seen.add(alias)
    }
    const names = projectNames(ref)
    const anon = assertKey('anonKey', project.anonKey)
    const serviceKey = assertKey('serviceKey', project.serviceKey)
    const keys = (project.keys ?? []).map(assertDashboardKey)
    const other = assertOther(project.other)
    const keysOf = (role) => [
      ...keys.filter((entry) => entry.role === role).map((entry) => entry.key),
      ...(other ? [other[role]] : []),
    ]
    consumers.push(
      `  - username: p_${ref}_anon\n    keyauth_credentials:\n${credentials([anon, ...keysOf('anon')])}`,
      `  - username: p_${ref}_service\n    keyauth_credentials:\n${credentials([serviceKey, ...keysOf('service')])}`
    )
    table.push({
      ref,
      aliases,
      anon,
      service: serviceKey,
      legacy: project.legacy !== false,
      keys,
      other,
      newest: other ? newestName(project) : null,
    })
    acls.push(
      `  - consumer: p_${ref}_anon\n    group: p_${ref}_anon`,
      `  - consumer: p_${ref}_service\n    group: p_${ref}_admin`
    )
    const restCors = cors(origin, REST_HEADERS, [
      'Content-Length',
      'Content-Range',
      'Content-Profile',
    ])
    const authCors = cors(origin, REST_HEADERS, ['Content-Length', 'Content-Range'])
    // Addresses this project has banned. The plugin goes on every one of its public routes
    // below (auth, REST, GraphQL, storage and any switched-on service), so a banned address is
    // turned away from all of them; it never touches the dashboard, which is not a project
    // route, so a mistaken ban can always be undone from the dashboard.
    const banPlugin = ipRestriction(project.networkBans)
    banPluginByRef.set(ref, banPlugin)
    const svc = (name, url, path, plugins, options) =>
      service(ref, aliases, name, url, path, banPlugin ? [...plugins, banPlugin] : plugins, options)
    services.push(
      // Links in emails and sign-in with other providers arrive without an API key
      svc('auth-verify', `http://${names.auth}:9999/verify`, '/auth/v1/verify', [authCors]),
      svc('auth-callback', `http://${names.auth}:9999/callback`, '/auth/v1/callback', [authCors]),
      svc('auth-authorize', `http://${names.auth}:9999/authorize`, '/auth/v1/authorize', [authCors]),
      svc('auth', `http://${names.auth}:9999`, '/auth/v1', [authCors, keyAuth(ref), signInGuard].filter(Boolean)),
      // The list of every table, column and function: for the service key only
      svc('rest-root', `http://${names.rest}:3000`, '/rest/v1/?$', [restCors, serviceKeyOnly(ref)]),
      svc('rest', `http://${names.rest}:3000`, '/rest/v1', [restCors, keyAuth(ref)]),
      // GraphQL is PostgREST's graphql function in the graphql_public schema. It answers once
      // that schema is among the project's exposed schemas (Data API settings).
      svc('graphql', `http://${names.rest}:3000/rpc/graphql`, '/graphql/v1', [
        GRAPHQL_PROFILE,
        restCors,
        keyAuth(ref),
      ]),
      // Company SSO, public keys and the OAuth server are called by identity providers and
      // other apps, which have no API key either. The same list as in volumes/api/kong.yml.
      ...OPEN_AUTH_PATHS.map(([name, upstream, path]) =>
        svc(`auth-${name}`, `http://${names.auth}:9999${upstream}`, `/auth/v1${path}`, [authCors])
      ),
      // Storage checks the token itself, as it does for the default project
      svc('storage', `http://${names.storage}:5000`, '/storage/v1', [
        cors(origin, STORAGE_HEADERS, STORAGE_EXPOSED),
        fileHeaders(),
      ])
    )
    // The services switched on for this project add their own routes
    const toolkit = {
      ref,
      route: (name, url, path, plugins, options) => svc(name, url, path, plugins, options),
      cors: (headers = REST_HEADERS, exposed = ['Content-Length', 'Content-Range']) =>
        cors(origin, headers, exposed),
      keyAuth: (options) => keyAuth(ref, options),
      hostHeader,
    }
    for (const item of enabledServices(project.services)) {
      if (item.gateway) services.push(...item.gateway(toolkit))
    }
  }

  // A copy is another address for reads of the same project: same keys, same groups
  const publicId = (ref) => table.find((entry) => entry.ref === ref)?.aliases[0] ?? ref
  const copiesOf = (ref) => copies.filter((copy) => copy.of === ref).map((copy) => assertProjectRef(copy.ref))
  for (const { ref: copy, of } of copies) {
    assertProjectRef(copy)
    if (seen.has(copy)) throw new Error(`${copy} is listed twice`)
    if (of !== 'default' && !seen.has(assertProjectRef(of))) throw new Error(`There is no project ${of} for the copy ${copy}`)
    seen.add(copy)
    const { rest } = projectNames(copy)
    const group = (kind) => (of === 'default' ? kind : `p_${of}_${kind}`)
    const plugins = (groups) => [
      readsOnly(of === 'default' ? '/rest/v1' : `/projects/${publicId(of)}/rest/v1`),
      cors(origin, REST_HEADERS, ['Content-Length', 'Content-Range', 'Content-Profile']),
      `      - name: key-auth
        config:
          hide_credentials: true
      - name: acl
        config:
          hide_groups_header: true
          allow:
${groups.map((kind) => `            - ${group(kind)}`).join('\n')}`,
      // A copy reaches the same data, so the source project's bans apply to it too.
      ...(banPluginByRef.get(of) ? [banPluginByRef.get(of)] : []),
    ]
    services.push(
      service(copy, [], 'rest-root', `http://${rest}:3000`, '/rest/v1/?$', plugins(['admin'])),
      service(copy, [], 'rest', `http://${rest}:3000`, '/rest/v1', plugins(['admin', 'anon']))
    )
  }

  let merged = baseYaml

  // The key table of the last plugin. A gateway file from before that plugin has no
  // markers: project routes still work there, dashboard keys cannot.
  const begin = merged.indexOf(KEYS_BEGIN)
  const end = merged.indexOf(KEYS_END)
  if (begin !== -1 && end > begin) {
    const lineStart = merged.lastIndexOf('\n', begin) + 1
    const indent = merged.slice(lineStart, begin)
    const current = merged.slice(begin, end)
    const read = (name) => new RegExp(`${name} = '([A-Za-z0-9._-]*)'`).exec(current)?.[1] ?? ''
    let [defaultAnon, defaultService] = [read('anon'), read('service')]
    if (defaults.signing) {
      // The gateway may have started with keys that were replaced since. They end here.
      const anon = assertKey('anonKey', defaults.signing.anonKey)
      const serviceKey = assertKey('serviceKey', defaults.signing.serviceKey)
      for (const [from, to] of [[defaultAnon, anon], [defaultService, serviceKey]]) {
        if (!from || !merged.includes(`- key: ${from}\n`)) {
          throw new Error('The first two keys were not found in the gateway configuration')
        }
        replaced.push([`- key: ${from}\n`, `- key: ${to}\n`])
      }
      defaultAnon = anon
      defaultService = serviceKey
    }
    const entries = [
      {
        ref: 'default',
        anon: defaultAnon,
        service: defaultService,
        legacy: defaultLegacy,
        keys: defaultKeys,
        other: defaultOther,
        newest: defaultOther ? newestName(defaults) : null,
        aliases: copiesOf('default'),
      },
      ...table.map((entry) => ({ ...entry, aliases: [...entry.aliases, ...copiesOf(entry.ref)] })),
    ]
    merged = `${merged.slice(0, begin)}${KEYS_BEGIN}\n${keyTable(indent, entries)}\n${indent}${merged.slice(end)}`
    for (const [from, to] of replaced) merged = merged.replace(from, () => to)
  } else if (
    defaultKeys.length ||
    !defaultLegacy ||
    defaults.signing ||
    table.some((entry) => entry.keys.length || !entry.legacy)
  ) {
    throw new Error(
      'The gateway configuration is from before API keys could be made in the dashboard. Update volumes/api/kong.yml to the current release.'
    )
  }
  for (const [key, items] of [
    ['consumers', consumers],
    ['acls', acls],
    ['services', services],
  ]) {
    const pattern = new RegExp(`^${key}:[ \\t]*$`, 'm')
    if (!pattern.test(merged)) throw new Error(`The gateway configuration has no "${key}:" section`)
    // A function, so that a dollar sign in the new text is not read as a replacement pattern
    if (items.length) merged = merged.replace(pattern, () => `${key}:\n${items.join('\n')}`)
  }

  // The first project's routes live in the base file, so its bans are enforced by attaching
  // ip-restriction to those services, under the top-level plugins section.
  const defaultPlugins = defaultBanPlugins(baseYaml, defaults.networkBans)
  if (defaultPlugins) {
    const pattern = /^plugins:[ \t]*$/m
    if (!pattern.test(merged)) throw new Error('The gateway configuration has no "plugins:" section')
    merged = merged.replace(pattern, () => `plugins:\n${defaultPlugins}`)
  }
  return merged
}
