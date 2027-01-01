// Adds the routes and keys of project stacks to the gateway's configuration.
// Pure functions: the text goes in, the text comes out.

import { assertDomain, DOMAIN_CHECK_PATH } from './edge.mjs'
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

function assertKey(name, value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9._-]{16,}$/.test(value)) {
    throw new Error(`${name} is not a valid API key`)
  }
  return value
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

function keyAuth(ref) {
  return `      - name: key-auth
        config:
          hide_credentials: true
      - name: acl
        config:
          hide_groups_header: true
          allow:
            - p_${ref}_admin
            - p_${ref}_anon`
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

// The custom domains of each project in the configuration being written. Kept here and not
// passed to service(), so that every service of a project gets its domain routes, also the
// ones other parts of the helper add.
const domainsOfRef = new Map()

function service(ref, aliases, name, url, path, plugins) {
  // The project's own ID first, then the IDs people gave it: all lead to the same service.
  // A path that ends in a dollar sign is a pattern and must be quoted.
  const paths = [ref, ...aliases]
    .map((id) => `/projects/${id}${path}`)
    .map((full) => `          - ${path.endsWith('$') ? quote(full) : full}`)
    .join('\n')
  // On a domain of its own the project needs no ID in the address
  const hosts = domainsOfRef.get(ref) ?? []
  const domainRoute = hosts.length
    ? `
      - name: p-${ref}-${name}-domain
        strip_path: true
        hosts:
${list('          ', hosts)}
        paths:
          - ${path.endsWith('$') ? quote(path) : path}`
    : ''
  return `  - name: p-${ref}-${name}
    url: ${url}
    routes:
      - name: p-${ref}-${name}-route
        strip_path: true
        paths:
${paths}${domainRoute}
    plugins:
${plugins.join('\n')}`
}

/**
 * Everything else on a project's domain answers "not found". Without this the domain
 * would also show the dashboard and the default project's API.
 */
function domainRoot(ref, hosts) {
  return `  - name: p-${ref}-domain-root
    url: http://127.0.0.1:9
    routes:
      - name: p-${ref}-domain-root
        hosts:
${list('          ', hosts)}
        paths:
          - /
    plugins:
      - name: pre-function
        config:
          access:
            - |
              return kong.response.exit(404, { message = 'Not found' })`
}

export const DOMAIN_CHECK_SERVICE = 'socket-domain-check'

/**
 * Answers on every custom domain with a value only this server knows. Studio asks for it
 * through the domain to see whether the domain arrives at this server.
 */
function domainCheckService({ token, domains }) {
  if (typeof token !== 'string' || !/^[a-f0-9]{32,64}$/.test(token)) {
    throw new Error('The domain check value is not valid')
  }
  return `  - name: ${DOMAIN_CHECK_SERVICE}
    url: http://127.0.0.1:9
    routes:
      - name: ${DOMAIN_CHECK_SERVICE}
        hosts:
${list('          ', domains.map(assertDomain))}
        paths:
          - ${DOMAIN_CHECK_PATH}
    plugins:
      - name: pre-function
        config:
          access:
            - |
              return kong.response.exit(200, { socket = '${token}' })`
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

/** The cross-origin setting the default routes were started with. */
export function readCorsOrigin(baseYaml) {
  const match = /^\s+origins:\s*\n\s+-\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(baseYaml)
  return match ? match[1].trim() : '*'
}

/**
 * @param {string} baseYaml  the gateway's configuration as it was started
 * @param {{ref: string, anonKey: string, serviceKey: string, aliases?: string[], domains?: string[]}[]} projects
 * @param {{domainCheck?: {token: string, domains: string[]}}} [extra] every custom domain of the
 *        server, the default project's included, and the value to answer the check with
 */
export function mergeKongConfig(baseYaml, projects, { domainCheck } = {}) {
  if (!projects.length && !domainCheck?.domains?.length) return baseYaml
  const origin = readCorsOrigin(baseYaml)
  const signInGuard = readSignInGuard(baseYaml)
  const consumers = []
  const acls = []
  const services = []
  const seen = new Set()
  const seenDomains = new Set()
  domainsOfRef.clear()

  for (const project of projects) {
    const ref = assertProjectRef(project.ref)
    const domains = [...new Set(project.domains ?? [])].map(assertDomain)
    for (const domain of domains) {
      if (seenDomains.has(domain)) throw new Error(`The domain ${domain} is listed twice`)
      seenDomains.add(domain)
    }
    domainsOfRef.set(ref, domains)
    if (seen.has(ref)) throw new Error(`Project ${ref} is listed twice`)
    seen.add(ref)
    const aliases = [...new Set(project.aliases ?? [])].map(assertProjectAlias)
    for (const alias of aliases) {
      if (seen.has(alias)) throw new Error(`The project ID ${alias} is listed twice`)
      seen.add(alias)
    }
    const names = projectNames(ref)
    consumers.push(
      `  - username: p_${ref}_anon\n    keyauth_credentials:\n      - key: ${assertKey('anonKey', project.anonKey)}`,
      `  - username: p_${ref}_service\n    keyauth_credentials:\n      - key: ${assertKey('serviceKey', project.serviceKey)}`
    )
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
    services.push(
      // Links in emails and sign-in with other providers arrive without an API key
      service(ref, aliases, 'auth-verify', `http://${names.auth}:9999/verify`, '/auth/v1/verify', [
        authCors,
      ]),
      service(
        ref,
        aliases,
        'auth-callback',
        `http://${names.auth}:9999/callback`,
        '/auth/v1/callback',
        [authCors]
      ),
      service(
        ref,
        aliases,
        'auth-authorize',
        `http://${names.auth}:9999/authorize`,
        '/auth/v1/authorize',
        [authCors]
      ),
      service(
        ref,
        aliases,
        'auth',
        `http://${names.auth}:9999`,
        '/auth/v1',
        [authCors, keyAuth(ref), signInGuard].filter(Boolean)
      ),
      // The list of every table, column and function: for the service key only
      service(ref, aliases, 'rest-root', `http://${names.rest}:3000`, '/rest/v1/?$', [
        restCors,
        serviceKeyOnly(ref),
      ]),
      service(ref, aliases, 'rest', `http://${names.rest}:3000`, '/rest/v1', [
        restCors,
        keyAuth(ref),
      ]),
      // Storage checks the token itself, as it does for the default project
      service(ref, aliases, 'storage', `http://${names.storage}:5000`, '/storage/v1', [
        cors(origin, STORAGE_HEADERS, STORAGE_EXPOSED),
        fileHeaders(),
      ])
    )
    if (domains.length) services.push(domainRoot(ref, domains))
  }
  if (domainCheck?.domains?.length) services.push(domainCheckService(domainCheck))

  let merged = baseYaml
  for (const [key, items] of [
    ['consumers', consumers],
    ['acls', acls],
    ['services', services],
  ]) {
    const pattern = new RegExp(`^${key}:[ \\t]*$`, 'm')
    if (!pattern.test(merged)) throw new Error(`The gateway configuration has no "${key}:" section`)
    // A function, so that a dollar sign in the new text is not read as a replacement pattern
    merged = merged.replace(pattern, () => `${key}:\n${items.join('\n')}`)
  }
  return merged
}
