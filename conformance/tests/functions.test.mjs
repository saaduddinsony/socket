import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { offers, requires } from '../src/capabilities.mjs'
import { anonClient, call, createUser, deleteUser, serviceClient } from '../src/clients.mjs'
import { anonKey, serviceKey, url } from '../src/env.mjs'

const FEATURE = 'functions.typescript'
const admin = (path, options = {}) =>
  call(`/socket/v1/admin/functions${path}`, { key: serviceKey, ...options })

const deploy = (slug, code, extra = {}) =>
  admin(`/${slug}`, { method: 'PUT', body: { files: { 'index.ts': code }, ...extra } })

/** A deployed function answers within a few seconds: wait until `check` is satisfied */
async function eventually(run, check, { tries = 40, pause = 500 } = {}) {
  let last
  for (let attempt = 0; attempt < tries; attempt += 1) {
    last = await run()
    if (check(last)) return last
    await new Promise((resolve) => setTimeout(resolve, pause))
  }
  return last
}

const ECHO = `Deno.serve(async (req) => {
  const body = await req.json().catch(() => null)
  return Response.json({
    method: req.method,
    path: new URL(req.url).pathname,
    body,
    authorization: req.headers.get('authorization') ? 'sent' : 'missing',
    custom: req.headers.get('x-conf'),
  })
})`

const ENV = `Deno.serve(async () => {
  const env = Deno.env.toObject()
  const rest = await fetch(env.SUPABASE_URL + '/rest/v1/conf_books?select=id&limit=1', { headers: { apikey: env.SUPABASE_ANON_KEY } })
  return Response.json({
    names: Object.keys(env).sort(),
    secret: env.CONF_SECRET ?? null,
    hasUrl: typeof env.SUPABASE_URL === 'string',
    anonMatches: env.SUPABASE_ANON_KEY === ${JSON.stringify(anonKey)},
    restStatus: rest.status,
  })
})`

const SLUGS = ['conf-echo', 'conf-public', 'conf-env', 'conf-fail', 'conf-version', 'conf-gone']

describe('functions', () => {
  let user

  beforeAll(async () => {
    if (!(await offers(FEATURE))) return
    user = await createUser('functions')
    await deploy('conf-echo', ECHO)
    await deploy('conf-public', ECHO, { verify_jwt: false })
    await deploy('conf-env', ENV)
    await deploy(
      'conf-fail',
      `Deno.serve(() => Response.json({ reason: 'teapot' }, { status: 418 }))`
    )
    // Every other test relies on the service having loaded them
    await eventually(
      () => call('/functions/v1/conf-fail', { method: 'POST' }),
      (answer) => answer.status === 418
    )
  })

  afterAll(async () => {
    if (!(await offers(FEATURE))) return
    for (const slug of SLUGS) await admin(`/${slug}`, { method: 'DELETE' })
    await admin('/secrets', { method: 'DELETE', body: { names: ['CONF_SECRET'] } })
    await deleteUser(user?.id)
  })

  test('functions.invoke sends a JSON body and reads a JSON answer', async (context) => {
    await requires(context, FEATURE)
    const { data, error } = await anonClient().functions.invoke('conf-echo', {
      body: { hello: 'world' },
    })
    expect(error).toBeNull()
    expect(data).toMatchObject({ method: 'POST', body: { hello: 'world' }, authorization: 'sent' })
  })

  test('functions.invoke passes the method and custom headers', async (context) => {
    await requires(context, FEATURE)
    const { data, error } = await anonClient().functions.invoke('conf-echo', {
      method: 'GET',
      headers: { 'x-conf': 'yes' },
    })
    expect(error).toBeNull()
    expect(data).toMatchObject({ method: 'GET', custom: 'yes' })
  })

  test('a signed-in user calls a function with their own token', async (context) => {
    await requires(context, FEATURE)
    const { data, error } = await user.client.functions.invoke('conf-echo', { body: {} })
    expect(error).toBeNull()
    expect(data.authorization).toBe('sent')
  })

  test('the path after the name reaches the function', async (context) => {
    await requires(context, FEATURE)
    const answer = await call('/functions/v1/conf-echo/orders/7?x=1', { method: 'POST', body: {} })
    expect(answer.status).toBe(200)
    expect(answer.json.path).toMatch(/\/orders\/7$/)
  })

  test('a status other than 2xx comes back as FunctionsHttpError with the answer', async (context) => {
    await requires(context, FEATURE)
    const { data, error } = await anonClient().functions.invoke('conf-fail')
    expect(data).toBeNull()
    expect(error?.name).toBe('FunctionsHttpError')
    expect(error.context.status).toBe(418)
    expect(await error.context.json()).toEqual({ reason: 'teapot' })
  })

  test('a function that requires a token refuses a call without one', async (context) => {
    await requires(context, FEATURE)
    const answer = await call('/functions/v1/conf-echo', { key: null, method: 'POST', body: {} })
    expect(answer.status).toBe(401)
  })

  test('a function that requires a token refuses a token of another signer', async (context) => {
    await requires(context, FEATURE)
    const part = (value) => Buffer.from(JSON.stringify(value)).toString('base64url')
    const forged = `${part({ alg: 'HS256', typ: 'JWT' })}.${part({ role: 'service_role' })}.AAAA`
    const unsigned = `${part({ alg: 'none' })}.${part({ role: 'service_role' })}.`
    for (const token of [forged, unsigned]) {
      const response = await fetch(`${url}/functions/v1/conf-echo`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}` },
      })
      expect(response.status).toBe(401)
    }
  })

  test('a public function answers without any key', async (context) => {
    await requires(context, FEATURE)
    const answer = await call('/functions/v1/conf-public', {
      key: null,
      method: 'POST',
      body: { a: 1 },
    })
    expect(answer.status).toBe(200)
    expect(answer.json).toMatchObject({ body: { a: 1 }, authorization: 'missing' })
  })

  test('a browser from another address may call a function that allows it', async (context) => {
    await requires(context, FEATURE)
    await deploy(
      'conf-version',
      `const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type' }
       Deno.serve((req) => req.method === 'OPTIONS' ? new Response('ok', { headers: cors }) : Response.json({ v: 0 }, { headers: cors }))`
    )
    const preflight = await eventually(
      () =>
        fetch(`${url}/functions/v1/conf-version`, {
          method: 'OPTIONS',
          headers: {
            Origin: 'https://app.example',
            'Access-Control-Request-Method': 'POST',
            'Access-Control-Request-Headers': 'authorization, content-type',
          },
        }),
      (response) => response.status === 200
    )
    expect(preflight.headers.get('access-control-allow-origin')).toBe('*')
    expect(preflight.headers.get('access-control-allow-headers')).toMatch(/authorization/)
  })

  test('an unknown function answers 404', async (context) => {
    await requires(context, FEATURE)
    const { error } = await anonClient().functions.invoke('conf-does-not-exist')
    expect(error?.context?.status).toBe(404)
  })

  test('a function reads the project address and keys, and reaches the Data API', async (context) => {
    await requires(context, FEATURE)
    const { data, error } = await anonClient().functions.invoke('conf-env')
    expect(error).toBeNull()
    expect(data).toMatchObject({ hasUrl: true, anonMatches: true, restStatus: 200 })
    expect(data.names).toEqual(
      expect.arrayContaining(['SUPABASE_URL', 'SUPABASE_ANON_KEY', 'SUPABASE_SERVICE_ROLE_KEY'])
    )
  })

  test('a function sees nothing of the server it runs on', async (context) => {
    await requires(context, FEATURE)
    const { data } = await anonClient().functions.invoke('conf-env')
    const leaked = data.names.filter((name) =>
      /JWT|PASSWORD|POSTGRES|DASHBOARD|SECRET_KEY_BASE|DB_URL/i.test(name)
    )
    expect(leaked).toEqual([])
  })

  test('a secret reaches running functions and its value is never read back', async (context) => {
    await requires(context, FEATURE)
    await requires(context, 'functions.secrets')
    const set = await admin('/secrets', {
      method: 'POST',
      body: { secrets: [{ name: 'CONF_SECRET', value: 'hunter2' }] },
    })
    expect(set.status).toBe(200)
    expect(JSON.stringify(set.json)).not.toContain('hunter2')
    expect(set.json.secrets.map((secret) => secret.name)).toContain('CONF_SECRET')

    const seen = await eventually(
      () => anonClient().functions.invoke('conf-env'),
      ({ data }) => data?.secret === 'hunter2'
    )
    expect(seen.data.secret).toBe('hunter2')

    const list = await admin('/secrets')
    expect(JSON.stringify(list.json)).not.toContain('hunter2')
  })

  test('a secret cannot take a name the service sets', async (context) => {
    await requires(context, 'functions.secrets')
    const answer = await admin('/secrets', {
      method: 'POST',
      body: { secrets: [{ name: 'SUPABASE_URL', value: 'http://elsewhere' }] },
    })
    expect(answer.status).toBe(400)
  })

  test('deploying again replaces the running code', async (context) => {
    await requires(context, FEATURE)
    await deploy('conf-version', `Deno.serve(() => Response.json({ v: 1 }))`)
    const first = await eventually(
      () => anonClient().functions.invoke('conf-version'),
      ({ data }) => data?.v === 1
    )
    expect(first.data).toEqual({ v: 1 })

    const second = await deploy('conf-version', `Deno.serve(() => Response.json({ v: 2 }))`)
    expect(second.json.version).toBeGreaterThan(1)
    const after = await eventually(
      () => anonClient().functions.invoke('conf-version'),
      ({ data }) => data?.v === 2
    )
    expect(after.data).toEqual({ v: 2 })
  })

  test('a function made of several files imports its own modules', async (context) => {
    await requires(context, FEATURE)
    await admin('/conf-version', {
      method: 'PUT',
      body: {
        files: {
          'index.ts': `import { double } from './lib/math.ts'\nDeno.serve(() => Response.json({ v: double(21) }))`,
          'lib/math.ts': `export const double = (n: number) => n * 2`,
        },
      },
    })
    const answer = await eventually(
      () => anonClient().functions.invoke('conf-version'),
      ({ data }) => data?.v === 42
    )
    expect(answer.data).toEqual({ v: 42 })
  })

  test('a deleted function stops answering', async (context) => {
    await requires(context, FEATURE)
    await deploy('conf-gone', `Deno.serve(() => new Response('here'))`, { verify_jwt: false })
    await eventually(
      () => call('/functions/v1/conf-gone', { key: null }),
      (answer) => answer.status === 200
    )
    expect((await admin('/conf-gone', { method: 'DELETE' })).status).toBe(200)
    const gone = await eventually(
      () => call('/functions/v1/conf-gone', { key: null }),
      (answer) => answer.status === 404
    )
    expect(gone.status).toBe(404)
  })

  test('the admin API lists functions without their files', async (context) => {
    await requires(context, FEATURE)
    const { status, json } = await admin('')
    expect(status).toBe(200)
    const echo = json.functions.find((fn) => fn.slug === 'conf-echo')
    expect(echo).toMatchObject({ verify_jwt: true, entrypoint: 'index.ts', file_count: 1 })
    expect(echo.files).toBeUndefined()
  })

  test('the admin API for functions needs the service key', async (context) => {
    await requires(context, FEATURE)
    expect((await call('/socket/v1/admin/functions')).status).toBe(403)
    expect((await call('/socket/v1/admin/functions/runtime')).status).toBe(403)
    expect((await call('/socket/v1/admin/functions/secrets')).status).toBe(403)
    expect((await call('/socket/v1/admin/functions', { key: null })).status).toBe(401)
    const write = await call('/socket/v1/admin/functions/conf-echo', {
      method: 'PUT',
      body: { files: { 'index.ts': '' } },
      token: user.session.access_token,
    })
    expect(write.status).toBe(403)
  })

  test('the admin API refuses names and paths that are not safe', async (context) => {
    await requires(context, FEATURE)
    expect((await deploy('secrets-x', 'x', { entrypoint: '../index.ts' })).status).toBe(400)
    const escape = await admin('/conf-escape', {
      method: 'PUT',
      body: { files: { 'index.ts': 'x', '../../etc/x.ts': 'y' } },
    })
    expect(escape.status).toBe(400)
    const reserved = await admin('', {
      method: 'POST',
      body: { slug: 'new', files: { 'index.ts': 'x' } },
    })
    expect(reserved.status).toBe(400)
  })
})
