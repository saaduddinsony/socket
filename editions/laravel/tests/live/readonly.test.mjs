// What a token that only reads can read, compared with what its owner sees in the dashboard. And the activity log, which
// lies in a database where others run SQL.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { mysql, start } from './harness.mjs'

const php = (file, input, args = [], env = {}) => {
  const { stdout, stderr } = spawnSync('php', [fileURLToPath(new URL(file, import.meta.url)), ...args], { input: JSON.stringify(input), encoding: 'utf8', maxBuffer: 2 ** 26, env: { ...process.env, ...env } })
  return stdout || stderr
}
const org = '/api/platform/organizations/default'
const content = '/api/platform/projects/default/content'
let socket, boss
const people = {}
const ok = (answer) => (assert.ok(answer.status < 300, answer.text), answer.json)
const run = async (sql, who = boss) => await who.as('POST', '/api/platform/pg-meta/default/query', { body: { query: sql } })
const day = () => `iso_timestamp_start=${new Date(Date.now() - 86_400_000).toISOString()}&iso_timestamp_end=${new Date(Date.now() + 60_000).toISOString()}`
const log = async (who = boss, path = `${org}/audit`) => ok(await who.as('GET', `${path}?${day()}`)).result
const tool = (token) => (path, body, method = body ? 'POST' : 'GET') => socket.send(method, path, { headers: { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }, body })
const mcp = (ask, name, given = {}, query = '') => ask(`/mcp?project_ref=default${query}`, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: given } })

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  // Only owners make tokens. So each of them is one first, and the token stays when the role changes
  for (const [name, role] of Object.entries({ second: 1, admin: 2, dev: 3, looks: 4 })) {
    const { token } = ok(await boss.as('POST', `${org}/members/invitations`, { body: { email: `${name}@example.com`, role_id: 1 } }))
    ok(await socket.send('POST', `${org}/members/invitations/${token}`, { body: { username: name, password: 'a-long-password' } }))
    const who = await socket.signIn(name, 'a-long-password')
    const { token: key } = ok(await who.as('POST', '/api/platform/profile/access-tokens', { body: { name: 'reads', access: 'read' } }))
    const { token: writes } = ok(await who.as('POST', '/api/platform/profile/access-tokens', { body: { name: 'writes', access: 'write' } }))
    const { gotrue_id: id } = ok(await boss.as('GET', `${org}/members`)).find((one) => one.username === name)
    if (role !== 1) ok(await boss.as('PATCH', `${org}/members/${id}`, { body: { role_id: role } }))
    people[name] = { id, role, as: who.as, ask: tool(key), write: tool(writes) }
  }
})
after(() => socket.stop())

describe('SQL in the activity log', () => {
  const forms = ["'hush'", "E'hu\\'hush'", "'it''s hush'", "U&'hush'", "N'hush'", '$$hush$$', '$q$hush$q$', "'hu' 'hush'", "'a' || 'hush'", '"hush it"', "'hush", '$$hush', '"hush', '4815162342', '0x68757368', '/* hush */ 1', "1 -- hush", "'a\\' , 'hush'", 'sk_live_hushhushhushhush1']
  const places = [
    (f) => `insert into public.t (a, "b") values (1, ${f})`, (f) => `update public.t set password = ${f} where id = 3`, (f) => `alter role x with password ${f}`, (f) => `select vault.create_secret(${f}, 'name')`, (f) => `create table t (password text default ${f})`,
    (f) => `create function f() returns int language plpgsql as $body$ begin perform g(${f}); end $body$`, (f) => `do $$ begin perform g(1); end $$; select ${f}`, (f) => `create user mapping for current_user server s options (user 'u', password ${f})`, (f) => `set app.token = ${f}`, (f) => `delete from t where id in (${f}, 2)`,
  ]
  const tell = (list) => JSON.parse(php('bare.php', list))

  test('no value is in it, however it is written and wherever it stands', () => {
    const asked = places.flatMap((write) => forms.flatMap((form) => [[write(form), false], [write(form), true]]))
    for (const [at, [bare, again]] of tell(asked).entries()) {
      assert.doesNotMatch(bare, /hush|48151|68757368/, `${asked[at][0]}\n${bare}`)
      assert.equal(again, bare, 'twice says the same')
    }
  })

  test('a password without quotes is out too, and rows that are copied in', () => {
    for (const sql of ['alter role x password hunter2', 'alter role x password hunter2!a#b', 'create user x identified by hunter2', 'set app.token to hunter2', 'update t set password = hunter2', 'alter role x password "hunter2"', 'copy t from stdin;\n1\thunter2\n\\.']) {
      for (const wrong of [false, true]) assert.doesNotMatch(tell([[sql, wrong]])[0][0], /hunter/, sql)
    }
    assert.doesNotMatch(tell([['select f("hunter2")', true]])[0][0], /hunter/)
  })

  test('what was done to which table stays', () => {
    const same = ['drop table public.old cascade', 'alter table "public"."t" drop column password', 'create table public.t (id int primary key, password text not null, api_key uuid default gen_random_uuid())', 'delete from public.t', 'create policy "own" on public.t using (owner = auth.uid())', 'grant select (password) on public.t to anon']
    assert.deepEqual(tell(same.map((sql) => [sql, false])).map(([bare]) => bare), same)
    assert.equal(tell([["insert into public.t (a, \"b\") values (1, 'x')", false]])[0][0], 'insert into public.t (a, "b") values (?, ?)')
    const start = Date.now()
    assert.equal(tell([['insert into t values (1, \'x\'); '.repeat(200_000), false]])[0][0].length, 500)
    assert.ok(Date.now() - start < 3000)
  })
})

describe('the activity log', () => {
  test('holds no password or key that was typed, in no way that leads there', async () => {
    const { ask, write } = people.second
    ok(await run("create table public.t (id int primary key, password text); insert into public.t values (1, 'hush-1')"))
    assert.ok((await run("insert into public.t (id, password) values (2, 'hush-2'), ('no number', 'hush-2b')")).status >= 400)
    await run("select vault.create_secret('hush-3', 'mine')")
    ok(await write('/v1/projects/default/database/query', { query: "update public.t set password = 'hush-4'" }))
    ok(await write('/v1/projects/default/database/migrations', { name: 'one', query: "insert into public.t values (3, 'hush-5')" }))
    ok(await mcp(write, 'execute_sql', { query: "insert into public.t values (4, 'hush-6')" }, '&read_only=false'))
    ok(await mcp(write, 'apply_migration', { name: 'two', query: "insert into public.t values (5, 'hush-7')" }, '&read_only=false'))
    assert.ok((await ask('/v1/projects/default/database/query', { query: "insert into public.t values (6, 'hush-8')" })).status >= 400)
    await socket.send('POST', '/api/self-hosted/sign-in', { body: { username: 'hush-9-typed-in-the-wrong-box', password: 'x' } })
    await socket.send('POST', '/api/self-hosted/sign-in', { body: { username: 'dev', password: 'x' } })
    const { token } = ok(await boss.as('POST', `${org}/members/invitations`, { body: { email: 'late@example.com', role_id: 4 } }))
    await socket.send('POST', `${org}/members/invitations/${token}`, { body: { username: 'late', password: 'short' } })
    const lines = await log()
    const text = JSON.stringify(lines)
    assert.ok(!text.includes('hush') && !text.includes(token), text.match(/.{80}hush.{40}/)?.[0])
    for (const name of ['Ran SQL that changes something', 'Did not work: ran SQL that changes something', 'Ran SQL with an access token', 'An AI tool used execute_sql', 'An AI tool used apply_migration', 'Sign-in failed for "dev"', 'Sign-in failed for "a name that nobody here has"']) assert.ok(lines.some((line) => line.action.name === name), `${name} is missing`)
    assert.ok(lines.some((line) => line.action.metadata[0].sql === 'update public.t set password = ?'), text)
    assert.ok(lines.some((line) => line.actor.metadata[0].email === 'second@example.com' && line.actor.metadata[0].ip))
  })

  test('says nothing in the table, to whoever runs SQL there', async () => {
    for (const ask of [(sql) => run(sql), (sql) => run(sql, people.dev), (sql) => people.dev.write('/v1/projects/default/database/query', { query: sql })]) {
      const rows = ok(await ask('select * from socket.audit order by id desc limit 200'))
      assert.ok(rows.length > 10)
      assert.doesNotMatch(JSON.stringify(rows), /example\.com|second|sql\.run|insert|127\.0|"path":"/)
    }
    // Nobody can make one up either. It shows that there is something wrong with it
    ok(await run(`insert into socket.audit (action, detail) values ('sealed', '{"sealed": "v1:AAAA"}')`))
    assert.ok((await log()).some((line) => line.action.name === 'A line that only another installation can read'))
    ok(await run(`delete from socket.audit where detail ->> 'sealed' = 'v1:AAAA'`))
  })

  test('is read whole by administrators only, and by everybody about themselves', async () => {
    for (const [name, status] of Object.entries({ admin: 200, dev: 403, looks: 403 })) assert.equal((await people[name].as('GET', `${org}/audit?${day()}`)).status, status, name)
    for (const { as } of Object.values(people)) {
      const own = await log({ as }, '/api/platform/profile/audit')
      assert.ok(own.length > 0 && new Set(own.map((line) => line.actor.id)).size === 1)
    }
  })

  test('one line for reading the keys often', async () => {
    const count = async () => (await log()).filter((line) => line.action.name === 'Viewed the API keys').length
    for (let n = 0; n < 3; n++) ok(await people.admin.as('GET', '/api/v1/projects/default/api-keys?reveal=true'))
    assert.equal(await count(), 1)
    ok(await people.dev.as('GET', '/api/v1/projects/default/api-keys?reveal=true'))
    assert.equal(await count(), 2)
  })
})

describe('saved queries', () => {
  const save = async (who, name, more = {}) => {
    const id = crypto.randomUUID()
    ok(await who.as('PUT', content, { body: { id, name, type: 'sql', visibility: 'user', content: { sql: `select '${name}'` }, ...more } }))
    return id
  }
  const sees = async (who) => ok(await who.as('GET', `${content}?type=sql`)).data.map((one) => one.name).sort()

  test('a private one is its owner\'s alone, whatever role somebody else has', async () => {
    const { admin, dev } = people
    const id = await save(dev, 'of-dev')
    await save(admin, 'of-admin')
    const shared = await save(dev, 'for-all', { visibility: 'project' })
    assert.deepEqual([await sees(dev), await sees(admin), await sees(boss), await sees(people.looks)], [['for-all', 'of-dev'], ['for-all', 'of-admin'], ['for-all'], ['for-all']])
    for (const who of [admin, boss]) {
      assert.equal((await who.as('GET', `${content}/item/${id}`)).status, 404)
      assert.equal((await who.as('PUT', content, { body: { id, name: 'mine now', content: { sql: 'select 1' } } })).status, 404)
      await who.as('DELETE', `${content}?ids=${id}`)
      assert.deepEqual(ok(await who.as('GET', `${content}/count?type=sql&name=of-dev`)), { count: 0 })
      assert.equal(ok(await who.as('GET', `${content}/folders`)).data.contents.filter((one) => one.name === 'of-dev').length, 0)
    }
    assert.equal(ok(await dev.as('GET', `${content}/item/${id}`)).content.sql, "select 'of-dev'")
    assert.equal((await admin.as('PUT', content, { body: { id: shared, visibility: 'user' } })).status, 403)
    ok(await admin.as('PUT', content, { body: { id: shared, name: 'for-all', content: { sql: 'select 2' } } }))
    assert.equal(ok(await dev.as('GET', `${content}/item/${shared}`)).content.sql, 'select 2')
  })

  test('a folder that somebody deletes takes along only what is their own', async () => {
    const { admin, dev } = people
    const { id } = ok(await admin.as('POST', `${content}/folders`, { body: { name: 'f' } }))
    await save(dev, 'of-dev-too', { folder_id: id })
    await save(dev, 'shared-by-dev', { folder_id: id, visibility: 'project' })
    await save(admin, 'goes', { folder_id: id })
    await save(admin, 'goes-too', { folder_id: id, visibility: 'project' })
    ok(await admin.as('DELETE', `${content}/folders?ids=${id}`))
    assert.ok((await sees(dev)).includes('of-dev-too'))
    for (const who of [dev, admin]) assert.deepEqual((await sees(who)).filter((name) => /goes|shared-by/.test(name)), ['shared-by-dev'])
    const all = ok(await dev.as('GET', `${content}/folders`)).data
    assert.deepEqual([all.folders.length, all.contents.some((one) => one.name === 'shared-by-dev')], [0, true], 'it stands outside of a folder now')
  })

  test('it stays with the person, not with the name', async () => {
    const { admin, dev } = people
    ok(await dev.as('PATCH', '/api/platform/profile', { body: { username: 'renamed' } }))
    ok(await admin.as('PATCH', '/api/platform/profile', { body: { username: 'dev' } }))
    assert.ok((await sees(dev)).includes('of-dev') && !(await sees(admin)).includes('of-dev'))
  })
})

describe('a token that only reads', () => {
  test('makes one only who owns the installation', async () => {
    for (const name of ['admin', 'dev', 'looks']) assert.equal((await people[name].as('POST', '/api/platform/profile/access-tokens', { body: { name: 'x', access: 'read' } })).status, 403)
  })

  // Each address of the management API that reads, with the one of the dashboard that shows the same
  const v1 = '/v1/projects/default'
  const same = {
    '/profile': '/api/platform/profile', '/organizations': '/api/platform/organizations', '/projects': '/api/platform/projects', [v1.slice(3)]: '/api/platform/projects/default',
  }
  const project = {
    '/types/typescript': '/api/v1/projects/default/types/typescript', '/database/migrations': '/api/v1/projects/default/database/migrations', '/database/openapi': '/api/v1/projects/default/types/typescript', '/database/context': '/api/v1/projects/default/types/typescript', '/storage/buckets': '/api/platform/storage/default/buckets', '/config/database/pooler': '/api/platform/projects/default/config/postgrest', '/branches': '/api/v1/projects/default/branches',
    '/postgrest': '/api/platform/projects/default/config/postgrest', '/config/storage': '/api/platform/projects/default/config/storage', '/config/auth': '/api/platform/auth/default/config', '/health': '/api/platform/projects/default', '/billing/addons': '/api/platform/projects/default',
    '/custom-hostname': '/api/platform/projects/default', '/config/database/postgres': '/api/platform/projects/default/config/postgrest', '/ssl-enforcement': '/api/platform/projects/default', '/network-restrictions': '/api/platform/projects/default',
    '/functions': '/api/platform/functions/default/items', '/functions/one': '/api/platform/functions/default/items', '/functions/one/body': '/api/platform/functions/default/items', '/secrets': '/api/platform/functions/default/secrets', '/api-keys': '/api/v1/projects/default/api-keys', '/api-keys/legacy': '/api/v1/projects/default/api-keys',
  }

  test('opens no address whose page its owner may not open', async () => {
    const written = [...readFileSync(new URL('../../app/Dashboard/Management.php', import.meta.url), 'utf8').matchAll(/case 'GET (\/?[\w/-]*)'/g)].map((m) => m[1]).filter(Boolean)
    assert.deepEqual(written.filter((path) => !(path in same) && !(path in project)), [], 'an address that this test does not know')
    ok(await boss.as('POST', '/api/platform/functions/default/items', { body: { slug: 'one', files: { 'index.ts': "Deno.serve(() => new Response('hush'))" } } }))
    const all = { ...Object.fromEntries(Object.entries(same).map(([path, page]) => [`/v1${path}`, page])), ...Object.fromEntries(Object.entries(project).map(([path, page]) => [v1 + path, page])) }
    const more = []
    for (const [name, { as, ask }] of Object.entries(people)) {
      for (const [path, page] of Object.entries(all)) {
        const [token, member] = [await ask(path), await as('GET', page)]
        assert.ok(member.status === 200 || member.status === 403, `${page}: ${member.status} ${member.text}`)
        if (token.status < 300 && member.status !== 200) more.push(`${name} ${path}`)
      }
    }
    assert.deepEqual(more, [])
    for (const path of ['/functions/one/body', '/config/auth']) assert.equal((await people.second.ask(v1 + path)).status, 403, path)
    assert.ok(ok(await people.second.ask(`${v1}/api-keys`)).every((key) => key.name !== 'service_role' && key.type !== 'secret'))
  })

  test('runs no SQL and no tool when its owner may only look, and no statement that changes something', async () => {
    const { looks, dev } = people
    assert.equal((await looks.ask(`${v1}/database/query/read-only`, { query: 'select 1' })).status, 403)
    assert.equal((await looks.write(`${v1}/database/query`, { query: 'select 1' })).status, 403)
    assert.equal((await mcp(looks.ask, 'list_tables')).status, 403)
    const names = ok(await dev.ask('/mcp?project_ref=default', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).result.tools.map((one) => one.name).sort()
    // The member sees the same: tables, migrations, logs, functions and the keys that may be in an app
    assert.deepEqual(names, ['execute_sql', 'generate_typescript_types', 'get_logs', 'get_project_url', 'get_publishable_keys', 'list_edge_functions', 'list_extensions', 'list_migrations', 'list_tables'])
    for (const name of names) assert.doesNotMatch((await mcp(dev.ask, name, { query: 'select 1', service: 'api' })).text, /hush|service_role"/, name)
  })

  test('reads of Socket\'s own tables what was decided on, column by column', async () => {
    // A new column fails here until somebody says whether a token may read it: close it in Engine/Veil.php, or add it to the file
    assert.deepEqual(JSON.parse(php('bare.php', [], ['columns'])), JSON.parse(readFileSync(new URL('open-columns.json', import.meta.url), 'utf8')))
  })

  test('a notebook\'s query closes the same columns for whoever may only look, if such a person ever gets there', async () => {
    const read = (role, sql) => JSON.parse(php('inside.php', undefined, ['read', String(role), sql], { SOCKET_DATA: socket.data }))
    ok(await run('create table public.for_notebooks (id int)'))
    const shown = read(4, 'select encrypted_password as x from auth.users')
    assert.ok(mysql ? shown.every((row) => row.x === null) : /permission denied/.test(shown.error), JSON.stringify(shown))
    assert.ok(read(4, 'insert into public.for_notebooks values (1)').error)
    assert.deepEqual(read(4, 'select count(*) as n from public.for_notebooks').map(({ n }) => Number(n)), [0])
    ok(await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: 'select 1' } }))
    assert.ok(Array.isArray(read(3, 'select encrypted_password as x from auth.users')))
    assert.deepEqual(read(3, 'insert into public.for_notebooks values (1); select count(*) as n from public.for_notebooks').map(({ n }) => Number(n)), [1])
  })

  test('sees neither the log nor saved queries nor what goes to other services', async () => {
    ok(await run("select cron.schedule('job', '0 3 * * *', $$select 'hush-cron'$$)"))
    for (const { ask, role } of Object.values(people).filter((one) => one.role < 4)) {
      const look = async (sql) => await ask(`${v1}/database/query/read-only`, { query: sql })
      for (const [table, columns] of Object.entries({ 'socket.audit': ['detail', 'actor_id', 'action'], 'socket.content': ['name', 'content', 'owner'], 'cron.job': ['command'], 'socket.functions': ['files'], 'socket.webhook_endpoints': ['name'] })) {
        for (const column of columns) {
          const { status, text, json } = await look(`select ${column}::text as x from ${table}`)
          assert.ok(mysql ? json.every((row) => row.x === null) : status === 400 && /permission denied/.test(text), `${role} ${table}.${column}: ${text}`)
        }
        assert.ok(Array.isArray(ok(await look(`select count(*) as n from ${table}`))))
      }
      assert.doesNotMatch((await mcp(ask, 'execute_sql', { query: 'select * from cron.job' })).text, /hush/)
    }
  })
})

test('an update seals the lines from before and keeps every one, and finds whose the queries are', async () => {
  const before = (await log()).length
  const many = Array.from({ length: 450 }, (_, n) => ({ actor: 'owner', action: 'sql.run', detail: { sql: `insert into t values ('hush-old-${n}'` } }))
  const answer = php('older.php', {
    lines: [...many, { actor: people.dev.id, action: 'tool.call', detail: { tool: 'execute_sql', sql: "update t set a = 'hush-old' where", failed: true } }, { actor: 'owner', action: 'member.join', path: `/api/x/${'ab'.repeat(24)}` }, { actor: 'owner', action: 'sign_in.failed', status: 401, detail: { login: 'hush-typed' } }],
    queries: { 'old-of-dev': 'renamed', 'old-of-owner': 'owner', 'old-of-nobody': 'who-left' },
  }, [], { SOCKET_DATA: socket.data })
  assert.match(answer, /^\d+ 0$/, answer)
  const lines = await log()
  assert.equal(lines.length, before + many.length + 3)
  assert.doesNotMatch(JSON.stringify(lines), /hush|abababab/)
  assert.equal(lines.filter((line) => line.action.metadata[0].sql === 'insert into t values (?').length, many.length)
  assert.ok((await log(people.dev, '/api/platform/profile/audit')).some((line) => line.action.name === 'Did not work: an AI tool used execute_sql'))
  const { ip, email, role } = lines.find((line) => line.action.name === 'Joined the organization' && line.actor.metadata[0].ip === '192.0.2.7').actor.metadata[0]
  assert.deepEqual([ip, email, role], ['192.0.2.7', 'owner@example.com', 'Owner'])
  const names = async (who) => ok(await who.as('GET', `${content}?type=sql`)).data.map((one) => one.name).filter((name) => name.startsWith('old-')).sort()
  // What nobody in the team owns any more, the server's owner sees. Else nobody would.
  assert.deepEqual([await names(people.dev), await names(people.admin), await names(people.second), await names(boss)], [['old-of-dev'], [], [], ['old-of-nobody', 'old-of-owner']])
})

test('what the database holds of a mail, a code or a session lets nobody in', async () => {
  const { mailbox } = await import('./harness.mjs')
  const mail = await mailbox()
  const auth = (method, path, body, headers = {}) => socket.send(method, `/auth/v1/${path}`, { headers: { ...socket.anon, ...headers }, body })
  try {
    ok(await boss.as('PATCH', '/api/platform/auth/default/config', { body: { DISABLE_SIGNUP: false, MAILER_AUTOCONFIRM: false, SMTP_HOST: '127.0.0.1', SMTP_PORT: String(mail.port), SMTP_ADMIN_EMAIL: 'app@example.com', SMTP_SENDER_NAME: 'Test', SITE_URL: 'https://app.example.com', RATE_LIMIT_VERIFY: 5000, RATE_LIMIT_TOKEN_REFRESH: 5000, RATE_LIMIT_OTP: 500, RATE_LIMIT_EMAIL_SENT: 500, SMTP_MAX_FREQUENCY: 0 } }))
    const verifier = 'v'.repeat(50)
    const { createHash } = await import('node:crypto')
    const pkce = { code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 's256' }
    for (const [round, flow] of [{}, pkce].entries()) {
      const to = (name) => `${name}${round}@example.com`
      const people = { recovery: to('victim'), magiclink: to('reader'), signup: to('new'), invite: to('invited') }
      const victim = await socket.user(people.recovery)
      await socket.user(people.magiclink)
      for (const [path, body] of [['recover', { email: people.recovery, ...flow }], ['otp', { email: people.magiclink, ...flow }], ['signup', { email: people.signup, password: 'a-long-password', ...flow }]]) ok(await auth('POST', path, body))
      if (flow !== pkce) ok(await auth('POST', 'invite', { email: people.invite }, socket.service))
      ok(await auth('PUT', 'user', { email: to('moved') }, socket.as(victim.jwt)))
      const links = {}
      for (const [type, address] of Object.entries({ ...people, email_change: to('moved') })) {
        if (type === 'invite' && flow === pkce) continue
        links[type] = (await mail.to(address)).text.match(/https?:\/\/[^\s"<]+\/auth\/v1\/verify\?[^\s"<]+/)[0].replaceAll('&amp;', '&')
      }
      const rows = []
      for (const table of ['one_time_tokens', 'flow_state', 'refresh_tokens', 'sessions', 'users', 'audit_log_entries', 'attempts']) rows.push(...ok(await run(`select * from auth.${table}`)).map((row) => [table, row]))
      const kept = new Set(rows.flatMap(([, row]) => JSON.stringify(row).match(/[\w+/=-]{6,}/g)))
      for (const link of Object.values(links)) assert.ok(![...kept].some((value) => value.length > 20 && link.includes(value) && !/^[0-9a-f]{8}-/.test(value)), link)
      const secrets = rows.filter(([table]) => ['one_time_tokens', 'flow_state', 'refresh_tokens'].includes(table)).flatMap(([, row]) => Object.entries(row).filter(([name, value]) => typeof value === 'string' && /token|code|hash|state|parent/.test(name)).map(([, value]) => value))
      assert.ok(secrets.length >= 10)
      const tries = [...new Set(secrets)].flatMap((value) => [
        ...['recovery', 'magiclink', 'signup', 'email', 'invite', 'email_change'].flatMap((type) => [['POST', 'verify', { type, token_hash: value }], ['GET', `verify?type=${type}&token=${encodeURIComponent(value)}`]]),
        ['POST', 'token?grant_type=refresh_token', { refresh_token: value }], ['POST', 'token?grant_type=pkce', { auth_code: value, code_verifier: verifier }],
      ])
      for (const [method, path, body] of tries) {
        const { status, text, headers } = await auth(method, path, body)
        assert.ok(status >= 300 && !/access_token/.test(text + headers.get('location')) && !/[?&]code=/.test(headers.get('location') ?? ''), `${path} ${JSON.stringify(body)}: ${status} ${text}`)
      }
      // And what went out by mail still works, so none of this failed for another reason
      for (const [type, link] of Object.entries(links)) {
        const { headers } = await socket.send('GET', link.replace(/^https?:\/\/[^/]+/, ''))
        assert.match(headers.get('location') ?? '', flow === pkce ? /[?&#](code|message)=/ : /access_token=|message=/, `${type} ${headers.get('location')}`)
      }
    }
  } finally {
    mail.close()
  }
})
