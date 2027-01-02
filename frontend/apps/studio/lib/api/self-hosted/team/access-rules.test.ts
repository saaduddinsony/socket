import { readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'

import { isPublicRoute } from '../dashboard-auth'
import { assistantRefusal, decide, needOf, ruleFor, RULES } from './access-rules'
import { buildDirectory, callerOf } from './directory'
import { ROLE } from './roles'

const PAGES = path.resolve(__dirname, '../../../../pages')

function routeFiles(dir = path.join(PAGES, 'api')): string[] {
  return readdirSync(dir).flatMap((name) => {
    const file = path.join(dir, name)
    if (statSync(file).isDirectory()) return routeFiles(file)
    return /\.tsx?$/.test(name) && !/\.test\./.test(name) ? [file] : []
  })
}

/** An address of the route in a file, with something in place of each [part]. */
const addressOf = (file: string) =>
  `/${path
    .relative(PAGES, file)
    .replace(/\.tsx?$/, '')
    .replace(/(^|\/)index$/, '')
    .replace(/\[\.\.\.[^\]]+\]/g, 'one/two')
    .replace(/\[[^\]]+\]/g, 'something')}`

// A file named [[...path]] also answers without anything in that place
const routes = routeFiles().flatMap((file) => {
  const address = addressOf(file)
  const bare = /\[\[\.\.\.[^\]]+\]\]\.tsx?$/.test(file) ? [address.replace(/\/[^/]+$/, '')] : []
  return [address, ...bare].map((item) => ({ file, address: item }))
})

// Reached only under the addresses proxy.ts serves without the dashboard login. Each checks a
// key, a token or a one-time code itself.
const WITHOUT_THE_LOGIN = [
  /^\/api\/mcp(\/|$)/,
  /^\/api\/management\/v1\//,
  /^\/api\/socket\/v1\//,
  /^\/api\/self-hosted\/(sign-in|sign-out|gateway-check)$/,
  /^\/api\/get-utc-time$/,
]

describe('every address of the dashboard has a rule', () => {
  it('finds the routes', () => {
    expect(routes.length).toBeGreaterThan(200)
  })

  it.each(routes)('$address', ({ address }) => {
    if (WITHOUT_THE_LOGIN.some((pattern) => pattern.test(address))) return
    for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
      if (isPublicRoute(address)) continue
      expect(ruleFor(method, address), `${method} ${address} has no line in RULES`).not.toBeNull()
    }
  })

  it('has no line for an address that is gone', () => {
    const fits = ([, line]: (typeof RULES)[number]) => {
      const address = line.replace(/^[A-Z]+ /, '')
      const parts = address.split('/').map((part) => {
        if (part === '[...]') return '.+'
        return /^\[.+\]$/.test(part) ? '[^/]+' : part
      })
      const pattern = new RegExp(`^${parts.join('/')}$`)
      return routes.some((route) => pattern.test(route.address))
    }
    expect(RULES.filter((rule) => !fits(rule)).map((rule) => rule[1])).toEqual([])
  })

  it('refuses an address without a line to everyone but the owners of the server', () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      expect(needOf(method, '/api/anything/new')).toEqual({ scope: 'server', min: ROLE.OWNER })
      expect(needOf(method, '/api/platform/projects/abc/something-new')).toEqual({
        scope: 'server',
        min: ROLE.OWNER,
      })
    }
  })

  it('names the project of an address, not another part of it', () => {
    expect(needOf('GET', '/api/platform/organizations/acme/projects/abc/connection')).toEqual({
      scope: 'project',
      ref: 'abc',
      min: ROLE.DEVELOPER,
    })
  })
})

describe('what a read-only member can reach', () => {
  const readable = routes
    .filter(({ address }) => !isPublicRoute(address))
    .filter(({ address }) => {
      const need = ruleFor('GET', address)
      return need?.scope === 'project' && need.min === ROLE.READ_ONLY
    })

  it('is sent without secrets: every such route goes through apiWrapper', () => {
    for (const { file } of readable) {
      expect(readFileSync(file, 'utf8'), file).toMatch(
        /apiWrapper|functionsRoute|versionsRoute|savedQueriesRoute/
      )
    }
  })

  it('holds no rows, users, files, logs, SQL or keys', () => {
    for (const address of [
      '/api/platform/pg-meta/abc/query',
      '/api/platform/storage/abc/buckets/b/objects/sign',
      '/api/platform/storage/abc/buckets/b/objects/sign-multi',
      '/api/platform/storage/abc/buckets/b/objects/download',
      '/api/platform/projects/abc/logs',
      '/api/platform/project-api/abc/sources',
      '/api/platform/functions/abc/items/hello',
      '/api/platform/functions/abc/secrets',
      '/api/v1/projects/abc/api-keys',
      '/api/v1/projects/abc/storage/gateways/1/files',
      '/api/platform/storage/abc/credentials',
      '/api/platform/database/abc/backups/x.dump',
    ]) {
      for (const method of ['GET', 'POST']) {
        const need = needOf(method, address)
        expect('min' in need && need.min, `${method} ${address}`).toBeLessThan(ROLE.READ_ONLY)
      }
    }
  })
})

describe('a project that shares its database with Socket itself', () => {
  const user = (id: string) => ({
    id,
    email: `${id}@example.com`,
    username: null,
    first_name: id,
    last_name: '',
    is_server_login: false,
    password_hash: null,
    totp_secret: null,
    totp_enabled_at: null,
    sessions_valid_from_ms: 0,
  })
  const directory = buildDirectory({
    users: ['owner', 'admin', 'dev', 'outsider'].map(user),
    members: [
      { user_id: 'owner', organization_id: 1, role_id: ROLE.OWNER },
      { user_id: 'admin', organization_id: 1, role_id: ROLE.ADMINISTRATOR },
      { user_id: 'dev', organization_id: 1, role_id: ROLE.DEVELOPER },
      { user_id: 'outsider', organization_id: 2, role_id: ROLE.OWNER },
    ],
    organizations: [
      { id: 1, slug: 'main', previous_slugs: ['first'] },
      { id: 2, slug: 'other' },
    ],
    projects: [
      { ref: 'default', organization_id: 1, own_stack: false },
      { ref: 'ownstack', organization_id: 1, own_stack: true, slug: 'my-shop', previous_slugs: ['old-shop'] },
      { ref: 'oldkind', organization_id: 2, own_stack: false, slug: 'old-kind' },
    ],
    branches: [],
  })
  const may = (id: string, method: string, address: string) =>
    decide(callerOf(directory, id)!, needOf(method, address), directory)

  it('lets a developer run SQL in a project of its own database only', () => {
    expect(may('dev', 'POST', '/api/platform/pg-meta/ownstack/query').allowed).toBe(true)
    expect(may('dev', 'POST', '/api/platform/pg-meta/default/query').allowed).toBe(false)
    expect(may('admin', 'POST', '/api/platform/pg-meta/default/query').allowed).toBe(true)
    expect(may('owner', 'POST', '/api/platform/pg-meta/default/query').allowed).toBe(true)
  })

  it('sends a developer no keys of it, because its service key runs SQL too', () => {
    const settings = may('dev', 'GET', '/api/platform/projects/default/settings')
    expect(settings).toMatchObject({ allowed: true, role: ROLE.READ_ONLY })
    expect(may('dev', 'GET', '/api/v1/projects/default/api-keys').allowed).toBe(false)
    expect(may('dev', 'GET', '/api/v1/projects/ownstack/api-keys').allowed).toBe(true)
  })

  it('does not take the owner of another organization for an administrator of the server', () => {
    for (const id of ['oldkind', 'old-kind']) {
      expect(may('outsider', 'POST', `/api/platform/pg-meta/${id}/query`).allowed).toBe(false)
    }
  })

  it('shows saved queries without a project to the owners of the server only', () => {
    for (const method of ['GET', 'POST']) {
      const need = needOf(method, '/api/platform/projects/own/content/unassigned')
      const allowed = (id: string) => decide(callerOf(directory, id)!, need, directory).allowed
      expect(['owner', 'admin', 'dev', 'outsider'].map(allowed)).toEqual([true, false, false, false])
    }
  })

  it('reads every ID a project or an organization has had', () => {
    for (const id of ['ownstack', 'my-shop', 'old-shop']) {
      expect(may('dev', 'GET', `/api/platform/projects/${id}`).allowed).toBe(true)
      expect(may('outsider', 'GET', `/api/platform/projects/${id}`).allowed).toBe(false)
    }
    expect(may('dev', 'GET', '/api/platform/organizations/first').allowed).toBe(true)
  })
})

describe('the Cloudflare cache integration', () => {
  const address = '/api/platform/projects/abc/integrations/cloudflare'
  it('lets only an administrator or owner read it, connect a zone or clear it', () => {
    for (const method of ['GET', 'POST', 'DELETE']) {
      expect(needOf(method, address)).toEqual({
        scope: 'project',
        ref: 'abc',
        min: ROLE.ADMINISTRATOR,
      })
    }
  })
})

describe('the assistants that ask with the key of the server', () => {
  const caller = (...roles: [number, 1 | 2 | 3 | 4][]) => ({ id: 'x', email: '', name: '', isServerLogin: false, roles: new Map(roles) }) as any

  it('are for everybody, or for the organization that runs the server', () => {
    const chat = '/api/ai/sql/generate-v4'
    expect(assistantRefusal(caller([2, 1]), chat, 'everyone')).toBeNull()
    expect(assistantRefusal(caller([2, 1]), chat, undefined)).toBeNull()
    expect(assistantRefusal(caller([2, 1]), chat, 'server')).toMatch(/runs this server/)
    expect(assistantRefusal(caller([1, 3]), chat, 'server')).toBeNull()
    for (const path of ['/api/ai/sql/check-api-key', '/api/platform/projects/x/notebooks', '/api/platform/project-api/x/project-copilot/sessions']) {
      expect(assistantRefusal(caller([2, 1]), path, 'server'), path).toBeNull()
    }
  })

  it('knows every route that asks a model', () => {
    const asks = routeFiles().filter((file) => /lib\/ai\/model|getModel|notebooks-ask|copilot\/chat/.test(readFileSync(file, 'utf8')) && !/settings\.ts$/.test(file))
    expect(asks.length).toBeGreaterThan(8)
    for (const file of asks) expect(assistantRefusal(caller([2, 1]), addressOf(file), 'server'), file).not.toBeNull()
  })
})
