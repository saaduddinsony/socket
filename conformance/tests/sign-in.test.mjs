import crypto from 'node:crypto'
import { beforeAll, describe, expect, test } from 'vitest'

import { requires } from '../src/capabilities.mjs'
import { createUser, deleteUser } from '../src/clients.mjs'
import { anonKey, url } from '../src/env.mjs'

// "Sign in with Socket": an app such as Claude connects to a project's MCP address by
// sending a person to the dashboard to approve it, instead of being handed a key.
//
// The checks that need someone to approve use the dashboard login. Set
// SOCKET_DASHBOARD_USERNAME and SOCKET_DASHBOARD_PASSWORD to run them. Without them those
// checks are reported as not offered. Sign-in itself needs HTTPS (or localhost): an install
// reached over plain HTTP does not offer it, and says so by answering 404 here.

const origin = new URL(url).origin
const projectPath = new URL(url).pathname.replace(/\/+$/, '')
const mcpUrl = projectPath ? `${url}/mcp` : `${origin}/mcp`
const metadataUrl = `${origin}/.well-known/oauth-protected-resource${new URL(mcpUrl).pathname}`
const username = process.env.SOCKET_DASHBOARD_USERNAME || ''
const password = process.env.SOCKET_DASHBOARD_PASSWORD || ''
const CALLBACK = 'https://app.conformance.test/callback'

async function send(address, { method = 'GET', headers = {}, json, form } = {}) {
  const response = await fetch(address, {
    method,
    redirect: 'manual',
    headers: {
      ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...(form !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...headers,
    },
    body:
      json !== undefined
        ? JSON.stringify(json)
        : form !== undefined
          ? new URLSearchParams(form).toString()
          : undefined,
  })
  const text = await response.text()
  let body
  try {
    body = JSON.parse(text)
  } catch {
    body = undefined
  }
  return { status: response.status, headers: response.headers, body, text }
}

const mcp = (token, address = mcpUrl, message) =>
  send(address, {
    method: 'POST',
    headers: {
      Accept: 'application/json, text/event-stream',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    json: message ?? { jsonrpc: '2.0', id: 1, method: 'tools/list' },
  })

const pkce = () => {
  const verifier = crypto.randomBytes(32).toString('base64url')
  return { verifier, challenge: crypto.createHash('sha256').update(verifier).digest('base64url') }
}

let server // the sign-in addresses, from the install's own documents
let cookie // a dashboard session
let app // an app registered for this run

async function offered(context) {
  await requires(context, 'tools.mcp_sign_in')
  if (!server) context.skip('not offered: sign-in needs HTTPS or localhost')
}

async function signedIn(context) {
  await offered(context)
  if (!cookie) context.skip('not offered: SOCKET_DASHBOARD_USERNAME and _PASSWORD are not set')
}

const request = (challenge, extra = {}) => ({
  response_type: 'code',
  client_id: app.client_id,
  redirect_uri: CALLBACK,
  code_challenge: challenge,
  code_challenge_method: 'S256',
  state: 'conformance',
  resource: mcpUrl,
  ...extra,
})

const consentApi = `${origin}/api/self-hosted/oauth/authorize`

/** Approves as the dashboard login and returns what the app would receive. */
async function approve(extra = {}, { write = false } = {}) {
  const { verifier, challenge } = pkce()
  const answer = await send(consentApi, {
    method: 'POST',
    headers: { Cookie: cookie },
    json: { request: request(challenge, extra), decision: 'allow', write },
  })
  expect(answer.status, answer.text).toBe(200)
  const back = new URL(answer.body.redirect_to)
  return { verifier, back, code: back.searchParams.get('code') }
}

const trade = (code, verifier, extra = {}) =>
  send(server.token_endpoint, {
    method: 'POST',
    form: {
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: app.client_id,
      redirect_uri: CALLBACK,
      ...extra,
    },
  })

async function connect(extra, options) {
  const { code, verifier } = await approve(extra, options)
  const tokens = await trade(code, verifier)
  expect(tokens.status, tokens.text).toBe(200)
  return tokens.body
}

beforeAll(async () => {
  const metadata = await send(`${origin}/.well-known/oauth-authorization-server`)
  if (metadata.status !== 200) return
  server = metadata.body

  const registered = await send(server.registration_endpoint, {
    method: 'POST',
    json: { client_name: 'Conformance app', redirect_uris: [CALLBACK] },
  })
  app = registered.body

  if (username && password) {
    const login = await send(`${origin}/api/self-hosted/sign-in`, {
      method: 'POST',
      json: { username, password },
    })
    cookie = login.headers.getSetCookie?.()[0]?.split(';')[0]
  }
})

describe('Sign in with Socket: what an app is told', () => {
  test('the MCP address answers a caller without a key with 401 and says where to sign in', async (context) => {
    await offered(context)
    const answer = await mcp()
    expect(answer.status).toBe(401)
    const challenge = answer.headers.get('www-authenticate')
    expect(challenge).toContain(`resource_metadata="${metadataUrl}"`)
    expect(challenge).toContain('scope="database:read"')
  })

  test('the address with read_only=false tells the app to ask for writing too', async (context) => {
    await offered(context)
    const answer = await mcp(undefined, `${mcpUrl}?read_only=false`)
    expect(answer.headers.get('www-authenticate')).toContain('scope="database:read database:write"')
  })

  test('the document it points to names exactly this MCP address and this server', async (context) => {
    await offered(context)
    const answer = await send(metadataUrl)
    expect(answer.status).toBe(200)
    expect(answer.body.resource).toBe(mcpUrl)
    expect(answer.body.authorization_servers).toEqual([origin])
  })

  test('the server asks for PKCE with S256 and lets apps name themselves by an address', async (context) => {
    await offered(context)
    expect(server.issuer).toBe(origin)
    expect(server.code_challenge_methods_supported).toEqual(['S256'])
    expect(server.client_id_metadata_document_supported).toBe(true)
    expect(server.token_endpoint_auth_methods_supported).toContain('none')
    expect(server.grant_types_supported.sort()).toEqual(['authorization_code', 'refresh_token'])
  })

  test('an app cannot register a return address that is plain http or runs code', async (context) => {
    await offered(context)
    for (const uri of ['http://evil.conformance.test/cb', 'javascript:alert(1)']) {
      const answer = await send(server.registration_endpoint, {
        method: 'POST',
        json: { redirect_uris: [uri] },
      })
      expect(answer.status, uri).toBe(400)
    }
  })
})

describe('Sign in with Socket: only someone signed in to the dashboard can approve', () => {
  test('the consent step answers 401 without a dashboard session', async (context) => {
    await offered(context)
    const { challenge } = pkce()
    const asked = await send(`${consentApi}?${new URLSearchParams(request(challenge))}`)
    expect(asked.status).toBe(401)
    const decided = await send(consentApi, {
      method: 'POST',
      json: { request: request(challenge), decision: 'allow' },
    })
    expect(decided.status).toBe(401)
  })

  test('the keys of the project and the token of an app user do not open it', async (context) => {
    await offered(context)
    const user = await createUser()
    try {
      const { challenge } = pkce()
      for (const key of [anonKey, user.session.access_token]) {
        const answer = await send(consentApi, {
          method: 'POST',
          headers: { Authorization: `Bearer ${key}`, apikey: key },
          json: { request: request(challenge), decision: 'allow' },
        })
        expect(answer.status).toBe(401)
      }
      // And the token of an app user is no key for the MCP address either
      expect((await mcp(user.session.access_token)).status).toBe(401)
    } finally {
      await deleteUser(user.id)
    }
  })

  test('a browser page of another site cannot approve with the session', async (context) => {
    await signedIn(context)
    const { challenge } = pkce()
    const answer = await send(consentApi, {
      method: 'POST',
      headers: {
        Cookie: cookie,
        Origin: 'https://evil.conformance.test',
        'Sec-Fetch-Site': 'cross-site',
      },
      json: { request: request(challenge), decision: 'allow' },
    })
    expect(answer.status).toBe(403)
  })
})

describe('Sign in with Socket: a sign-in from start to end', () => {
  test('the consent step says which app asks, for which project, and where the answer goes', async (context) => {
    await signedIn(context)
    const { challenge } = pkce()
    const answer = await send(`${consentApi}?${new URLSearchParams(request(challenge))}`, {
      headers: { Cookie: cookie },
    })
    expect(answer.status, answer.text).toBe(200)
    expect(answer.body.app).toMatchObject({ name: 'Conformance app', kind: 'registered' })
    expect(answer.body.returnsTo).toBe('app.conformance.test')
    expect(answer.body.project.ref).toBeTruthy()
    expect(answer.body.asksToWrite).toBe(false)
  })

  test('a return address the app did not declare is refused, and nothing is sent to it', async (context) => {
    await signedIn(context)
    const { challenge } = pkce()
    for (const redirect_uri of [
      'https://evil.conformance.test/callback',
      `${CALLBACK}/extra`,
      'https://app.conformance.test.evil.test/callback',
    ]) {
      const answer = await send(consentApi, {
        method: 'POST',
        headers: { Cookie: cookie },
        json: { request: request(challenge, { redirect_uri }), decision: 'allow' },
      })
      expect(answer.status, redirect_uri).toBe(400)
      expect(answer.body.redirect_to).toBeUndefined()
    }
  })

  test('a sign-in without PKCE, or for an address of another server, is refused', async (context) => {
    await signedIn(context)
    const { challenge } = pkce()
    for (const change of [
      { code_challenge_method: 'plain' },
      { code_challenge: '' },
      { resource: 'https://other.conformance.test/mcp' },
      { resource: `${origin}/projects/no-such-project/mcp` },
      { client_id: 'sock_00000000000000000000000000000000' },
    ]) {
      const answer = await send(consentApi, {
        method: 'POST',
        headers: { Cookie: cookie },
        json: { request: request(challenge, change), decision: 'allow' },
      })
      expect(answer.status, JSON.stringify(change)).toBe(400)
    }
  })

  test('saying no sends the app nothing but that', async (context) => {
    await signedIn(context)
    const { challenge } = pkce()
    const answer = await send(consentApi, {
      method: 'POST',
      headers: { Cookie: cookie },
      json: { request: request(challenge), decision: 'deny' },
    })
    const back = new URL(answer.body.redirect_to)
    expect(back.origin + back.pathname).toBe(CALLBACK)
    expect(back.searchParams.get('error')).toBe('access_denied')
    expect(back.searchParams.get('code')).toBeNull()
  })

  test('approving gives the app a code, and the code gives it tokens that open the MCP address', async (context) => {
    await signedIn(context)
    const { code, verifier, back } = await approve()
    expect(back.origin + back.pathname).toBe(CALLBACK)
    expect(back.searchParams.get('state')).toBe('conformance')
    expect(back.searchParams.get('iss')).toBe(origin)

    const tokens = await trade(code, verifier)
    expect(tokens.status, tokens.text).toBe(200)
    expect(tokens.headers.get('cache-control')).toContain('no-store')
    expect(tokens.body).toMatchObject({ token_type: 'Bearer', scope: 'database:read' })
    expect(tokens.body.expires_in).toBeLessThanOrEqual(3600)
    expect(tokens.body.refresh_token).toBeTruthy()

    const tools = await mcp(tokens.body.access_token)
    expect(tools.status, tools.text).toBe(200)
    expect(tools.body.result.tools.length).toBeGreaterThan(0)
  })

  test('a connection reads only, even at the address that asks to write', async (context) => {
    await signedIn(context)
    const tokens = await connect()
    const answer = await mcp(tokens.access_token, `${mcpUrl}?read_only=false`, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'execute_sql',
        arguments: { query: 'create table public.conf_sign_in_must_not_exist (id int)' },
      },
    })
    expect(answer.status).toBe(200)
    expect(JSON.stringify(answer.body)).toMatch(/read-only|read only|permission denied/i)
  })

  test('writing is given only when the app asked for it and the person allowed it', async (context) => {
    await signedIn(context)
    // Asked, but the person left "Read only" selected
    const asked = await connect({ scope: 'database:read database:write' })
    expect(asked.scope).toBe('database:read')
    // Allowed, but the app never asked
    const allowed = await connect({}, { write: true })
    expect(allowed.scope).toBe('database:read')
    // Both
    const both = await connect({ scope: 'database:read database:write' }, { write: true })
    expect(both.scope).toBe('database:read database:write')
  })

  test('a code works once: a second use ends the connection it made', async (context) => {
    await signedIn(context)
    const { code, verifier } = await approve()
    const first = await trade(code, verifier)
    expect(first.status).toBe(200)
    const second = await trade(code, verifier)
    expect(second.status).toBe(400)
    expect(second.body.error).toBe('invalid_grant')
    expect((await mcp(first.body.access_token)).status).toBe(401)
  })

  test('a code is useless without the secret of the app that started the sign-in', async (context) => {
    await signedIn(context)
    const { code } = await approve()
    const stolen = await trade(code, pkce().verifier)
    expect(stolen.status).toBe(400)
    expect(stolen.body.error).toBe('invalid_grant')
  })

  test('a refresh token is replaced on every use, and the old one stops working', async (context) => {
    await signedIn(context)
    const tokens = await connect()
    const refresh = (refresh_token) =>
      send(server.token_endpoint, {
        method: 'POST',
        form: { grant_type: 'refresh_token', refresh_token, client_id: app.client_id },
      })
    const next = await refresh(tokens.refresh_token)
    expect(next.status, next.text).toBe(200)
    expect(next.body.refresh_token).not.toBe(tokens.refresh_token)
    expect((await mcp(next.body.access_token)).status).toBe(200)
    const again = await refresh(tokens.refresh_token)
    expect(again.status).toBe(400)
    expect(again.body.error).toBe('invalid_grant')
  })

  test('the token of a sign-in is no access token for the management API', async (context) => {
    await signedIn(context)
    const tokens = await connect()
    const answer = await send(`${origin}/v1/projects`, {
      headers: { Authorization: `Bearer ${tokens.access_token}` },
    })
    expect(answer.status).toBe(401)
  })

  test('the dashboard lists the connection, and ending it there stops the app at once', async (context) => {
    await signedIn(context)
    const tokens = await connect()
    const list = await send(`${origin}/api/self-hosted/oauth/connections`, {
      headers: { Cookie: cookie },
    })
    expect(list.status).toBe(200)
    const mine = list.body.find((row) => row.app_name === 'Conformance app')
    expect(mine).toMatchObject({ access: 'read', app_kind: 'registered' })
    expect(JSON.stringify(list.body)).not.toContain(tokens.access_token)

    for (const row of list.body.filter((entry) => entry.app_name === 'Conformance app')) {
      const ended = await send(`${origin}/api/self-hosted/oauth/connections?id=${row.id}`, {
        method: 'DELETE',
        headers: { Cookie: cookie },
      })
      expect(ended.status).toBe(200)
    }
    expect((await mcp(tokens.access_token)).status).toBe(401)
    const refreshed = await send(server.token_endpoint, {
      method: 'POST',
      form: {
        grant_type: 'refresh_token',
        refresh_token: tokens.refresh_token,
        client_id: app.client_id,
      },
    })
    expect(refreshed.body.error).toBe('invalid_grant')
  })

  test('the list of connections is not readable without the dashboard login', async (context) => {
    await offered(context)
    expect((await send(`${origin}/api/self-hosted/oauth/connections`)).status).toBe(401)
  })
})
