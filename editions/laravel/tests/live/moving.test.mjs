// A project that moves in: no trigger calls out for what it did elsewhere, somebody who guesses access
// tokens is stopped, and the text of a function arrives as it was written.
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, heard, server
const admin = (method, path, body, headers = {}) => socket.send(method, `/socket/v1/admin${path}`, { headers: { ...socket.service, ...headers }, body })
const apply = async (sql) => {
  const done = await admin('POST', '/schema/apply', { sql })
  assert.equal(done.status, 200, done.text)
}

before(async () => {
  heard = []
  server = createServer((request, response) => {
    let text = ''
    request.on('data', (piece) => (text += piece)).on('end', () => (heard.push(JSON.parse(text)), response.end('{}')))
  })
  await new Promise((done) => server.listen(0, done))
  socket = await start()
  boss = await socket.signIn()
})
after(() => (server.close(), socket.stop()))

const until = async (true_) => {
  for (let i = 0; i < 60 && !true_(); i++) await new Promise((done) => setTimeout(done, 100))
}

test('a webhook hears of a row that is written, and not of one that moves in', async () => {
  const address = `http://localhost:${server.address().port}/`
  await apply(`create table public.moved (id int primary key, body text);
    create trigger tell after insert on public.moved for each row execute function supabase_functions.http_request('${address}', 'POST', '{"Content-Type":"application/json"}', '{}', '2000');
    create function public.also() returns trigger language plpgsql security definer as $$ begin perform net.http_post(url := '${address}', body := jsonb_build_object('record', jsonb_build_object('id', new.id))); return new; end $$;
    create trigger also after insert on public.moved for each row execute function public.also();`)
  const came = await admin('POST', '/rows', { quiet: true, table: 'public.moved', rows: [{ id: 1, body: 'a' }, { id: 2, body: 'b' }] })
  assert.equal(came.json?.inserted, 2, came.text)
  assert.equal((await admin('POST', '/rows', { table: 'public.moved', rows: [{ id: 3, body: 'c' }] })).status, 200)
  await until(() => heard.length >= 2)
  await new Promise((done) => setTimeout(done, 400))
  assert.deepEqual(heard.map((one) => one.record.id), [3, 3])
})

test('a line of a dump is left out where it is one, and stays inside the text of a function', async () => {
  const body = "\nSET row_security = off;\nSET transaction_timeout = 0;\nCREATE SCHEMA app_kept;\n\\restrict abc\n"
  const before = (await admin('GET', '/export')).json
  const sql = [
    '\\restrict abc', 'SET row_security = off;', "SELECT pg_catalog.set_config('search_path', '', false);", 'CREATE SCHEMA app_dump;', '',
    "CREATE FUNCTION app_dump.one() RETURNS text LANGUAGE sql AS $_$ select '" + body + "'::text $_$;",
    `CREATE TABLE app_dump."odd$name" (id integer primary key, said text default '${body}');`,
    "COMMENT ON TABLE app_dump.\"odd$name\" IS E'it\\'s\nSET row_security = off;\n';", 'SET row_security = off;', '\\unrestrict abc', '',
  ].join('\n')
  const bundle = {
    format: 1,
    files: {
      'socket.toml': before.files['socket.toml'], 'schema/postgres.sql': sql, 'policies/policies.json': '[]',
      'schema/tables.json': JSON.stringify({ schemas: ['app_dump'], enums: [], tables: [{ schema: 'app_dump', name: 'odd$name', columns: [{ name: 'id', type: 'integer', native_type: 'integer', nullable: false, default: null, identity: null, generated: false, portable: true }, { name: 'said', type: 'text', native_type: 'text', nullable: true, default: null, identity: null, generated: false, portable: true }], primary_key: ['id'], foreign_keys: [], unique: [], checks: [], indexes: [], row_security: true }] }),
      'schema/postgres-only.json': JSON.stringify({ extensions: [], functions: [{ schema: 'app_dump', name: 'one', arguments: '', language: 'sql' }], triggers: [], views: [], columns: [], policies: [] }),
    },
  }
  const came = await admin('POST', '/import', bundle)
  assert.equal(came.status, 200, came.text)
  const out = (await admin('GET', '/export?schemas=app_dump')).json.files['schema/postgres.sql']
  // In the function, and in what the column holds when nobody says anything
  assert.ok(out.split('SET row_security = off;\nSET transaction_timeout = 0;\nCREATE SCHEMA app_kept;\n\\restrict abc').length >= 3, out)
  assert.equal(out.includes('CREATE SCHEMA IF NOT EXISTS app_kept'), false)
})

test('whoever guesses access tokens is stopped after twenty, and the dashboard stays open', async () => {
  const bundle = { format: 1, files: {} }
  const guess = (token) => admin('POST', '/import?dry_run=true', bundle, { 'X-Socket-Access-Token': token })
  for (let i = 0; i < 20; i++) assert.equal((await guess(`sbp_${String(i).padStart(40, '0')}`)).status, 401)
  const stopped = await guess('sbp_' + 'a'.repeat(40))
  assert.equal(stopped.status, 429, stopped.text)
  // Without a token the door is as open as before: the service key has no settings to guess at
  assert.notEqual((await admin('POST', '/import?dry_run=true', bundle)).status, 429)
  assert.ok((await socket.signIn()).me ?? true)
  assert.equal((await boss.as('GET', '/api/platform/profile')).status, 200)
})
