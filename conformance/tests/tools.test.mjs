import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { requires } from '../src/capabilities.mjs'
import { createUser, deleteUser } from '../src/clients.mjs'
import { anonKey, serviceKey, url } from '../src/env.mjs'

// The management API (what the Supabase CLI talks to) and the MCP server (what AI coding
// tools talk to). Both are for the people who run the install, never for its visitors:
// they take an access token made in the dashboard, and the keys an app ships are refused.
//
// Set SOCKET_ACCESS_TOKEN to a read-only token for all projects to also check what a
// token gets. Without it those checks are reported as not offered.

// Where Socket lies, which on shared hosting may be a folder of a website, and the project after it
const [, origin, projectPath] = /^(.*?)(\/projects\/[^/]+)?$/.exec(url.replace(/\/+$/, ''))
const projectRef = projectPath ? projectPath.split('/').pop() : 'default'
const mcpUrl = projectPath ? `${url}/mcp` : `${origin}/mcp`
const accessToken = process.env.SOCKET_ACCESS_TOKEN || ''

async function management(path, { token, method = 'GET', body } = {}) {
  const response = await fetch(`${origin}/v1${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}`, apikey: token } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text }
}

async function mcp(address, { token, message } = {}) {
  const response = await fetch(address, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(message ?? { jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  const text = await response.text()
  let json
  try {
    json = JSON.parse(text)
  } catch {
    json = undefined
  }
  return { status: response.status, json, text }
}

const sql = (query) => ({
  jsonrpc: '2.0',
  id: 1,
  method: 'tools/call',
  params: { name: 'execute_sql', arguments: { query } },
})

const ROUTES = [
  ['GET', '/projects'],
  ['GET', '/organizations'],
  ['GET', `/projects/${projectRef}`],
  ['GET', `/projects/${projectRef}/api-keys`],
  ['GET', `/projects/${projectRef}/types/typescript`],
  ['POST', `/projects/${projectRef}/database/query`, { query: 'select 1' }],
  ['POST', `/projects/${projectRef}/database/migrations`, { query: 'select 1' }],
  ['POST', `/projects/${projectRef}/cli/login-role`, { read_only: false }],
  ['GET', '/no/such/route'],
]

describe('tools: the management API takes access tokens only', () => {
  let user

  beforeAll(async () => {
    user = await createUser('tools')
  })
  afterAll(async () => {
    await deleteUser(user?.id)
  })

  test.each(ROUTES)('%s /v1%s refuses the keys an app has', async (method, path, body) => {
    const tokens = {
      'no key': undefined,
      'the anon key': anonKey,
      'the service key': serviceKey,
      "a signed-in user's token": user.session.access_token,
      'a made-up token': `sbp_${'0'.repeat(40)}`,
    }
    for (const [who, token] of Object.entries(tokens)) {
      const answer = await management(path, { token, method, body })
      // An install without the management API answers 401 or 404 here, which is a refusal too
      expect([401, 404], `${method} /v1${path} with ${who}`).toContain(answer.status)
      expect(answer.text, `${method} /v1${path} with ${who}`).not.toContain(serviceKey)
    }
  })

  test('the CLI profile names the server and holds no secret', async (context) => {
    await requires(context, 'tools.supabase_cli')
    const answer = await management('/cli/profile.yaml')
    expect(answer.status).toBe(200)
    expect(answer.text).toMatch(/^api_url: https?:\/\/\S+$/m)
    expect(answer.text).toMatch(/^project_host: \S+$/m)
    expect(answer.text).not.toContain(anonKey)
    expect(answer.text).not.toContain(serviceKey)
  })

  test('a token lists projects under IDs the Supabase CLI accepts', async (context) => {
    await requires(context, 'tools.supabase_cli')
    if (!accessToken) context.skip('not offered: SOCKET_ACCESS_TOKEN is not set')
    const answer = await management('/projects', { token: accessToken })
    expect(answer.status).toBe(200)
    expect(answer.json.length).toBeGreaterThan(0)
    for (const project of answer.json) expect(project.ref).toMatch(/^[a-z]{20}$/)
    // The list names a project by the ID that never changes, not by the one in its address
    const own = await management(`/projects/${projectRef}`, { token: accessToken })
    expect(answer.json.map((project) => project.socket_ref)).toContain(own.json.socket_ref)
  })

  test('a read-only token reads, and is refused what changes the database', async (context) => {
    await requires(context, 'tools.supabase_cli')
    if (!accessToken) context.skip('not offered: SOCKET_ACCESS_TOKEN is not set')
    const base = `/projects/${projectRef}`

    const types = await management(`${base}/types/typescript`, { token: accessToken })
    expect(types.status).toBe(200)
    expect(types.json.types).toContain('export type Database')

    const read = await management(`${base}/database/query`, {
      token: accessToken,
      method: 'POST',
      body: { query: 'select 1 as one' },
    })
    expect(read.status).toBe(201)
    expect(read.json).toEqual([{ one: 1 }])

    const write = await management(`${base}/database/query`, {
      token: accessToken,
      method: 'POST',
      body: { query: 'create table public.conf_tools_refused (id int)' },
    })
    expect(write.status).toBe(400)

    const login = await management(`${base}/cli/login-role`, {
      token: accessToken,
      method: 'POST',
      body: { read_only: false },
    })
    expect(login.status).toBe(403)

    const migration = await management(`${base}/database/migrations`, {
      token: accessToken,
      method: 'POST',
      body: { query: 'select 1' },
    })
    expect(migration.status).toBe(403)

    const keys = await management(`${base}/api-keys`, { token: accessToken })
    expect(keys.status).toBe(200)
    expect(keys.json.map((key) => key.name)).toEqual(['anon'])
    expect(keys.text).not.toContain(serviceKey)
  })

  test('what the API does not offer says so instead of pretending', async (context) => {
    await requires(context, 'tools.supabase_cli')
    if (!accessToken) context.skip('not offered: SOCKET_ACCESS_TOKEN is not set')
    const answer = await management(`/projects/${projectRef}/conf-nothing-like-this`, {
      token: accessToken,
    })
    expect(answer.status).toBe(501)
    expect(answer.json.message).toBeTruthy()
  })
})

describe('tools: the MCP server for AI coding tools', () => {
  let user

  beforeAll(async () => {
    user = await createUser('mcp')
  })
  afterAll(async () => {
    await deleteUser(user?.id)
  })

  test('refuses a visitor, the anon key and a signed-in user', async () => {
    for (const token of [undefined, anonKey, user.session.access_token, `sbp_${'0'.repeat(40)}`]) {
      const answer = await mcp(mcpUrl, { token })
      expect([401, 404]).toContain(answer.status)
    }
  })

  test('only reads unless the address says otherwise', async (context) => {
    await requires(context, 'tools.mcp')
    const table = `conf_mcp_${Date.now()}`
    const refused = await mcp(mcpUrl, {
      token: serviceKey,
      message: sql(`create table public.${table} (id int)`),
    })
    expect(refused.status).toBe(200)
    expect(refused.json.result.isError).toBe(true)

    const allowed = await mcp(`${mcpUrl}?read_only=false`, {
      token: serviceKey,
      message: sql(
        `create table public.${table} (id int); drop table public.${table}; select 1 as one`
      ),
    })
    expect(allowed.status).toBe(200)
    expect(allowed.json.result.isError).not.toBe(true)
  })

  test('works on the project in the address, not on another one', async (context) => {
    await requires(context, 'tools.mcp')
    const answer = await mcp(mcpUrl, {
      token: serviceKey,
      message: {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'get_project_url', arguments: {} },
      },
    })
    expect(answer.status).toBe(200)
    expect(answer.text).toContain(projectPath || new URL(url).host)

    // The key of this project opens no other project's MCP server
    const other = await mcp(`${origin}/projects/zzzzzzzzzzzzzzzzzzzz/mcp`, { token: serviceKey })
    expect([401, 404]).toContain(other.status)
  })

  test('a read-only token cannot be talked into writing', async (context) => {
    await requires(context, 'tools.mcp')
    if (!accessToken) context.skip('not offered: SOCKET_ACCESS_TOKEN is not set')
    const asked = await mcp(`${mcpUrl}?read_only=false`, { token: accessToken })
    expect(asked.status).toBe(403)

    const tried = await mcp(mcpUrl, {
      token: accessToken,
      message: sql('create table public.conf_mcp_refused (id int)'),
    })
    expect(tried.status).toBe(200)
    expect(tried.json.result.isError).toBe(true)
  })
})
