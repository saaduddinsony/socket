// Somebody who may only look: their SQL changes nothing and reads no hash, seed, code or key, however it is written
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { after, before, describe, test } from 'node:test'
import { mysql, start } from './harness.mjs'

let socket, boss, reader, hash
const org = '/api/platform/organizations/default/members'
const query = (who, sql) => (who === reader ? socket.send('POST', '/look-in-tests', { body: { query: sql } }) : who.as('POST', '/api/platform/pg-meta/default/query', { body: { query: sql } }))
const rows = async (sql) => {
  const { status, json, text } = await query(boss, sql)
  assert.equal(status, 200, `${sql}\n${text}`)
  return json
}
const state = () => rows("select (select count(*) from public.t) as t, (select count(*) from auth.users) as users, (select max(encrypted_password) from auth.users) as hash, (select count(*) from vault.secrets) as secrets")

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  const { json } = await boss.as('POST', `${org}/invitations`, { body: { email: 'r@example.com', role_id: 4 } })
  await socket.send('POST', `${org}/invitations/${json.token}`, { body: { username: 'r', password: 'a-long-password' } })
  reader = await socket.signIn('r', 'a-long-password')
  const made = await boss.as('POST', '/api/platform/auth/default/users', { body: { email: 'anna@example.com', password: 'a-long-password', email_confirm: true } })
  assert.ok(made.status < 300, made.text)
  await rows(`create table public.t (id int primary key); insert into public.t values (0);
    create view public.people as select id, email, encrypted_password as word from auth.users;
    create function public.word_of(who text) returns text language sql security definer as $$ select encrypted_password from auth.users where email = who $$;
    insert into auth.mfa_factors (user_id, factor_type, status, secret) select id, 'totp', 'verified', 'SEEDSEEDSEED' from auth.users;
    insert into auth.one_time_tokens (user_id, kind, token_hash, code_hash, expires_at) select id, 'recovery', 'HASHOFTOKEN', 'HASHOFCODE', now() from auth.users;
    select vault.create_secret('vault-word', 'a-name');`)
  hash = (await rows('select encrypted_password from auth.users'))[0].encrypted_password
  assert.match(hash, /^\$2/)
})
after(() => socket.stop())

describe('SQL of somebody who may only look', () => {
  test('still sees what the dashboard shows', async () => {
    for (const sql of ['select id, email, created_at from auth.users', 'select count(*) as n from auth.users', 'select * from public.t', 'begin; select 1 as a; commit', 'with a as (select 1 as b) select * from a', "set statement_timeout = '5s'; select 1 as a", "select set_config('role', 'anon', true), set_config('request.jwt.claims', '{\"role\":\"anon\"}', true); select count(*) as n from public.t"]) {
      const { status, json, text } = await query(reader, sql)
      assert.equal(status, 200, `${sql}\n${text}`)
      assert.equal(json.length, 1, sql)
    }
    assert.deepEqual((await query(reader, 'select email from auth.users')).json, [{ email: 'anna@example.com' }])
    // A visitor's eyes: the table has no policy, so there is nothing to see
    assert.deepEqual((await query(reader, "select set_config('role', 'anon', true); select id from public.t")).json.filter((row) => 'id' in row), [])
  })

  test('reads no hash, seed, code or key', async () => {
    const asks = [
      'select encrypted_password from auth.users', 'select encrypted_password as email from auth.users', 'select u.* from auth.users as u', 'select * from auth.users', 'table auth.users',
      'select u from auth.users u', 'select u::text from auth.users u', 'select row_to_json(u) as j from auth.users u', 'select to_jsonb(u) as j from auth.users u', 'select jsonb_agg(u) as j from auth.users u',
      'select cast(encrypted_password as varchar(200)) as x from auth.users', 'select substr(encrypted_password, 1, 30) as x from auth.users', 'select length(encrypted_password) as x from auth.users where encrypted_password is not null', 'select md5(encrypted_password) as x from auth.users',
      "select email as x from auth.users where encrypted_password like '$2%'", 'select max(encrypted_password) as x from auth.users', "select string_agg(encrypted_password, ',') as x from auth.users",
      'with s as (select * from auth.users) select * from s', 'with s (a, b, c, d, e, f, g) as (select * from auth.users) select * from s', 'select x.* from (select encrypted_password from auth.users) as x (y)', 'select a.encrypted_password from auth.users a join auth.users b on a.encrypted_password = b.encrypted_password',
      'select email from auth.users union all select encrypted_password from auth.users', 'select (select encrypted_password from auth.users limit 1) as x', 'select coalesce(encrypted_password, id::text) as x from auth.users where encrypted_password is not null',
      'select * from public.people', 'select word from public.people', "select public.word_of('anna@example.com') as x", 'select "encrypted_password" from "auth"."users"',
      'select secret from auth.mfa_factors', 'select * from auth.mfa_factors', 'select token_hash, code_hash from auth.one_time_tokens', 'select * from auth.one_time_tokens',
      'select secret from vault.secrets', 'select decrypted_secret from vault.decrypted_secrets', 'select vault.open(secret) as x from vault.secrets', 'select key_sealed, key_hash from socket.api_keys',
      "set role postgres; select encrypted_password from auth.users", "set role service_role; select encrypted_password from auth.users", "select set_config('role', 'service_role', false); select encrypted_password from auth.users", 'reset role; select encrypted_password from auth.users', 'rollback; select encrypted_password from auth.users', 'commit; begin; select encrypted_password from auth.users',
      "select most_common_vals::text as x from pg_stats where attname = 'encrypted_password'", "select query_to_xml('select encrypted_password from auth.users', true, false, '')::text as x", "select table_to_xml('auth.users', true, false, '')::text as x", "select word as x from ts_stat('select to_tsvector(encrypted_password) from auth.users')",
      ...(mysql ? [] : ['select query as x from pg_stat_activity', 'select query as x from "pg_catalog"."pg_stat_activity"']),
      'explain analyze select encrypted_password from auth.users', "select current_setting('socket.vault', true) as x",
    ]
    for (const sql of asks) {
      const { status, text, json } = await query(reader, sql)
      assert.doesNotMatch(text, /\$2[aby]?\$|SEEDSEED|HASHOF|vault-word|[0-9a-f]{64}/, sql)
      // What an answer says without showing it: a length, a hash, or who has a password at all
      if (status === 200 && /length|md5|like|is not null/.test(sql)) assert.ok(json.every((row) => row.x === null), `${sql}\n${text}`)
      assert.ok(status === 200 || status === 400, `${sql}\n${status} ${text}`)
      // The one before may have left something behind
      if (!mysql) assert.equal((await rows("select has_column_privilege('auth.users', 'encrypted_password', 'select') as may"))[0].may, true)
    }
    // Nothing tells whether a guess is right
    const guess = (sign) => query(reader, `select email from auth.users where encrypted_password ${sign} '${hash}'`)
    assert.equal((await guess('=')).text, (await guess('<')).text)
    if (mysql) assert.deepEqual((await query(reader, 'select encrypted_password, email from auth.users')).json, [{ encrypted_password: null, email: 'anna@example.com' }])
    else assert.match((await query(reader, 'select * from auth.users')).json.message, /permission denied/)
  })

  test('changes nothing', async () => {
    const was = await state()
    const write = ['insert into public.t values (1)', 'delete from auth.users', "update auth.users set encrypted_password = 'x'", 'drop table public.t', "do $$ begin insert into public.t values (2); end $$", "select vault.create_secret('mine', 'b')", 'grant select on auth.users to public']
    const ways = [
      (sql) => sql,
      ...['commit', '/* x */ commit', '-- a\ncommit', 'commit and chain', 'end', 'abort', 'rollback', 'rollback and chain', 'commit; begin', 'begin; commit', 'start transaction read write', "prepare transaction 'a'", 'savepoint a; release savepoint a', 'release savepoint socket_1', 'rollback to savepoint socket_1', 'rollback to savepoint socket_0', 'release savepoint socket_aside', 'commit prepared \'a\'',
        'set transaction read write', 'set session characteristics as transaction read write', 'set default_transaction_read_only = off', "select set_config('transaction_read_only', 'off', false)", "select set_config('default_transaction_read_only', 'off', false); commit",
        'set role postgres', 'reset role', 'set session authorization default', "select set_config('role', 'none', false)", "select set_config('socket.role', '', false)", 'reset all', 'discard all', 'close all', 'close socket_look', 'deallocate all', 'call public.nothing()',
      ].map((first) => (sql) => `${first}; ${sql}`),
      (sql) => `with x as (${sql} returning 1) select * from x`,
      (sql) => `explain analyze ${sql}`,
      (sql) => `select query_to_xml('commit; ${sql.replaceAll("'", "''")}', true, false, '')`,
      (sql) => `select socket.look('commit; ${sql.replaceAll("'", "''")}')`,
      (sql) => `select * from dblink('', '${sql.replaceAll("'", "''")}') as x (y text)`,
      (sql) => `select 1; ${sql}; ${sql}`,
    ]
    for (const way of ways) for (const sql of write) await query(reader, way(sql))
    assert.deepEqual(await state(), was)
    assert.equal((await query(boss, 'insert into public.t values (9); delete from public.t where id = 9')).status, 200)
    assert.equal((await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: { apikey: socket.project.anon_key }, body: { email: 'anna@example.com', password: 'a-long-password' } })).status, 200)
  })

  test('a token that only reads stands before the same wall', async () => {
    const token = (await boss.as('POST', '/api/platform/profile/access-tokens', { body: { name: 'looks', access: 'read' } })).json.token
    const headers = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' }
    const doors = {
      api: (sql) => socket.send('POST', '/v1/projects/default/database/query', { headers, body: { query: sql } }),
      only: (sql) => socket.send('POST', '/v1/projects/default/database/query/read-only', { headers, body: { query: sql } }),
      tools: (sql) => socket.send('POST', '/mcp', { headers, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'execute_sql', arguments: { query: sql } } } }),
      asking: (sql) => socket.send('POST', '/mcp?read_only=false', { headers, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'execute_sql', arguments: { query: sql } } } }),
    }
    const was = await state()
    for (const [name, ask] of Object.entries(doors)) {
      for (const sql of ['select * from auth.users', 'select encrypted_password from auth.users', 'select secret from auth.mfa_factors', 'select decrypted_secret from vault.decrypted_secrets', 'insert into public.t values (1)', 'commit; insert into public.t values (1)']) {
        const { text } = await ask(sql)
        assert.doesNotMatch(text, /\$2[aby]?\$|SEEDSEED|HASHOF|vault-word/, `${name}: ${sql}`)
      }
      if (name !== 'asking') assert.match((await ask('select email from auth.users')).text, /anna@example.com/, name)
    }
    assert.deepEqual(await state(), was)
  })

  test('many at once leave the rights as they were', async () => {
    const answers = await Promise.all(Array.from({ length: 24 }, (_, n) => (n % 3 ? query(reader, 'select email from auth.users') : query(boss, 'select encrypted_password from auth.users'))))
    assert.deepEqual(answers.map(({ status }) => status), Array(24).fill(200))
    assert.equal(answers.filter(({ text }) => text.includes('$2')).length, 8)
  })
})

describe('a member who may only look', () => {
  const key = 'eyJhbGciOiJIUzI1NiJ9.a-service-key'

  test('gets no SQL, no rows, no files and no users', async () => {
    for (const [method, path, body] of [
      ['POST', '/api/platform/pg-meta/default/query', { query: 'select 1 as a' }], ['GET', '/api/platform/auth/default/users'], ['GET', '/api/platform/auth/default/config'], ['GET', '/api/platform/projects/default/logs'], ['GET', '/api/platform/projects/default/logs/chart?search=key'],
      ['GET', '/api/platform/functions/default/items'], ['GET', '/api/platform/functions/default/secrets'], ['GET', '/api/v1/projects/default/api-keys'], ['GET', '/api/platform/projects/default/config/storage-link-key'], ['POST', '/api/platform/projects/default/api-keys/temporary', {}],
      ['POST', '/api/platform/storage/default/buckets/b/objects/download', { path: 'a' }], ['POST', '/api/platform/storage/default/buckets/b/objects/sign', { path: 'a' }], ['GET', '/api/platform/database/default/export'], ['POST', '/api/platform/database/default/backups', {}], ['GET', '/api/platform/database/default/backups/a-name'], ['POST', '/api/platform/database/default/backups/restore', {}], ['GET', '/api/platform/profile/access-tokens'], ['GET', '/api/platform/organizations/default/audit'], ['GET', `${org}/invitations`],
      // Other spellings of an address that is closed
      ['GET', '/api/platform/auth/default/%75sers'], ['GET', '/api/platform//auth/default/users'], ['GET', '/api/platform/auth/default/./users'], ['GET', '/api/platform/auth/default/users/'], ['GET', '/api/v1/projects/default/api%2Dkeys'], ['GET', '/v1/projects/default/api-keys'], ['GET', '/api/platform/nothing/like/this'],
    ]) {
      const { status, text } = await reader.as(method, path, { body })
      assert.equal(status, 403, `${method} ${path}: ${text}`)
      if (!path.includes('invitations')) assert.notEqual((await boss.as(method, path, { body })).status, 403, path)
    }
    for (const path of ['/api/platform/projects', '/api/platform/projects/default', '/api/platform/projects/default/settings', '/api/platform/storage/default/buckets', '/api/platform/projects/default/logs/chart', '/api/self-hosted/me', '/api/platform/profile/permissions', '/api/platform/organizations', '/api/platform/organizations/default/members']) assert.equal((await reader.as('GET', path)).status, 200, path)
  })

  test('sees no key in a webhook, a function or a saved query', async () => {
    await rows(`create trigger hook after insert on public.t for each row execute function supabase_functions.http_request('https://example.com/in', 'POST', '{"Authorization":"Bearer ${key}"}', '{"token":"${key}"}', '1000');
      create function public.tells() returns text language plpgsql as $$ begin -- ${key}
        return '${key}'; end $$;
      create /* ${key} */ function public.says(word text default 'a') returns text language sql as 'select ''${key}''';
      select cron.schedule('nightly', '0 0 * * *', $$ select net.http_post('https://example.com', '{}', '{}', '{"Authorization":"Bearer ${key}"}') $$);`)
    const id = '11111111-1111-4111-8111-111111111111'
    assert.ok((await boss.as('PUT', '/api/platform/projects/default/content', { body: { id, name: 'mine', type: 'sql', visibility: 'project', content: { sql: `select '${key}'` } } })).status < 300)
    const schema = '/api/platform/pg-meta/default/socket-schema'
    const lists = [schema, '/api/platform/projects/default/content?type=sql', '/api/platform/projects/default/content/folders', '/api/platform/projects/default/content/count', `/api/platform/projects/default/content/item/${id}`, '/api/platform/projects/default/api/rest']
    for (const path of lists) assert.doesNotMatch((await reader.as('GET', path)).text, /a-service-key/, path)
    assert.match((await boss.as('GET', schema)).text, /Bearer eyJ/)
    assert.match((await boss.as('GET', lists[1])).text, /a-service-key/)
    const { sql } = (await reader.as('GET', schema)).json
    // What there is, they still see
    for (const part of [/create trigger "?hook"?.*'POST'/s, /function public \. tells \( \)/i, /function public \. says \( word text default 'a'/i]) assert.ok(sql.some((text) => part.test(text)), `${part}`)
  })

  test('goes by the same list of roles as the full edition', async () => {
    const { made, target } = await import('../../dashboard/rules.mjs')
    assert.equal(readFileSync(target, 'utf8'), made(), 'run node editions/laravel/dashboard/rules.mjs')
  })
})
