// Sending a project's address and keys to an app on Vercel, against a stand-in for Vercel
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

const token = 'a_token_that_reaches_vercel'
const at = '/api/platform/projects/default/integrations/vercel'
const site = 'https://app.example.com'
let socket, boss, there, envs = [], count = 0, seen = [], fail = null

const answer = (method, url, body) => {
  if (url.pathname === '/v2/teams') return [200, { teams: [{ id: 'team_1', name: 'The team', slug: 'the-team' }] }]
  if (url.pathname === '/v2/user') return [403, { error: { message: 'Not for this token' } }]
  if (url.searchParams.get('teamId') !== 'team_1') return [404, { error: { message: 'Project not found' } }]
  if (url.pathname === '/v9/projects') return [200, { projects: [{ id: 'prj_1', name: 'shop', framework: 'nextjs', secretThing: 1 }] }]
  if (url.pathname === '/v9/projects/prj_1') return [200, { id: 'prj_1', name: 'shop' }]
  if (url.pathname === '/v9/projects/prj_1/env' && method === 'GET') return [200, { envs: envs.map(({ value, ...one }) => one) }]
  if (url.pathname === '/v10/projects/prj_1/env') {
    assert.equal(url.searchParams.get('upsert'), 'true')
    const created = []
    for (const one of body) {
      if (fail === one.key) return [201, { created, failed: [{ error: { message: 'Too long' } }] }]
      const old = envs.find((env) => env.key === one.key && !env.gitBranch)
      if (old) Object.assign(old, one)
      else envs.push({ id: `env_${++count}`, ...one })
      created.push(envs.find((env) => env.key === one.key && !env.gitBranch))
    }
    return [201, { created, failed: [] }]
  }
  const id = /^\/v9\/projects\/prj_1\/env\/(.+)$/.exec(url.pathname)?.[1]
  if (id && method === 'DELETE') {
    const found = envs.some((env) => env.id === id)
    envs = envs.filter((env) => env.id !== id)
    return found ? [200, {}] : [404, { error: { message: 'Gone' } }]
  }
  return [404, { error: { message: 'Not found' } }]
}
const send = (body, status = 200) => boss.as('POST', at, { body }).then((reply) => (assert.equal(reply.status, status, reply.text), reply.json))
const look = async () => (await boss.as('GET', at)).json
const value = (key) => envs.find((env) => env.key === key && !env.gitBranch)?.value

before(async () => {
  there = createServer(async (request, reply) => {
    let text = ''
    for await (const part of request) text += part
    seen.push(`${request.method} ${request.url}`)
    const [status, body] = request.headers.authorization === `Bearer ${token}` ? answer(request.method, new URL(request.url, 'http://x'), text && JSON.parse(text)) : [403, { error: { message: 'Not authorized' } }]
    reply.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body))
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  process.env.SOCKET_VERCEL_URL = `http://localhost:${there.address().port}`
  socket = await start()
  boss = await socket.signIn()
})
after(() => {
  there.close()
  socket.stop()
})

test('a token is checked before it is kept', async () => {
  const first = await look()
  assert.deepEqual([first.connected, first.link], [false, null])
  assert.match(first.problem, /cannot reach 127\.0\.0\.1/)
  for (const wrong of [undefined, 'short', `${token}\r\nx: y`, [token]]) await send({ action: 'connect', token: wrong }, 400)
  assert.equal(seen.length, 0)
  assert.match((await send({ action: 'teams', token: 'another_token_of_nobody' }, 400)).message, /refused the access token/)
  assert.deepEqual(await send({ action: 'teams', token }), [{ id: 'team_1', name: 'The team', slug: 'the-team' }])
  assert.match((await send({ action: 'connect', token, teamId: 'team_2' }, 400)).message, /does not reach that team/)
  assert.equal((await look()).connected, false)
  await send({ action: 'send', projectId: 'prj_1', targets: ['production'] }, 409)
  const view = await send({ action: 'connect', token, teamId: 'team_1' })
  assert.deepEqual([view.connected, view.account, view.teamName], [true, 'Vercel account', 'The team'])
  assert.doesNotMatch(JSON.stringify(view) + readFileSync(join(socket.data, 'projects/default/settings.php'), 'utf8'), new RegExp(token))
  assert.deepEqual((await boss.as('GET', `${at}?list=projects&search=sh`)).json, [{ id: 'prj_1', name: 'shop', framework: 'nextjs' }])
})
test('an address that Vercel cannot reach is not sent', async () => {
  assert.match((await send({ action: 'send', projectId: 'prj_1', targets: ['production'] }, 400)).message, /cannot reach/)
  assert.equal(envs.length, 0)
  const path = join(socket.data, 'config.php')
  const text = readFileSync(path, 'utf8')
  const head = text.slice(0, text.indexOf('\n') + 1)
  writeFileSync(path, head + JSON.stringify({ ...JSON.parse(text.slice(head.length)), url: site }))
  assert.equal((await look()).problem, null)
})
test('what somebody else set is replaced only with a yes', async () => {
  envs = [{ id: 'theirs', key: 'SUPABASE_URL', value: 'https://old.example.com', target: ['production'] }, { id: 'branch', key: 'SUPABASE_URL', value: 'kept', target: ['preview'], gitBranch: 'dev' }, { id: 'other', key: 'THEIR_OWN', value: 'kept', target: ['production'] }]
  const asked = await send({ action: 'send', projectId: 'prj_1', targets: ['production', 'preview', 'nonsense'], publicPrefix: 'NEXT_PUBLIC_' }, 409)
  assert.deepEqual(asked.variables, ['SUPABASE_URL'])
  assert.equal(value('SUPABASE_URL'), 'https://old.example.com')
  for (const wrong of ['next_public_', 'NEXT', 'A B_']) await send({ action: 'send', projectId: 'prj_1', targets: ['production'], publicPrefix: wrong }, 400)
  await send({ action: 'send', projectId: 'prj_1', targets: ['nonsense'] }, 400)
  const view = await send({ action: 'send', projectId: 'prj_1', targets: ['production', 'preview'], publicPrefix: 'NEXT_PUBLIC_', replace: true })
  const { anon_key, service_key, jwt_secret } = socket.config().projects.default
  assert.deepEqual([view.link.upToDate, view.link.projectName, view.link.targets], [true, 'shop', ['production', 'preview']])
  assert.deepEqual([value('SUPABASE_URL'), value('NEXT_PUBLIC_SUPABASE_URL'), value('NEXT_PUBLIC_SUPABASE_ANON_KEY'), value('SUPABASE_SERVICE_ROLE_KEY'), value('THEIR_OWN')], [site, site, anon_key, service_key, 'kept'])
  assert.equal(envs.find(({ id }) => id === 'branch').value, 'kept')
  assert.ok(!envs.some(({ value }) => value === jwt_secret))
  for (const env of envs.filter((env) => env.value === service_key)) assert.deepEqual([env.type, env.visibility, /PUBLIC/.test(env.key)], ['sensitive', 'secret', false])
  assert.match(value('SUPABASE_PROJECT_REF'), /^[a-z]{20}$/)
})
test('the page says when the keys have changed, and another prefix takes the old names away', async () => {
  for (const action of ['prepare', 'switch']) await boss.as('POST', '/api/platform/projects/default/signing-keys', { body: { action } })
  assert.equal((await look()).link.upToDate, false)
  const view = await send({ action: 'send', publicPrefix: 'VITE_' })
  assert.equal(view.link.upToDate, true)
  assert.equal(value('VITE_SUPABASE_ANON_KEY'), socket.config().projects.default.anon_key)
  assert.ok(!envs.some(({ key }) => key.startsWith('NEXT_PUBLIC_')))
  fail = 'SUPABASE_SECRET_KEY'
  assert.match((await send({ action: 'send' }, 502)).message, /saved \d+ of \d+ variables.*Too long/)
  assert.equal((await look()).link.upToDate, false)
  fail = null
  await send({ action: 'send' })
})
test('disconnecting can take away what was sent, and only that', async () => {
  const gone = await boss.as('DELETE', `${at}?remove=true`)
  assert.equal(gone.json.connected, false, gone.text)
  assert.deepEqual(envs.map(({ id }) => id).sort(), ['branch', 'other'])
  assert.doesNotMatch(readFileSync(join(socket.data, 'projects/default/settings.php'), 'utf8'), /vercel/)
})
