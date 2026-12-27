// Adds the routes and keys of project stacks to the gateway's configuration.
// Pure functions: the text goes in, the text comes out.

import { enabledServices } from './services/index.mjs'
import { assertProjectRef, projectNames } from './spec.mjs'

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

/** One route of a project. `options.readTimeoutSeconds` lets it wait longer than Kong's 60 seconds. */
export function service(ref, name, url, path, plugins, options = {}) {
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
          - /projects/${ref}${path}
    plugins:
${plugins.join('\n')}`
}

/** The cross-origin setting the default routes were started with. */
export function readCorsOrigin(baseYaml) {
  const match = /^\s+origins:\s*\n\s+-\s*['"]?([^'"\n]+)['"]?\s*$/m.exec(baseYaml)
  return match ? match[1].trim() : '*'
}

/**
 * @param {string} baseYaml  the gateway's configuration as it was started
 * @param {{ref: string, anonKey: string, serviceKey: string, services?: Record<string, boolean>}[]} projects
 */
export function mergeKongConfig(baseYaml, projects) {
  if (!projects.length) return baseYaml
  const origin = readCorsOrigin(baseYaml)
  const consumers = []
  const acls = []
  const services = []
  const seen = new Set()

  for (const project of projects) {
    const ref = assertProjectRef(project.ref)
    if (seen.has(ref)) throw new Error(`Project ${ref} is listed twice`)
    seen.add(ref)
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
      service(ref, 'auth-verify', `http://${names.auth}:9999/verify`, '/auth/v1/verify', [
        authCors,
      ]),
      service(ref, 'auth-callback', `http://${names.auth}:9999/callback`, '/auth/v1/callback', [
        authCors,
      ]),
      service(ref, 'auth-authorize', `http://${names.auth}:9999/authorize`, '/auth/v1/authorize', [
        authCors,
      ]),
      service(ref, 'auth', `http://${names.auth}:9999`, '/auth/v1', [authCors, keyAuth(ref)]),
      service(ref, 'rest', `http://${names.rest}:3000`, '/rest/v1', [restCors, keyAuth(ref)]),
      // Storage checks the token itself, as it does for the default project
      service(ref, 'storage', `http://${names.storage}:5000`, '/storage/v1', [
        cors(origin, STORAGE_HEADERS, STORAGE_EXPOSED),
        fileHeaders(),
      ])
    )
    // The services switched on for this project add their own routes
    const toolkit = {
      ref,
      route: (name, url, path, plugins, options) => service(ref, name, url, path, plugins, options),
      cors: (headers = REST_HEADERS, exposed = ['Content-Length', 'Content-Range']) =>
        cors(origin, headers, exposed),
      keyAuth: (options) => keyAuth(ref, options),
      hostHeader,
    }
    for (const item of enabledServices(project.services)) {
      if (item.gateway) services.push(...item.gateway(toolkit))
    }
  }

  let merged = baseYaml
  for (const [key, items] of [
    ['consumers', consumers],
    ['acls', acls],
    ['services', services],
  ]) {
    const pattern = new RegExp(`^${key}:[ \\t]*$`, 'm')
    if (!pattern.test(merged)) throw new Error(`The gateway configuration has no "${key}:" section`)
    merged = merged.replace(pattern, `${key}:\n${items.join('\n')}`)
  }
  return merged
}
