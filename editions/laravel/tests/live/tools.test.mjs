// Access tokens, the management API that the Supabase command line speaks, and the MCP server for AI tools
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { mysql, start } from './harness.mjs'

let socket, boss, second
const page = '/api/platform/profile/access-tokens'
const make = async (who, body) => {
  const { status, json, text } = await who.as('POST', page, { body: { name: 'test', ...body } })
  assert.equal(status, 201, text)
  assert.match(json.token, /^sbp_[0-9a-f]{40}$/)
  return json
}
const v1 = (token, method, path, body) => socket.send(method, `/v1${path}`, { headers: token ? { authorization: `Bearer ${token}` } : {}, body })
const say = async (token, method, params, { query = '', ref = '' } = {}) => socket.send('POST', `${ref ? `/projects/${ref}` : ''}/mcp${query}`, { headers: { accept: 'application/json, text/event-stream', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: { jsonrpc: '2.0', id: 1, method, params } })
const tool = async (token, name, args = {}, where) => (await say(token, 'tools/call', { name, arguments: args }, where)).json.result
const join = async (name, role_id) => {
  const org = '/api/platform/organizations/default/members/invitations'
  const { json } = await boss.as('POST', org, { body: { email: `${name}@example.com`, role_id } })
  await socket.send('POST', `${org}/${json.token}`, { body: { username: name, password: 'a-long-password' } })
  return socket.signIn(name, 'a-long-password')
}

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  if (mysql) {
    const { json, text } = await boss.as('POST', '/api/platform/projects', { body: { name: 'Second one' } })
    second = json.ref
    assert.ok(second, text)
  }
  const { status, text } = await socket.sql(`create type public.mood as enum ('good','bad'); create table public.books (id bigint generated always as identity primary key, title text not null, mood public.mood);
    insert into public.books (title) values ('one'), ('two'); select vault.create_secret('vault-word', 'a-name');`)
  assert.equal(status, 200, text)
})
after(() => socket.stop())

describe('tokens', () => {
  test('are shown once, listed without themselves, and end when deleted', async () => {
    const made = await make(boss, { access: 'read' })
    assert.equal((await v1(made.token, 'GET', '/projects')).status, 200)
    const { json, text } = await boss.as('GET', page)
    assert.ok(!text.includes(made.token))
    const mine = json.find(({ id }) => id === made.id)
    assert.deepEqual([mine.access, !!mine.last_used_at], ['read', true])
    assert.equal((await boss.as('DELETE', `${page}/${made.id}`)).status, 200)
    assert.equal((await v1(made.token, 'GET', '/projects')).status, 401)
  })

  test('never do more than their maker may, and end with them', async () => {
    const partner = await join('partner', 1)
    for (const [name, role] of [['reader', 4], ['developer', 3], ['admin', 2]]) {
      const member = await join(name, role)
      assert.equal((await member.as('POST', page, { body: { name: 'x', access: 'read' } })).status, 403, name)
      assert.equal((await member.as('GET', page)).status, 403, name)
    }
    const { token, id } = await make(partner, { access: 'full' })
    const sql = (query) => v1(token, 'POST', '/projects/default/database/query', { query })
    assert.equal((await sql('create table public.by_token (id int)')).status, 201)
    assert.equal((await boss.as('DELETE', `${page}/${id}`)).status, 404, 'a token of somebody else')
    const { json: people } = await boss.as('GET', '/api/platform/organizations/default/members')
    const who = people.find((person) => person.username === 'partner' || person.primary_email === 'partner@example.com')
    const become = async (role_id) => assert.ok((await boss.as('PATCH', `/api/platform/organizations/default/members/${who.gotrue_id}`, { body: { role_id } })).status < 300)
    // Their role is a smaller one now, and so is what the token may do
    await become(3)
    assert.equal((await sql('drop table public.by_token')).status, 201)
    assert.equal((await v1(token, 'DELETE', '/projects/default')).status, 403)
    await become(4)
    assert.equal((await sql('select 1 as a')).status, 403)
    assert.match(JSON.stringify((await say(token, 'tools/call', { name: 'execute_sql', arguments: { query: 'select 1 as a' } })).json), /not allowed|needs|may/)
    assert.ok(!(await v1(token, 'GET', '/projects/default/api-keys')).text.includes(socket.project.service_key))
    assert.equal((await v1(token, 'GET', '/projects')).status, 200)
    assert.ok((await boss.as('DELETE', `/api/platform/organizations/default/members/${who.gotrue_id}`)).status < 300)
    assert.equal((await v1(token, 'GET', '/projects')).status, 401)
  })

  test('wrong ones are refused when they are made', async () => {
    for (const body of [{ name: '' }, { name: 'x'.repeat(121) }, { name: 'x', access: 'all' }, { name: 'x', permissions: ['everything'] }, { name: 'x', permissions: 'projects_read' }, { name: 'x', project_refs: [] }, { name: 'x', project_refs: ['nope'] }, { name: 'x', expires_at: '2020-01-01' }, { name: 'x', expires_at: 'soon' }]) assert.equal((await boss.as('POST', page, { body })).status, 400, JSON.stringify(body))
  })

  test('nothing but a token opens the tools', async () => {
    for (const key of ['', socket.project.anon_key, socket.project.service_key, `sbp_${'0'.repeat(40)}`, 'sbp_x']) {
      for (const [method, path] of [['GET', '/projects'], ['GET', '/projects/default'], ['GET', '/projects/default/api-keys'], ['POST', '/projects/default/database/query'], ['GET', '/no/such']]) assert.equal((await v1(key, method, path, method === 'POST' ? { query: 'select 1' } : undefined)).status, 401, `${path} ${key.slice(0, 8)}`)
      if (key !== socket.project.service_key) assert.equal((await say(key, 'tools/list')).status, 401)
    }
  })
})

describe('the management API', () => {
  let read, write, full, manage
  const at = '/projects/default'
  before(async () => { [read, write, full, manage] = (await Promise.all(['read', 'write', 'full', 'manage'].map((access) => make(boss, { access })))).map(({ token }) => token) })

  test('names projects as the command line wants them', async () => {
    const { json } = await v1(read, 'GET', '/projects')
    const mine = json.find((project) => project.socket_ref === 'default')
    assert.match(mine.ref, /^[a-z]{20}$/)
    assert.equal((await v1(read, 'GET', `/projects/${mine.ref}`)).json.socket_ref, 'default')
    const profile = await socket.send('GET', '/v1/cli/profile.yaml')
    assert.match(profile.text, /^api_url: http/m)
    assert.ok(!profile.text.includes(socket.project.anon_key))
  })

  test('a token that reads does not write, and sees no secret', async () => {
    const query = (token, sql) => v1(token, 'POST', `${at}/database/query`, { query: sql })
    assert.deepEqual((await query(read, 'select count(*) as n from public.books')).json, [{ n: 2 }])
    for (const sql of ['create table public.x (id int)', "insert into public.books (title) values ('x')", 'delete from public.books', "select vault.create_secret('a', 'b')", "select cron.schedule('* * * * *', 'select 1')"]) assert.equal((await query(read, sql)).status, 400, sql)
    for (const sql of ['select decrypted_secret from vault.decrypted_secrets', 'select * from vault.secrets', 'select * from vault.decrypted_secrets as v']) assert.ok(!(await query(read, sql)).text.includes('vault-word'), sql)
    for (const [method, path, body] of [['POST', `${at}/database/migrations`, { query: 'select 1' }], ['GET', `${at}/config/auth`], ['PATCH', `${at}/config/auth`, { site_url: 'https://x.example.com' }], ['PATCH', `${at}/postgrest`, { max_rows: 5 }], ['POST', `${at}/api-keys`, { type: 'secret', name: 'mine_too' }], ['POST', `${at}/secrets`, [{ name: 'A', value: 'b' }]], ['POST', '/projects', { name: 'x', organization_id: 'default-org-slug' }], ['DELETE', at], ['PATCH', at, { name: 'x' }], ['POST', `${at}/functions/deploy`, {}], ['POST', `${at}/cli/login-role`, { read_only: false }]]) assert.equal((await v1(read, method, path, body)).status, 403, `${method} ${path}`)
    const keys = await v1(read, 'GET', `${at}/api-keys`)
    assert.deepEqual(keys.json.map(({ name }) => name), ['anon'])
    assert.ok((await v1(full, 'GET', `${at}/api-keys`)).text.includes(socket.project.service_key))
    assert.ok(!(await v1(write, 'GET', `${at}/api-keys`)).text.includes(socket.project.service_key))
  })

  test('migrations are run whole and noted', async () => {
    assert.equal((await v1(write, 'POST', `${at}/database/migrations`, { name: 'add_pages', query: "alter table public.books add column pages int; update public.books set pages = 3 where title = 'one'" })).status, 201)
    assert.equal((await v1(write, 'POST', `${at}/database/migrations`, { name: 'broken', query: 'create table public.half (id int); select nonsense(' })).status, 400)
    assert.equal((await v1(write, 'POST', `${at}/database/migrations`, { name: 'breaks', query: 'create table public.half (id int primary key); insert into public.half values (1); insert into public.half values (1)' })).status, 400)
    assert.deepEqual((await v1(read, 'GET', `${at}/database/migrations`)).json.map(({ name }) => name), ['add_pages'])
    const [{ version }] = (await v1(read, 'GET', `${at}/database/migrations`)).json
    const one = (await v1(read, 'GET', `${at}/database/migrations/${version}`)).json
    assert.deepEqual([one.version, one.name, one.statements], [version, 'add_pages', ["alter table public.books add column pages int; update public.books set pages = 3 where title = 'one'"]])
    for (const wrong of ['1', "1' or '1'='1", '%27', `${version}0`, '-1']) assert.equal((await v1(read, 'GET', `${at}/database/migrations/${wrong}`)).status, 404, wrong)
    assert.equal((await v1(read, 'POST', `${at}/database/query`, { query: 'select * from public.half' })).status, 400)
    const { json } = await v1(read, 'GET', `${at}/types/typescript?included_schemas=public`)
    assert.match(json.types, /books: \{\n        Row: \{\n          id: number\n          mood: Database\["public"\]\["Enums"\]\["mood"\] \| null\n          pages: number \| null/)
    assert.match(json.types, /id\?: never/)
  })

  test('what tools ask about a database names nothing of Socket\'s own', async () => {
    assert.equal((await v1(write, 'POST', `${at}/database/query`, { query: "create schema shop; create table shop.orders (id bigint generated always as identity primary key, book int references public.books (id), code text not null unique default 'x', marks text[]); comment on table shop.orders is 'What was sold'" })).status, 201)
    const { json, status, text } = await v1(read, 'GET', `${at}/database/context`)
    assert.equal(status, 200, text)
    assert.deepEqual(json.schemas.map(({ name }) => name), ['public', 'shop'])
    assert.deepEqual([...new Set(json.tables.map(({ schema }) => schema))].sort(), ['public', 'shop'])
    const orders = json.tables.find(({ name }) => name === 'orders')
    assert.deepEqual([orders.comment, orders.rls_enabled, orders.primary_keys.map(({ name }) => name)], ['What was sold', true, ['id']])
    assert.deepEqual(orders.columns.map(({ name, data_type, format, is_nullable, is_identity, is_unique }) => [name, data_type, format, is_nullable, is_identity, is_unique]), [['id', 'bigint', 'int8', false, true, false], ['book', 'integer', 'int4', true, false, false], ['code', 'text', 'text', false, false, true], ['marks', 'ARRAY', '_text', true, false, false]])
    assert.deepEqual(orders.relationships.map((one) => [one.source_table_name, one.source_column_name, one.target_table_name, one.target_column_name]), [['orders', 'book', 'books', 'id']])
    const mood = json.tables.find(({ name }) => name === 'books').columns.find(({ name }) => name === 'mood')
    assert.ok(mood.enums.length > 0)
    const open = await v1(read, 'GET', `${at}/database/openapi`)
    assert.ok(open.status === 200 && open.json.paths['/books'] && !open.json.paths['/orders'], open.text.slice(0, 200))
    for (const schema of ['auth', 'shop', 'vault', "public'"]) assert.equal((await v1(read, 'GET', `${at}/database/openapi?schema=${encodeURIComponent(schema)}`)).status, 400, schema)
    assert.equal((await socket.send('POST', '/storage/v1/bucket', { headers: socket.service, body: { id: 'covers', name: 'covers', public: true } })).status, 200)
    assert.deepEqual((await v1(read, 'GET', `${at}/storage/buckets`)).json.map(({ id, public: open }) => [id, open]), [['covers', true]])
    await v1(write, 'POST', `${at}/database/query`, { query: 'drop schema shop cascade' })
  })

  test('settings and keys', async () => {
    assert.equal((await v1(manage, 'PATCH', `${at}/config/auth`, { site_url: 'https://app.example.com', smtp_pass: 'mail-word' })).json.site_url, 'https://app.example.com')
    const { text } = await v1(manage, 'GET', `${at}/config/auth`)
    assert.ok(!text.includes('mail-word'))
    assert.equal((await v1(manage, 'PATCH', `${at}/config/auth`, { no_such_thing: true })).status, 400)
    assert.equal((await v1(manage, 'PATCH', `${at}/postgrest`, { max_rows: 500, db_schema: 'public' })).json.max_rows, 500)
    assert.equal((await v1(manage, 'PATCH', `${at}/postgrest`, { db_schema: 'public,auth' })).status, 400)
    if (mysql) {
      // Terraform plans to replace a project whose region is another one than it gave
      const shop = await v1(manage, 'POST', '/projects', { name: 'Shop', organization_id: 'default-org-slug', region: 'eu-west-1', db_pass: 'a-long-Password-of-16' })
      assert.deepEqual([shop.status, shop.json.region, shop.json.name], [201, 'eu-west-1', 'Shop'], shop.text)
      assert.equal((await v1(manage, 'GET', `/projects/${shop.json.id}`)).json.region, 'eu-west-1')
      assert.equal((await v1(manage, 'DELETE', `/projects/${shop.json.id}`)).status, 200)
    }
    assert.equal((await v1(manage, 'POST', '/projects', { name: 'Shop', organization_id: 'default-org-slug', region: 'The Moon' })).status, 400)
    const made = await v1(manage, 'POST', `${at}/api-keys`, { type: 'secret', name: 'from_terraform' })
    assert.equal(made.status, 201, made.text)
    assert.match(made.json.api_key, /^sb_secret_/)
    assert.equal((await v1(read, 'GET', `${at}/api-keys/${made.json.id}`)).status, 404, 'a token that reads does not learn that it is there')
    const renamed = await v1(manage, 'PATCH', `${at}/api-keys/${made.json.id}`, { name: 'another_name', description: 'for the shop' })
    assert.deepEqual([renamed.status, renamed.json.name, renamed.json.description, renamed.json.id], [200, 'another_name', 'for the shop', made.json.id], renamed.text)
    for (const body of [{ name: 'anon' }, { name: 'a b' }, {}]) assert.equal((await v1(manage, 'PATCH', `${at}/api-keys/${made.json.id}`, body)).status, 400)
    assert.ok((await v1(read, 'PATCH', `${at}/api-keys/${made.json.id}`, { name: 'by_a_reader' })).status >= 400)
    assert.equal((await v1(manage, 'DELETE', `${at}/api-keys/${made.json.id}`)).status, 200)
    assert.equal((await v1(manage, 'POST', `${at}/database/query`, { query: 'select 1' })).status, 403, 'it runs no SQL')
  })

  test('functions come and go as files, and PHP is for owners in the dashboard', async () => {
    const form = (slug, files, about = {}) => {
      const body = new FormData()
      body.append('metadata', JSON.stringify({ name: slug, entrypoint_path: Object.keys(files)[0], ...about }))
      for (const [name, text] of Object.entries(files)) body.append('file', new Blob([text]), name)
      return fetch(`${socket.url}/v1${at}/functions/deploy?slug=${slug}`, { method: 'POST', headers: { authorization: `Bearer ${full}` }, body })
    }
    const sent = await form('hello', { 'supabase/functions/hello/index.ts': 'Deno.serve(() => new Response("hi"))', 'supabase/functions/import_map.json': '{"imports":{}}' }, { import_map_path: 'supabase/functions/import_map.json', verify_jwt: false })
    assert.equal(sent.status, 201, await sent.clone().text())
    assert.deepEqual((({ slug, verify_jwt, entrypoint_path }) => [slug, verify_jwt, entrypoint_path])(await sent.json()), ['hello', false, 'supabase/functions/hello/index.ts'])
    const { text } = await v1(full, 'GET', `${at}/functions/hello/body`)
    assert.match(text, /filename="supabase\/functions\/hello\/deno\.json"[^{]+\{"importMap":"\.\.\/import_map\.json"\}/)
    assert.equal((await v1(write, 'GET', `${at}/functions/hello/body`)).status, 403)
    assert.equal((await form('way-out', { '../../x.ts': '' })).status, 400)
    await boss.as('PATCH', '/api/platform/functions/default/runtime', { body: { php: true } })
    assert.equal((await form('danger', { 'index.php': '<?php return fn () => "ran";' })).status, 403, 'only an owner who is signed in writes PHP')
    assert.equal((await socket.send('POST', '/functions/v1/danger', { headers: socket.anon })).status, 404)
    assert.equal((await v1(full, 'POST', `${at}/secrets`, [{ name: 'WORD', value: 'secret-word' }])).status, 201)
    const secrets = await v1(read, 'GET', `${at}/secrets`)
    assert.deepEqual(secrets.json.map(({ name }) => name), ['WORD'])
    assert.ok(!secrets.text.includes('secret-word'))
    assert.equal((await v1(full, 'DELETE', `${at}/secrets`, ['WORD'])).status, 200)
    assert.equal((await v1(full, 'DELETE', `${at}/functions/hello`)).status, 200)
    assert.equal((await v1(read, 'GET', `${at}/functions/hello`)).status, 404)
  })

  test('a token for one project knows of no other', { skip: !mysql }, async () => {
    const { token } = await make(boss, { access: 'full', project_refs: [second] })
    assert.deepEqual((await v1(token, 'GET', '/projects')).json.map((project) => project.socket_ref), [second])
    assert.equal((await v1(token, 'GET', at)).status, 404)
    assert.equal((await v1(token, 'GET', '/projects/nowhere')).status, 404)
    assert.equal((await v1(token, 'GET', `/projects/${second}`)).status, 200)
    assert.equal((await say(token, 'tools/list')).status, 404)
    assert.equal((await say(token, 'tools/list', {}, { ref: second })).status, 200)
  })

  test('what is done with a token stands in the activity log', async () => {
    const { text } = await boss.as('GET', '/api/platform/organizations/default/audit')
    assert.match(text, /with an access token/)
  })
})

describe('the MCP server', () => {
  const writes = { query: '?read_only=false' }

  test('introduces itself and lists only what the connection may do', async () => {
    const hello = await say(socket.project.service_key, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'x', version: '1' } })
    assert.deepEqual([hello.json.result.serverInfo.name, hello.json.result.protocolVersion], ['socket', '2025-06-18'])
    const names = async (where) => (await say(socket.project.service_key, 'tools/list', {}, where)).json.result.tools.map(({ name }) => name)
    assert.ok(!(await names()).includes('apply_migration'))
    assert.ok((await names(writes)).includes('apply_migration'))
    assert.equal((await socket.send('POST', '/mcp', { headers: { authorization: `Bearer ${socket.project.service_key}` }, body: { jsonrpc: '2.0', method: 'notifications/initialized' } })).status, 202)
    assert.equal((await say(socket.project.service_key, 'no/such')).json.error.code, -32601)
  })

  test('only reads unless the address and the token say otherwise', async () => {
    const key = socket.project.service_key
    for (const [name, args] of [['execute_sql', { query: 'create table public.no (id int)' }], ['execute_sql', { query: 'delete from public.books' }], ['apply_migration', { name: 'x', query: 'select 1' }], ['deploy_edge_function', { name: 'x', files: [] }]]) assert.equal((await tool(key, name, args)).isError, true, name)
    const { token } = await make(boss, { access: 'read' })
    assert.equal((await say(token, 'tools/list', {}, writes)).status, 403)
    assert.equal((await tool(token, 'execute_sql', { query: 'create table public.no (id int)' })).isError, true)
    const { token: some } = await make(boss, { access: 'write' })
    assert.equal((await tool(some, 'deploy_edge_function', { name: 'x', files: [{ name: 'index.ts', content: '' }] }, writes)).isError, true, 'a function would have the service key')
    assert.notEqual((await tool(key, 'execute_sql', { query: 'create table public.yes (id int); select 1 as one' }, writes)).isError, true)
  })

  test('its tools answer', async () => {
    const key = socket.project.service_key
    const text = async (name, args, where) => { const result = await tool(key, name, args, where); assert.notEqual(result.isError, true, JSON.stringify(result)); return result.content[0].text }
    assert.match(await text('execute_sql', { query: 'select title from public.books order by id' }), /<untrusted-data-\w+>\n\[\{"title":"one"\},\{"title":"two"\}\]/)
    const tables = JSON.parse(await text('list_tables', { schemas: ['public'] }))
    assert.deepEqual(tables.find(({ name }) => name === 'books').primary_keys, ['id'])
    assert.equal(await text('get_project_url'), socket.url)
    assert.match(await text('generate_typescript_types'), /export type Database/)
    const keys = await text('get_publishable_keys')
    assert.ok(keys.includes(socket.project.anon_key) && !keys.includes(socket.project.service_key))
    for (const name of ['list_extensions', 'list_migrations', 'list_edge_functions']) assert.ok(Array.isArray(JSON.parse(await text(name))), name)
    assert.ok(Array.isArray(JSON.parse(await text('get_logs', { service: 'auth' }))))
    assert.match(await text('apply_migration', { name: 'from_a_tool', query: 'create table public.by_tool (id int primary key)' }, writes), /"success":true/)
  })

  test('nonsense gets an answer that says so', async () => {
    const key = socket.project.service_key
    for (const params of [undefined, {}, { name: 'execute_sql' }, { name: 'execute_sql', arguments: { query: 5 } }, { name: '__construct' }, { name: 'execute_sql', arguments: 'x' }]) assert.equal((await say(key, 'tools/call', params)).json.result.isError, true, JSON.stringify(params))
    const broken = await fetch(`${socket.url}/mcp`, { method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: '{' })
    assert.equal(broken.status, 400)
  })
})
