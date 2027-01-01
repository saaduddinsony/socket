// Moving rows and users in without waking the triggers of the project
import { createHmac, randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { offers, requires } from '../src/capabilities.mjs'
import { anonClient, call, createUser, deleteUser } from '../src/clients.mjs'
import { serviceKey } from '../src/env.mjs'

const admin = (path, options = {}) => call(`/socket/v1/admin${path}`, { key: serviceKey, ...options })
const apply = async (sql) => {
  const done = await admin('/schema/apply', { method: 'POST', body: { sql } })
  expect(done.status, done.text).toBe(200)
}
const attempt = (sql) => admin('/schema/apply', { method: 'POST', body: { sql } })
const write = (body) => admin('/rows', { method: 'POST', body })
const quiet = async (body) => {
  const done = await write({ quiet: true, ...body })
  expect(done.status, done.text).toBe(200)
  return done.json
}
const read = async (table) => (await admin(`/rows?table=${table}`)).json.rows
const told = async () => (await read('conf_quiet.log')).map((row) => row.what)

/** The six digits that an authenticator app would show now */
const digits = (secret) => {
  const bits = [...secret.replace(/=+$/, '')].map((one) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(one).toString(2).padStart(5, '0')).join('')
  const key = Buffer.from(bits.match(/.{8}/g).map((byte) => parseInt(byte, 2)))
  const count = Buffer.alloc(8)
  count.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 30000)))
  const hash = createHmac('sha1', key).update(count).digest()
  return String((hash.readUInt32BE(hash[19] & 15) & 0x7fffffff) % 1e6).padStart(6, '0')
}

const made = `
create schema conf_quiet;
create table conf_quiet.log (id bigint generated always as identity primary key, what text);
create table conf_quiet.people (id int primary key, name text not null, boss int references conf_quiet.people (id), team int, big bigint, shout text generated always as (upper(name)) stored);
create table conf_quiet.teams (id int primary key, size numeric(40, 20), lead int references conf_quiet.people (id));
alter table conf_quiet.people add constraint people_team_fkey foreign key (team) references conf_quiet.teams (id);
create table conf_quiet.notes (id bigint generated always as identity primary key, person int not null references conf_quiet.people (id) on delete cascade, body text);
alter table conf_quiet.notes enable row level security;
create policy mine on conf_quiet.notes for select to authenticated using (false);
create function conf_quiet.tell() returns trigger language plpgsql security definer as $$ begin insert into conf_quiet.log (what) values (tg_table_name || ' ' || tg_op); return new; end $$;
create function conf_quiet.change() returns trigger language plpgsql as $$ begin new.name := 'changed'; return new; end $$;
create trigger tell after insert on conf_quiet.people for each row execute function conf_quiet.tell();
create trigger tell_once after insert on conf_quiet.people for each statement execute function conf_quiet.tell();
create trigger change before insert on conf_quiet.people for each row execute function conf_quiet.change();
create trigger tell after insert on conf_quiet.notes for each row execute function conf_quiet.tell();
`

const gone = async () => {
  await attempt('drop trigger conf_quiet_profile on auth.users')
  await attempt('drop schema if exists conf_quiet cascade')
}

describe('moving in quietly', () => {
  beforeAll(async () => {
    if (!(await offers('admin.quiet'))) return
    await gone()
  })
  afterAll(async () => {
    if (await offers('admin.quiet')) await gone()
  })

  test('no trigger of the project runs, and without "quiet" they all do', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    const answer = await quiet({ table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann' }, { id: 2, name: 'Ben', boss: 1 }] })
    expect(answer).toMatchObject({ quiet: true, inserted: 2, skipped: 0, waiting: [], parts: [{ table: 'conf_quiet.people', silenced: ['change', 'tell', 'tell_once'] }] })
    expect(await told()).toEqual([])
    expect(await read('conf_quiet.people')).toMatchObject([{ id: 1, name: 'Ann', shout: 'ANN' }, { id: 2, name: 'Ben', boss: 1, shout: 'BEN' }])
    // The next one wakes them again
    expect((await write({ table: 'conf_quiet.people', rows: [{ id: 3, name: 'Cay' }] })).status).toBe(200)
    expect((await told()).sort()).toEqual(['people INSERT', 'people INSERT'])
    expect((await read('conf_quiet.people'))[2].name).toBe('changed')
  })

  test('rows that point at each other go in together, in one table and in two', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    expect(await quiet({ table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann', boss: 2 }, { id: 2, name: 'Ben', boss: 1 }] })).toMatchObject({ inserted: 2, waiting: [] })
    const both = await quiet({ parts: [{ table: 'conf_quiet.people', rows: [{ id: 3, name: 'Cay', team: 7 }] }, { table: 'conf_quiet.teams', rows: [{ id: 7, lead: 3 }] }] })
    expect(both).toMatchObject({ inserted: 2, waiting: [], parts: [{ table: 'conf_quiet.people', inserted: 1 }, { table: 'conf_quiet.teams', inserted: 1 }] })
    expect((await read('conf_quiet.people')).map((row) => [row.id, row.boss, row.team])).toEqual([[1, 2, null], [2, 1, null], [3, null, 7]])
  })

  test('a row whose link leads nowhere yet is named and not written, and goes in later', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    const first = await quiet({ parts: [{ table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann', boss: 2 }, { id: 5, name: 'Eve' }, { id: 6, name: 'Fay', boss: 1 }] }, { table: 'conf_quiet.notes', rows: [{ id: 1, person: 6, body: 'a' }, { id: 2, person: 5, body: 'b' }] }] })
    expect(first.inserted).toBe(2)
    expect(first.waiting.map((one) => [one.part, one.row, one.to.replace(/^conf_quiet\./, '')])).toEqual([[0, 0, 'people'], [0, 2, 'people'], [1, 0, 'people']])
    expect((await read('conf_quiet.people')).map((row) => row.id)).toEqual([5])
    const second = await quiet({ parts: [{ table: 'conf_quiet.notes', rows: [{ id: 1, person: 6, body: 'a' }] }, { table: 'conf_quiet.people', rows: [{ id: 6, name: 'Fay', boss: 1 }, { id: 2, name: 'Ben', boss: 1 }, { id: 1, name: 'Ann', boss: 2 }] }] })
    expect(second).toMatchObject({ inserted: 4, waiting: [] })
    expect(await told()).toEqual([])
    // The counter goes on after the highest id
    expect((await write({ table: 'conf_quiet.notes', rows: [{ person: 1, body: 'c' }] })).status).toBe(200)
    expect((await read('conf_quiet.notes')).map((row) => row.id)).toEqual([1, 2, 3])
  })

  test('a page goes in whole or not at all', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    expect((await write({ quiet: true, table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann' }, { id: 1, name: 'Twin' }] })).status).toBe(422)
    expect((await write({ quiet: true, table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann' }, { id: 2, name: null }] })).status).toBe(422)
    expect((await write({ quiet: true, table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann', shout: 'X' }] })).status).toBe(400)
    expect((await write({ quiet: true, parts: [{ table: 'conf_quiet.teams', rows: [] }, { table: 'conf_quiet.teams', rows: [] }] })).status).toBe(400)
    expect(await read('conf_quiet.people')).toEqual([])
    await quiet({ table: 'conf_quiet.people', rows: [{ id: 1, name: 'Ann' }] })
    expect(await quiet({ table: 'conf_quiet.people', on_conflict: 'skip', rows: [{ id: 1, name: 'Other' }, { id: 2, name: 'Ben', boss: 1 }] })).toMatchObject({ inserted: 1, skipped: 1, waiting: [] })
    expect((await read('conf_quiet.people'))[0].name).toBe('Ann')
    // Triggers are awake after a page that failed
    await write({ table: 'conf_quiet.people', rows: [{ id: 9, name: 'Ida' }] })
    expect((await told()).length).toBe(2)
  })

  test('a trigger that calls out does not call, and a link of two columns is looked up as a whole', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    await apply(`
create table conf_quiet.places (country text, code int, primary key (country, code));
create table conf_quiet.visits (id int primary key, country text, code int, foreign key (country, code) references conf_quiet.places (country, code));
create function conf_quiet.call() returns trigger language plpgsql security definer as $$ begin perform net.http_post(url := 'http://127.0.0.1:9/', body := '{}'::jsonb); insert into conf_quiet.log (what) values ('called'); return new; end $$;
create trigger call after insert on conf_quiet.visits for each row execute function conf_quiet.call();
create trigger hook after insert on conf_quiet.visits for each row execute function supabase_functions.http_request('http://127.0.0.1:9/', 'POST', '{}', '{}', '1000');`)
    const answer = await quiet({
      parts: [
        { table: 'conf_quiet.visits', rows: [{ id: 1, country: 'bd', code: 1 }, { id: 2, country: 'bd', code: 2 }, { id: 3, country: 'pk', code: 1 }, { id: 4, country: 'pk' }] },
        { table: 'conf_quiet.places', rows: [{ country: 'bd', code: 1 }, { country: 'pk', code: 2 }] },
      ],
    })
    expect(answer.waiting.map((one) => one.row)).toEqual([1, 2])
    expect((await read('conf_quiet.visits')).map((row) => row.id)).toEqual([1, 4])
    expect(await told()).toEqual([])
  })

  test('a long chain of rows goes in whole, or waits whole for its first one', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    const chain = Array.from({ length: 1200 }, (_, index) => ({ id: index + 2, name: `n${index}`, boss: index + 1 })).reverse()
    const first = await quiet({ table: 'conf_quiet.people', rows: chain })
    expect(first.inserted).toBe(0)
    expect(first.waiting).toHaveLength(1200)
    expect(await quiet({ table: 'conf_quiet.people', rows: [...chain, { id: 1, name: 'head' }] })).toMatchObject({ inserted: 1201, waiting: [] })
  })

  test('what others write at the same moment wakes the triggers as always', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    const pages = [1, 2, 3].map((page) =>
      quiet({ table: 'conf_quiet.people', rows: Array.from({ length: 1500 }, (_, index) => ({ id: page * 10000 + index, name: 'moved' })) }))
    const others = Array.from({ length: 12 }, (_, index) => write({ table: 'conf_quiet.people', rows: [{ id: index + 1, name: 'typed' }] }))
    for (const page of await Promise.all(pages)) expect(page.inserted).toBe(1500)
    for (const other of await Promise.all(others)) expect(other.status, other.text).toBe(200)
    expect(await told()).toHaveLength(24)
    const names = (await read('conf_quiet.people&limit=5000')).map((row) => row.name)
    expect(names.filter((name) => name === 'changed')).toHaveLength(12)
    expect(names.filter((name) => name === 'moved')).toHaveLength(4500)
  })

  test('a whole number of any size arrives as it was', async (context) => {
    await requires(context, 'admin.quiet')
    await gone()
    await apply(made)
    await apply("insert into conf_quiet.people (id, name, big) values (1, 'Ann', 9007199254740993)")
    const sent = (await admin('/rows?table=conf_quiet.people')).text
    expect(sent).toContain('9007199254740993')
    const answer = await fetch(new URL('/socket/v1/admin/rows', process.env.SOCKET_URL + '/').href.replace('/socket/v1', `${new URL(process.env.SOCKET_URL).pathname.replace(/\/$/, '')}/socket/v1`), {
      method: 'POST', headers: { apikey: serviceKey, authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json' },
      body: '{"quiet":true,"parts":[{"table":"conf_quiet.people","rows":[{"id":2,"name":"Ben","big":9007199254740993}]},{"table":"conf_quiet.teams","rows":[{"id":1,"size":12345678901234.12345678901234567890}]}]}',
    })
    expect(answer.status).toBe(200)
    expect((await admin('/rows?table=conf_quiet.people')).text.match(/9007199254740993/g)).toHaveLength(2)
    expect((await admin('/rows?table=conf_quiet.teams')).text).toContain('12345678901234.1234567890123456789')
  })

  test('who had a second step is named when they arrive without it', async (context) => {
    await requires(context, 'admin.quiet', 'admin.users')
    const ann = await createUser('steps')
    try {
      const { data: factor, error } = await ann.client.auth.mfa.enroll({ factorType: 'totp' })
      expect(error).toBeNull()
      const find = async () => {
        for (let after = '', page; page !== null; after = `&after=${page}`) {
          const { json } = await admin(`/users?limit=500${after}`)
          const user = json.users.find((one) => one.id === ann.id)
          if (user) return user
          page = json.next
        }
      }
      // One that was never finished protects nothing
      expect((await find()).left_behind).toBeUndefined()
      const { error: wrong } = await ann.client.auth.mfa.challengeAndVerify({ factorId: factor.id, code: digits(factor.totp.secret) })
      expect(wrong).toBeNull()
      const user = await find()
      expect(user.left_behind).toEqual({ second_steps: ['totp'] })
      expect(JSON.stringify(user)).not.toContain(factor.totp.secret)

      await deleteUser(ann.id)
      const came = await admin('/users', { method: 'POST', body: { quiet: true, users: [user] } })
      expect(came.json, came.text).toMatchObject({ imported: 1, without_second_step: [ann.id], without_passkeys: [] })
      // This is why: the password alone is enough now
      const client = anonClient()
      expect((await client.auth.signInWithPassword({ email: ann.email, password: ann.password })).error).toBeNull()
      const { data: level } = await client.auth.mfa.getAuthenticatorAssuranceLevel()
      expect(level).toMatchObject({ currentLevel: 'aal1', nextLevel: 'aal1' })
    } finally {
      await deleteUser(ann.id).catch(() => {})
    }
  })

  test('an export names the webhooks that may hold a key, and not what they hold', async (context) => {
    await requires(context, 'admin.quiet', 'admin.export')
    await gone()
    await apply(made)
    const hook = (name, url, headers, more = '{}') =>
      `create trigger ${name} after insert on conf_quiet.notes for each row execute function supabase_functions.http_request('${url}', 'POST', '${headers}', '${more}', '1000');`
    await apply([
      hook('plain', 'https://example.com/a', '{"Content-Type":"application/json"}'),
      hook('with_header', 'https://example.com/a', '{"Content-Type":"application/json","X-Secret":"hunter2"}'),
      hook('with_address', 'https://example.com/a?token=hunter3', '{}'),
      hook('with_more', 'https://example.com/a', '{}', '{"key":"hunter4"}'),
    ].join('\n'))
    const bundle = (await admin('/export?schemas=conf_quiet')).json
    const place = { schema: 'conf_quiet', table: 'notes' }
    expect(bundle.may_hold_keys).toEqual([
      { ...place, trigger: 'with_address', headers: [], address: true },
      { ...place, trigger: 'with_header', headers: ['X-Secret'], address: false },
      { ...place, trigger: 'with_more', headers: [], address: true },
    ])
    expect(bundle.files['socket.toml']).toContain('webhooks_that_may_hold_keys = ["conf_quiet.notes.with_address","conf_quiet.notes.with_header","conf_quiet.notes.with_more"]'.replaceAll('","', bundle.files['socket.toml'].includes('", "conf_quiet') ? '", "' : '","'))
    expect(bundle.files['socket.toml'] + JSON.stringify(bundle.may_hold_keys)).not.toContain('hunter')
  })

  test('the text of a function moves as it was written, also where it reads like a line of a dump', async (context) => {
    await requires(context, 'admin.quiet', 'admin.export', 'admin.import')
    await gone()
    const body = "\nSET row_security = off;\nSET transaction_timeout = 0;\nCREATE SCHEMA app_kept;\n\\restrict abc\n-- Dumped by pg_dump version 17\n"
    await apply(`create schema conf_quiet; create table conf_quiet.lines (id int primary key, said text default '${body}'); create function conf_quiet.line() returns text language sql as $f$ select '${body}'::text $f$;`)
    const files = (await admin('/export?schemas=conf_quiet')).json.files
    await apply('drop schema conf_quiet cascade')
    const came = await admin('/import', { method: 'POST', body: { format: 1, files } })
    expect(came.status, came.text).toBe(200)
    await apply('insert into conf_quiet.lines (id) values (1); insert into conf_quiet.lines (id, said) values (2, conf_quiet.line())')
    expect((await read('conf_quiet.lines')).map((row) => row.said)).toEqual([body, body])
  })

  test('the profile that a trigger on the users makes is not made a second time', async (context) => {
    await requires(context, 'admin.quiet', 'admin.users')
    await gone()
    await apply(made)
    await apply('create table conf_quiet.profiles (id uuid primary key references auth.users (id) on delete cascade, name text); create function conf_quiet.profile() returns trigger language plpgsql security definer as $$ begin insert into conf_quiet.profiles (id, name) values (new.id, \'made here\'); return new; end $$; create trigger conf_quiet_profile after insert on auth.users for each row execute function conf_quiet.profile();')
    const user = (left) => ({ id: randomUUID(), email: `quiet-${randomUUID()}@example.com`, encrypted_password: null, identities: [{ provider: 'email', provider_id: randomUUID(), identity_data: {} }], ...left })
    const users = [user({ left_behind: { second_steps: ['totp'], passkeys: 2 } }), user(), user({ left_behind: { passkeys: 1 } })]
    try {
      // First the profiles: they wait for their users
      const profiles = users.map((one) => ({ id: one.id, name: 'the real one' }))
      expect((await quiet({ table: 'conf_quiet.profiles', rows: profiles })).waiting).toHaveLength(3)
      const came = await admin('/users', { method: 'POST', body: { quiet: true, users } })
      expect(came.json, came.text).toMatchObject({ imported: 3, skipped: 0, without_second_step: [users[0].id] })
      expect(came.json.without_passkeys.sort()).toEqual([users[0].id, users[2].id].sort())
      expect(await read('conf_quiet.profiles')).toEqual([])
      expect(await quiet({ table: 'conf_quiet.profiles', rows: profiles })).toMatchObject({ inserted: 3, waiting: [] })
      expect((await read('conf_quiet.profiles')).map((row) => row.name)).toEqual(['the real one', 'the real one', 'the real one'])
      const loud = user()
      users.push(loud)
      await admin('/users', { method: 'POST', body: { users: [loud] } })
      expect((await read('conf_quiet.profiles')).find((row) => row.id === loud.id).name).toBe('made here')
    } finally {
      for (const one of users) await call(`/auth/v1/admin/users/${one.id}`, { method: 'DELETE', key: serviceKey })
    }
  })
})
