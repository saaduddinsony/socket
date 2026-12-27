import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { createUser, deleteUser } from '../src/clients.mjs'
import { anonKey, serviceKey, url } from '../src/env.mjs'

// The AI routes belong to the dashboard and to your own server code. They take
// the service key only: a visitor's key or a signed-in user's token is refused.
// An edition without the AI service answers 404, which is a refusal too.

// Where Socket lies, which on shared hosting may be a folder of a website, and the project after it
const [, origin, projectPath] = /^(.*?)(\/projects\/[^/]+)?$/.exec(url.replace(/\/+$/, ''))

const ROUTES = [
  '/api/sources',
  '/api/knowledge-bases',
  '/api/agents',
  '/api/context-handlers',
  '/api/ai-provider-keys',
  '/api/sessions',
  '/api/workflows',
  '/api/copilot/sessions',
  '/api/tools',
  '/api/orchestrations',
  '/api/settings',
  '/api/config',
  '/api/observability/health',
  '/api/database/tables',
  '/api/database/tables/conformance_refused',
  '/api/internal/mau-count',
]
const REFUSED = [401, 403, 404]

async function status(base, path, { key, token, method = 'GET', body } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(key ? { apikey: key, Authorization: `Bearer ${token ?? key}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  await response.arrayBuffer()
  return response.status
}

describe('ai: only the service key reaches the AI routes', () => {
  let user

  beforeAll(async () => {
    user = await createUser('ai')
  })
  afterAll(async () => {
    await deleteUser(user?.id)
  })

  // The routes sit at the root of the server; a project with its own address is tried there too.
  const bases = projectPath ? [origin, url] : [origin]

  test.each(ROUTES)('%s refuses a signed-in user', async (route) => {
    for (const base of bases) {
      const token = user.session.access_token
      expect(REFUSED, `${base}${route}`).toContain(await status(base, route, { key: anonKey, token }))
      expect(REFUSED, `${base}${route} (token as key)`).toContain(
        await status(base, route, { key: token, token })
      )
    }
  })

  test.each(ROUTES)('%s refuses the anon key and a request without a key', async (route) => {
    for (const base of bases) {
      expect(REFUSED, `${base}${route}`).toContain(await status(base, route, { key: anonKey }))
      expect(REFUSED, `${base}${route} (no key)`).toContain(await status(base, route))
    }
  })

  test('a signed-in user cannot write, run an agent or open a stream', async () => {
    const token = user.session.access_token
    const agent = '00000000-0000-4000-8000-000000000000'
    for (const [method, route, body] of [
      ['POST', '/api/agents', { name: 'conformance-refused' }],
      ['POST', `/api/agents/${agent}/run`, { message: 'hello' }],
      ['POST', `/api/agents/${agent}/run/stream`, { message: 'hello' }],
      ['POST', `/api/agents/${agent}/tools`, { tool_type: 'builtin', tool_name: 'database_query' }],
      ['POST', '/api/ai-provider-keys', { provider: 'openai', api_key: 'not-a-key' }],
      ['PUT', '/api/settings', {}],
      ['POST', '/api/database/tables/conformance_refused', { id: 1 }],
      ['PATCH', '/api/database/tables/conformance_refused/1', { id: 1 }],
      ['DELETE', '/api/database/tables/conformance_refused/1'],
    ]) {
      for (const base of bases) {
        expect(REFUSED, `${method} ${base}${route}`).toContain(
          await status(base, route, { key: anonKey, token, method, body })
        )
      }
    }
  })

  test('the service key is let through where the AI service runs', async (context) => {
    if (projectPath) context.skip('not offered: ai (the AI service belongs to the default project)')
    const answer = await status(origin, '/api/agents', { key: serviceKey })
    if (answer === 404 || answer === 503) context.skip('not offered: ai')
    expect(answer).toBe(200)
  })
})
