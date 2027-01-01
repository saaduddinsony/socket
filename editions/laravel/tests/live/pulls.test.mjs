// A branch for each pull request on GitHub, against a stand-in for GitHub
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { mysql, start } from './harness.mjs'

const token = 'github_pat_reads_one_repository'
const at = '/api/platform/projects/default/branches/github'
const folder = 'supabase/migrations'
let socket, boss, there, pulls = new Map(), files = {}, statuses = [], seen = [], short = false

const sha = (letter) => letter.repeat(40)
const pull = (number, letter, more = {}) => {
  const one = { number, title: `Change ${number}`, html_url: `https://github.com/acme/shop/pull/${number}`, state: 'open', user: { login: 'ann' }, head: { ref: `feature-${number}`, sha: sha(letter), repo: { full_name: 'Acme/Shop' } }, base: { ref: 'main', sha: sha('0') }, ...more }
  pulls.set(number, one)
  return one
}
const answer = (method, url, body) => {
  const path = url.pathname.replace(/^\/repos\/acme\/shop/, '')
  if (path === url.pathname) return [404, {}]
  if (path === '') return [200, { full_name: 'acme/shop' }]
  if (path === '/pulls') return [200, short ? [] : [...pulls.values()].filter((one) => one.state === 'open')]
  const number = /^\/pulls\/(\d+)$/.exec(path)?.[1]
  if (number) return pulls.has(+number) ? [200, pulls.get(+number)] : [404, {}]
  const of = /^\/statuses\/(.+)$/.exec(path)?.[1]
  if (of) return statuses.push([of[0], body.state, body.description, body.context]), [201, {}]
  const head = /^\/compare\/0{40}\.\.\.(.+)$/.exec(path)?.[1]
  if (head) return [200, { files: Object.entries(files[head[0]] ?? {}).map(([filename, [status]]) => ({ filename, status })) }]
  const file = /^\/contents\/(.+)$/.exec(path)?.[1]
  if (file) return [200, files[url.searchParams.get('ref')[0]][decodeURIComponent(file)][1]]
  return [404, {}]
}
const run = async (ref, query) => {
  const reply = await boss.as('POST', `/api/platform/pg-meta/${ref}/query`, { body: { query } })
  assert.ok(reply.status < 300, `${query}: ${reply.text}`)
  return reply.json
}
const look = async () => (await boss.as('GET', at)).json
const check = async (status = 200) => {
  const reply = await boss.as('POST', `${at}/sync`)
  assert.equal(reply.status, status, reply.text)
  return reply.json
}
const connect = (body) => boss.as('PUT', at, { body: { repo: 'acme/shop', token, ...body } })
const approve = (number, letter) => boss.as('POST', `${at}/approve`, { body: { number, sha: sha(letter) } })
const cron = async () => assert.equal((await socket.send('GET', `/cron/${socket.config().cron_token}`)).status, 200)
const branch = async (number) => (await look()).branches.find((one) => one.number === number)
const ready = async (number) => {
  for (const until = Date.now() + 30_000; Date.now() < until; await new Promise((done) => setTimeout(done, 200))) {
    const one = await branch(number)
    if (one?.status === 'MIGRATIONS_PASSED') return one
  }
  assert.fail(JSON.stringify(await look()))
}

before(async () => {
  there = createServer(async (request, reply) => {
    let text = ''
    for await (const part of request) text += part
    seen.push(`${request.method} ${request.url}`)
    const [status, body] = request.headers.authorization === `Bearer ${token}` ? answer(request.method, new URL(request.url, 'http://x'), text && JSON.parse(text)) : [401, { message: 'Bad credentials' }]
    reply.writeHead(status, { 'content-type': 'application/json' }).end(typeof body === 'string' ? body : JSON.stringify(body))
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  process.env.SOCKET_GITHUB_API_URL = `http://localhost:${there.address().port}`
  socket = await start()
  boss = await socket.signIn()
  await run('default', "create table public.products (id int primary key, name text); insert into products values (1, 'Chair')")
})
after(() => {
  there.close()
  socket.stop()
})

test('a repository is saved only when GitHub shows it to the token', async () => {
  assert.deepEqual(await look(), { settings: null, branches: [], default_migrations_path: folder })
  for (const [body, why] of [[{ repo: 'shop' }, /owner\/name/], [{ repo: 'acme/..' }, /owner\/name/], [{ token: '' }, /token .* is needed/], [{ token: 'another_token_of_mine' }, /refused the access token/], [{ repo: 'acme/other' }, /does not show/], [{ migrations_path: '../secrets' }, /not a valid path/], [{ max_branches: 50 }, /1 to 20/]]) {
    const reply = await connect(body)
    assert.equal(reply.status, 400, reply.text)
    assert.match(reply.json.message, why)
  }
  assert.equal((await boss.as('POST', `${at}/sync`)).status, 400)
  const reply = await connect({ max_branches: 2 })
  assert.equal(reply.status, 200, reply.text)
  const { last_checked_at, ...settings } = reply.json.settings
  assert.deepEqual(settings, { project_ref: 'default', repo: 'acme/shop', has_token: true, migrations_path: folder, enabled: true, report_status: true, auto_run_own: false, max_branches: 2, waiting: [], last_error: null })
  assert.ok(!readFileSync(join(socket.data, 'projects/default/settings.php'), 'utf8').includes(token))
})

test('nothing of a pull request runs before somebody says yes to that very commit', async () => {
  files.a = {
    [`${folder}/20260102_rows.sql`]: ['added', "insert into orders values (1, 1); create policy mine on orders for select using (true)"],
    [`${folder}/20260101_orders.sql`]: ['added', 'create table public.orders (id int primary key, product int references products (id)); alter table orders enable row level security; insert into products values (1, \'From the pull request\')'],
    [`${folder}/old/20250101.sql`]: ['added', 'drop table products'],
    [`${folder}/20200101_first.sql`]: ['modified', 'drop table products'],
    'seed.sql': ['added', 'drop table products'],
  }
  const one = pull(7, 'a')
  await cron()
  let now = await look()
  assert.deepEqual(now.settings.waiting, [{ number: 7, title: 'Change 7', url: one.html_url, author: 'ann', sha: sha('a'), reason: 'approval' }])
  assert.deepEqual(now.branches, [])
  await check()
  assert.deepEqual(statuses, [['a', 'pending', 'Waiting for a yes in the Socket dashboard before any SQL runs', 'Socket branch']])

  assert.equal((await approve(7, 'b')).status, 409)
  assert.equal((await approve(8, 'a')).status, 409)
  one.head.sha = sha('b')
  assert.match((await approve(7, 'a')).json.message, /newer commit/)
  one.head.sha = sha('a')
  assert.deepEqual((await approve(7, 'a')).json, { approved: true })

  assert.deepEqual(await check(), { created: 1, applied: 0, removed: 0, errors: [] })
  const made = await ready(7)
  assert.equal(made.name, 'pr-7')
  assert.deepEqual(await run(made.project_ref, 'select * from products'), [])
  assert.deepEqual(await check(), { created: 0, applied: 1, removed: 0, errors: [] })
  const { state } = await branch(7)
  assert.deepEqual([state.sha, state.applied, state.changed, state.error], [sha('a'), [`${folder}/20260101_orders.sql`, `${folder}/20260102_rows.sql`], [], null])
  assert.deepEqual(await run(made.project_ref, 'select o.id, p.name from orders o join products p on p.id = o.product'), [{ id: 1, name: 'From the pull request' }])
  assert.deepEqual(await run('default', 'select * from products'), [{ id: 1, name: 'Chair' }])
  assert.deepEqual(statuses.slice(1).map((one) => one.slice(0, 3)), [['a', 'pending', 'A branch is being made on Socket'], ['a', 'success', '2 migration file(s) ran on branch pr-7']])
  assert.deepEqual(await check(), { created: 0, applied: 0, removed: 0, errors: [] })

  // It is a branch like any other, with its changes to look at
  const listed = (await boss.as('GET', '/api/v1/projects/default/branches')).json.find((one) => one.name === 'pr-7')
  assert.deepEqual([listed.pr_number, listed.pr_url, listed.git_branch], [7, one.html_url, 'feature-7'])
  const plan = (await boss.as('GET', `/api/platform/projects/default/branches/${listed.id}/merge?direction=merge`)).json
  assert.ok(plan.plan.steps.some((step) => /orders/.test(step.title)), JSON.stringify(plan.plan.steps))
})

test('a newer commit asks again, and a file that fails leaves nothing behind', async () => {
  files.c = { ...files.a, [`${folder}/20260101_orders.sql`]: ['modified', 'x'], [`${folder}/20260103_more.sql`]: ['added', 'create table public.more (id int); create table public.more (id int)'], [`${folder}/20260104_last.sql`]: ['added', 'create table public.last (id int)'] }
  pulls.get(7).head.sha = sha('c')
  await check()
  assert.deepEqual((await look()).settings.waiting.map((one) => [one.number, one.sha, one.reason]), [[7, sha('c'), 'approval']])
  await approve(7, 'c')
  await check()
  const { state, project_ref } = await branch(7)
  assert.match(state.error, /20260103_more\.sql failed: .*already exists/)
  assert.equal(state.applied.length, 2)
  assert.deepEqual(await run(project_ref, "select table_name from information_schema.tables where table_schema = 'public' order by 1"), [{ table_name: 'orders' }, { table_name: 'products' }])
  assert.deepEqual(statuses.at(-1).slice(0, 2), ['c', 'failure'])
  const count = seen.length
  await check()
  // The same failure does not come back every minute
  assert.equal(seen.length, count + 1)

  files.d = { ...files.c, [`${folder}/20260103_more.sql`]: ['added', 'create table public.more (id int)'] }
  pulls.get(7).head.sha = sha('d')
  await check()
  await approve(7, 'd')
  await check()
  const now = (await branch(7)).state
  assert.deepEqual([now.applied.length, now.changed, now.error], [4, [`${folder}/20260101_orders.sql`], null])
  assert.match(statuses.at(-1)[2], /1 file\(s\) changed after they ran/)
})

test('forks always ask, and the number of branches has an end', async () => {
  files.e = { [`${folder}/1.sql`]: ['added', 'create table public.e (id int)'] }
  files.f = files.e
  pull(8, 'e', { head: { ref: 'main', sha: sha('e'), repo: { full_name: 'stranger/shop' } } })
  pull(9, 'f')
  const reply = await connect({ token: undefined, auto_run_own: true, max_branches: 2 })
  if (!mysql) {
    assert.equal(reply.status, 400)
    assert.match(reply.json.message, /On Postgres every pull request asks/)
    await check()
    assert.deepEqual((await look()).settings.waiting.map((one) => [one.number, one.reason]), [[8, 'approval'], [9, 'approval']])
    await approve(9, 'f')
  } else assert.equal(reply.status, 200, reply.text)
  await check()
  assert.deepEqual((await look()).settings.waiting.map((one) => [one.number, one.reason]), [[8, 'approval']])
  await ready(9)
  await check()
  assert.equal((await branch(9)).state.error, null)
  await approve(8, 'e')
  await check()
  assert.deepEqual((await look()).settings.waiting.map((one) => [one.number, one.reason]), [[8, 'limit']])
  assert.match(statuses.at(-1)[2], /already has its 2 pull request branches/)
})

test('a branch goes when GitHub says that its pull request is closed, and only then', async () => {
  short = true
  await check()
  assert.equal((await look()).branches.length, 2)
  short = false
  pulls.get(9).state = 'closed'
  const { project_ref } = await branch(9)
  assert.equal((await check()).removed, 1)
  assert.equal(await branch(9), undefined)
  assert.equal((await boss.as('GET', `/api/platform/projects/${project_ref}`)).status, 404)
  await check()
  await ready(8)
})

test('only administrators connect and say yes', async () => {
  const org = '/api/platform/organizations/default/members/invitations'
  const invited = await boss.as('POST', org, { body: { email: 'dora@example.com', role_id: 3 } })
  assert.equal(invited.status, 201, invited.text)
  assert.equal((await socket.send('POST', `${org}/${invited.json.token}`, { body: { username: 'dora', password: 'a-long-password' } })).status, 201)
  const dora = await socket.signIn('dora', 'a-long-password')
  assert.equal((await dora.as('GET', at)).status, 200)
  assert.equal((await dora.as('POST', `${at}/approve`, { body: { number: 8, sha: sha('e') } })).status, 403)
  assert.equal((await dora.as('PUT', at, { body: { repo: 'acme/shop' } })).status, 403)
  assert.equal((await dora.as('DELETE', at)).status, 403)
  assert.equal((await socket.send('GET', at)).status, 401)
  const { project_ref } = await branch(8)
  assert.equal((await boss.as('PUT', `/api/platform/projects/${project_ref}/branches/github`, { body: { repo: 'acme/shop', token } })).status, 400)
})

test('disconnecting forgets the token and leaves the branches', async () => {
  assert.deepEqual((await boss.as('DELETE', at)).json, { settings: null })
  const now = await look()
  assert.equal(now.settings, null)
  assert.deepEqual(now.branches.map((one) => one.number), [7, 8])
  const count = seen.length
  await cron()
  assert.equal(seen.length, count)
})
