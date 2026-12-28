// What Socket calls because a project says so goes to the internet only: a host's inner network belongs
// to its other customers too. The one place inside that these tests allow is called "localhost".
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { lookup } from 'node:dns/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { dirname, join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from './harness.mjs'

let socket, there, port, boss
const asked = []
before(async () => {
  there = createServer((request, reply) => {
    asked.push(request.url)
    const to = new URL(request.url, 'http://x').searchParams.get('to')
    return to ? reply.writeHead(302, { location: to }).end() : reply.writeHead(200, { 'content-type': 'application/json' }).end('{"inside":true}')
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  port = there.address().port
  socket = await start()
  boss = await socket.signIn()
})
after(() => {
  there?.close()
  socket?.stop()
})

/** Other ways to write this server's own address, and addresses that only mean something inside */
const inside = () => [
  `127.0.0.1:${port}`, `127.1:${port}`, `2130706433:${port}`, `0x7f000001:${port}`, `0177.0.0.1:${port}`, `0.0.0.0:${port}`, `[::1]:${port}`, `[::]:${port}`, `[::ffff:127.0.0.1]:${port}`, `[::ffff:7f00:1]:${port}`,
  `[0:0:0:0:0:ffff:7f00:0001]:${port}`, `[::127.0.0.1]:${port}`, `[64:ff9b::7f00:1]:${port}`, `[2002:7f00:1::]:${port}`, `localhost.:${port}`, `x@127.0.0.1:${port}`, `127.0.0.1:${port}\\@example.com`, `①②⑦.0.0.1:${port}`,
  '10.0.0.1', '172.16.0.1', '192.168.0.1', '100.64.0.1', '198.18.0.1', '[fe80::1]', '[fd00::1]', '[fec0::1]', '[ff02::1]', 'mysql', 'db.internal.',
]

const php = (code, ...given) => {
  const core = join(dirname(fileURLToPath(import.meta.url)), '../../vendor/autoload.php')
  const { stdout, stderr } = spawnSync('php', ['-r', `require $argv[1]; ${code}`, core, ...given], { encoding: 'utf8', env: { ...process.env, SOCKET_ALLOW_LOCAL_REQUESTS: `localhost:${port}` } })
  try {
    return JSON.parse(stdout)
  } catch {
    throw new Error(stdout + stderr)
  }
}
const phpAsync = async (code, ...given) => {
  const { spawn } = await import('node:child_process')
  const core = join(dirname(fileURLToPath(import.meta.url)), '../../vendor/autoload.php')
  const child = spawn('php', ['-r', `require $argv[1]; ${code}`, core, ...given], { env: { ...process.env, SOCKET_ALLOW_LOCAL_REQUESTS: `localhost:${port}` } })
  let text = ''
  for await (const part of child.stdout) text += part
  return JSON.parse(text)
}

describe('the guard', () => {
  test('knows which addresses anybody on the way could read', () => {
    const ask = (allowed, url, home = '') => php('Socket\\Core\\Support\\Outside::$allowed = json_decode($argv[2]); echo json_encode(Socket\\Core\\Support\\Outside::readable($argv[3], $argv[4]));', JSON.stringify(allowed), url, home)
    for (const url of ['http://example.com/x', 'HTTP://example.com', 'http://example.com:443/', 'http://localhost/x', 'http://8.8.8.8/']) assert.equal(ask([], url), true, url)
    for (const url of ['https://example.com/x', 'HTTPS://example.com', `http://localhost:${port}/x`]) assert.equal(ask([], url), false, url)
    assert.equal(ask(['http'], 'http://example.com/x'), false)
    assert.equal(ask(['http'], 'http://10.0.0.8/x'), false, 'inside addresses are closed elsewhere')
    assert.equal(ask([], 'http://my.example/functions/v1/x', 'http://my.example'), false, 'the project itself')
  })
  test('takes "http" for no place inside', () => {
    const said = php('Socket\\Core\\Support\\Outside::$allowed = ["http"]; echo json_encode(array_map(fn ($url) => Socket\\Core\\Support\\Outside::wrong($url, ""), ["http://10.0.0.8/x", "http://127.0.0.1/x"]));')
    for (const why of said) assert.match(why, /not on the internet/)
  })
  test('knows this server under every name', async () => {
    asked.length = 0
    const answers = await phpAsync('echo json_encode(array_map(fn ($url) => Socket\\Core\\Support\\Outside::request("GET", $url, [], null, 3000), array_slice($argv, 2)));', ...inside().map((host) => `http://${host}/x`))
    answers.forEach((answer, at) => assert.ok(answer.status === 0 && answer.error, `${inside()[at]} ${JSON.stringify(answer)}`))
    assert.deepEqual(asked, [])
  })

  test('checks each step of a redirect, and the port of an allowed place', async () => {
    asked.length = 0
    const hop = (to) => `http://localhost:${port}/hop?to=${encodeURIComponent(to)}`
    const urls = [hop(`http://127.0.0.1:${port}/secret`), hop(`//127.0.0.1:${port}/secret`), hop('file:///etc/passwd'), hop('gopher://127.0.0.1/x'), hop(hop(`http://[::1]:${port}/secret`)), `http://localhost:${port + 1}/x`, hop('/fine')]
    const answers = await phpAsync('echo json_encode(array_map(fn ($url) => Socket\\Core\\Support\\Outside::request("GET", $url, [], null, 3000), array_slice($argv, 2)));', ...urls)
    for (const at of [0, 1, 2, 3, 4, 5]) assert.equal(answers[at].status, 0, urls[at] + JSON.stringify(answers[at]))
    assert.equal(answers[6].status, 200)
    assert.ok(!asked.includes('/secret'))
  })

  test('connects to the address that was checked, whatever the name means by then', async () => {
    // The name has no address at all, so only the one that was handed over can have been used
    const [good, wrong] = await phpAsync('echo json_encode([Socket\\Core\\Support\\Net::request("GET", $argv[2], [], null, 3000, 1000, ["changes.example.test", "127.0.0.1"]), Socket\\Core\\Support\\Net::request("GET", $argv[2], [], null, 1000, 1000, ["changes.example.test", "127.0.0.9"])]);', `http://changes.example.test:${port}/pinned`)
    assert.equal(good.status, 200, JSON.stringify(good))
    assert.equal(wrong.status, 0)
  })

  test('reaches a page of the internet by its name', async (t) => {
    if (!(await lookup('example.com').then(() => true, () => false))) return t.skip('this machine cannot look up names of the internet')
    const [page] = await phpAsync('echo json_encode([array_diff_key(Socket\\Core\\Support\\Outside::request("GET", "https://example.com/", [], null, 15000), ["body" => 1])]);')
    assert.equal(page.status, 200, JSON.stringify(page))
  })

  test('takes addresses of the internet for what they are', () => {
    const open = php('echo json_encode(array_map(Socket\\Core\\Support\\Outside::open(...), array_slice($argv, 2)));', '93.184.215.14', '1.1.1.1', '2606:4700:4700::1111', '172.32.0.1', '100.128.0.1')
    assert.deepEqual(open, [true, true, true, true, true])
  })
})

const later = async (id) => {
  for (const until = Date.now() + 20_000; Date.now() < until; await new Promise((r) => setTimeout(r, 300))) {
    const { json } = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: `select status_code, error_msg, content from net._http_response where id = ${id}` } })
    if (json?.[0]) return json[0]
    await socket.send('POST', `/cron/${socket.config().cron_token}`)
  }
  throw new Error('No answer was written down')
}

test('webhooks and requests from SQL go outside, to an allowed place, or to the project itself', async () => {
  asked.length = 0
  const send = async (url) => {
    const { json, text } = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: `select net.http_post(url := '${url}', body := '{}'::jsonb) as id` } })
    assert.ok(json?.[0]?.id, text)
    return json[0].id
  }
  const ids = [await send(`http://127.0.0.1:${port}/hook`), await send(`http://[::ffff:127.0.0.1]:${port}/hook`), await send(`http://localhost:${port}/allowed`), await send(`${socket.url}/auth/v1/health`)]
  for (const id of ids.slice(0, 2)) assert.match((await later(id)).error_msg, /not on the internet/)
  assert.equal((await later(ids[2])).status_code, 200)
  assert.equal(Number((await later(ids[3])).status_code) > 0, true)
  assert.deepEqual(asked, ['/allowed'])
})

test('a sign-in hook and a sign-in provider go outside or to an allowed place', async () => {
  const save = (body) => boss.as('PATCH', '/api/platform/auth/default/config', { body })
  const user = await socket.user('one@example.com')
  const provider = { EXTERNAL_KEYCLOAK_ENABLED: true, EXTERNAL_KEYCLOAK_CLIENT_ID: 'a', EXTERNAL_KEYCLOAK_SECRET: 'b', DISABLE_SIGNUP: false, SITE_URL: 'https://app.example.com' }
  for (const [name, value] of [['HOOK_CUSTOM_ACCESS_TOKEN_URI', `http://127.0.0.1:${port}/token-hook`], ['HOOK_BEFORE_USER_CREATED_URI', 'http://192.168.0.7/x'], ['EXTERNAL_KEYCLOAK_URL', 'http://keycloak:8080/realm'], ['EXTERNAL_KEYCLOAK_URL', 'http://[::1]/realm']]) {
    const { status, text } = await save({ ...provider, [name]: value })
    assert.equal(status, 400, value)
    assert.match(text, /not on the internet.*socket:allow/)
  }
  assert.equal((await save({ ...provider, EXTERNAL_KEYCLOAK_URL: `http://localhost:${port}/realm` })).status, 200)
  const own = (more) => boss.as('POST', '/api/platform/auth/default/custom-providers', { body: { provider_type: 'oidc', identifier: 'custom:mine', name: 'Mine', client_id: 'a', client_secret: 'b', issuer: 'https://id.example.com', ...more } })
  const direct = (more) => socket.send('POST', '/auth/v1/admin/custom-providers', { headers: socket.service, body: { provider_type: 'oidc', identifier: 'custom:mine', name: 'Mine', client_id: 'a', client_secret: 'b', issuer: 'https://id.example.com', ...more } })
  for (const make of [own, direct]) for (const more of [{ issuer: 'https://10.1.2.3' }, { discovery_url: 'https://127.0.0.1/x' }, { jwks_uri: 'https://db/x' }]) assert.ok([400, 404].includes((await make(more)).status), JSON.stringify(more))
  const refused = await direct({ issuer: 'https://10.1.2.3' })
  assert.match(refused.text, /not on the internet/)

  // An older version took them as they were. They are still there after an update, and are not called.
  const path = join(socket.data, 'projects/default/settings.php')
  const [first, ...rest] = readFileSync(path, 'utf8').split('\n')
  const settings = JSON.parse(rest.join('\n'))
  Object.assign(settings.auth, { HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true, HOOK_CUSTOM_ACCESS_TOKEN_URI: `http://127.0.0.1:${port}/token-hook`, EXTERNAL_KEYCLOAK_URL: `http://127.0.0.1:${port}/realm` })
  writeFileSync(path, `${first}\n${JSON.stringify(settings)}`)
  asked.length = 0
  const { status, text } = await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email: user.email, password: user.password } })
  assert.equal(status, 500, text)
  const began = await socket.send('GET', '/auth/v1/authorize?provider=keycloak')
  assert.match(began.headers.get('location'), /127\.0\.0\.1.*realm/)
  const state = new URL(began.headers.get('location')).searchParams.get('state')
  await socket.send('GET', `/auth/v1/callback?code=good&state=${state}`)
  assert.deepEqual(asked, [])
  assert.equal((await save({ DISABLE_SIGNUP: true })).status, 200, 'other settings can still be saved')
})

test('a webhook to a place inside is refused when somebody makes it in the dashboard, and taken along from elsewhere', async () => {
  assert.equal((await socket.sql('create table public.things (id int primary key)')).status, 200)
  const hook = (name, url) => `create trigger "${name}" after insert on "public"."things" for each row execute function "supabase_functions"."http_request"('${url}', 'POST', '{}', '{}', '1000');`
  const make = (sql) => boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: sql } })
  const refused = await make(hook('one', 'http://10.0.0.8/x'))
  assert.equal(refused.status, 400)
  assert.match(refused.json.message, /not on the internet.*socket:allow/)
  assert.equal((await make(hook('two', 'https://example.com/x'))).status, 200)
  // A migration or a restore must not fail over it: the call is refused instead
  const taken = await socket.sql(hook('three', `http://127.0.0.1:${port}/from-a-trigger`))
  assert.equal(taken.status, 200, taken.text)
  asked.length = 0
  assert.equal((await make('insert into public.things values (1)')).status, 200)
  await socket.send('POST', `/cron/${socket.config().cron_token}`)
  const { json } = await make('select error_msg from net._http_response')
  assert.ok(json.some(({ error_msg }) => /127\.0\.0\.1.*not on the internet/.test(error_msg)), JSON.stringify(json))
  assert.deepEqual(asked, [])
})
