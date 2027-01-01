// A rule that is nothing but a query, "using ((select is_admin()))", is what Supabase advises for speed.
// Postgres hands it back in brackets of its own, and without them it is no rule. It has to come through a
// backup, a branch and a bundle as it was, and a backup that lost the brackets has to be read as well.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { mysql, start } from './harness.mjs'

let socket, boss, ann
const wait = (ms) => new Promise((done) => setTimeout(done, ms))
const run = async (ref, query) => {
  const { status, json, text } = await boss.as('POST', `/api/platform/pg-meta/${ref}/query`, { body: { query } })
  assert.equal(status, 200, `${query}: ${text}`)
  return json
}
const rules = (ref = 'default') => run(ref, "select schemaname, tablename, policyname, cmd, qual, with_check from pg_policies where policyname in ('look', 'add', 'change', 'either', 'files', 'lids') order by 1, 2, 3")
/** What the rules do, not only how they are written */
const seen = async () => {
  const ids = async (headers) => ((await socket.send('GET', '/rest/v1/boxes?select=id&order=id', { headers })).json ?? []).map(({ id }) => id)
  const add = async (headers) => (await socket.send('POST', '/rest/v1/boxes', { headers: { ...headers, prefer: 'tx=rollback' }, body: { id: 9 } })).status
  const session = await socket.send('POST', '/auth/v1/token?grant_type=password', { headers: socket.anon, body: { email: ann.email, password: ann.password } })
  const user = socket.as(session.json.access_token)
  return { visitor: [await ids(socket.anon), await add(socket.anon)], user: [await ids(user), await add(user)] }
}
const expected = { visitor: [[], 401], user: [[1, 2], 201] }

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  ann = await socket.user('ann@example.com')
  await run('default', `
    create table public.boxes (id integer primary key);
    insert into public.boxes values (1), (2);
    create function public.known() returns boolean language sql stable security definer as $$ select auth.uid() is not null $$;
    create policy "look" on public.boxes for select to public using ((select public.known()));
    create policy "add" on public.boxes for insert to public with check ((select public.known()));
    create policy "change" on public.boxes for update to authenticated using ((select (auth.uid() is not null))) with check ((select public.known()));
    create policy "either" on public.boxes as restrictive for delete to public using ((select public.known()) and id > 1);
    create policy "files" on storage.objects for select to public using ((select public.known()));`)
})
after(() => socket.stop())

const backups = '/api/platform/database/default/backups'
const done = async () => {
  for (const until = Date.now() + 60_000; Date.now() < until; await wait(200)) {
    const { socket: now } = (await boss.as('GET', backups)).json
    if (now.running) continue
    assert.equal(now.job.state, 'done', now.job.error)
    return now
  }
  throw new Error('it never ended')
}

test('the rules do what they say', async () => assert.deepEqual(await seen(), expected))

test('a backup brings them back, and the restore can be undone', async () => {
  const was = await rules()
  assert.equal(was.length, 5)
  assert.equal((await boss.as('POST', backups)).status, 202)
  const { name } = (await done()).backups[0]
  await run('default', 'drop table public.boxes cascade; drop policy "files" on storage.objects')
  assert.equal((await boss.as('POST', `${backups}/restore`, { body: { name, target: 'in-place', confirm: 'default' } })).status, 202)
  await done()
  assert.deepEqual(await rules(), was)
  assert.deepEqual(await seen(), expected)
  assert.equal((await boss.as('PUT', `${backups}/restore`)).status, 202)
  await done()
  assert.equal(Number((await run('default', "select count(*) as n from pg_policies where policyname = 'look'"))[0].n), 0)
  assert.equal((await boss.as('POST', `${backups}/restore`, { body: { name, target: 'in-place', confirm: 'default' } })).status, 202)
  await done()
  assert.deepEqual(await rules(), was)
})

test('a branch has them, and a merge brings a new one', async () => {
  const made = await boss.as('POST', '/api/v1/projects/default/branches', { body: { branch_name: 'try' } })
  assert.equal(made.status, 201, made.text)
  let one
  for (const until = Date.now() + 60_000; Date.now() < until; await wait(200)) {
    one = (await boss.as('GET', '/api/v1/projects/default/branches')).json.find(({ id }) => id === made.json.id)
    if (!['CREATING_PROJECT', 'RUNNING_MIGRATIONS'].includes(one.status)) break
  }
  assert.equal(one.status, 'MIGRATIONS_PASSED', one.status_detail)
  assert.deepEqual(await rules(one.project_ref), await rules())
  await run(one.project_ref, 'create table public.lids (id integer primary key); create policy "lids" on public.lids for all to public using ((select public.known())); alter policy "look" on public.boxes using ((select public.known()) or id = 7)')
  const at = `/api/platform/projects/default/branches/${one.id}/merge`
  const plan = (await boss.as('GET', `${at}?direction=merge&resolutions=%7B%7D`)).json
  const merged = await boss.as('POST', at, { body: { direction: 'merge', hash: plan.plan.hash, confirmed: plan.plan.steps.filter((step) => step.destructive).map((step) => step.id) } })
  assert.equal(merged.status, 200, merged.text)
  assert.deepEqual(await rules(one.project_ref), await rules())
  assert.equal((await rules()).length, 6)
  assert.deepEqual(await seen(), expected)
  await boss.as('DELETE', `/api/v1/branches/${one.id}`)
})

test('a bundle carries them, also one whose brackets were lost', async () => {
  const was = await rules()
  const { json: bundle } = await socket.send('GET', '/socket/v1/admin/export?seed=true', { headers: socket.service })
  const put = (files) => socket.send('POST', '/socket/v1/admin/import?mode=replace', { headers: socket.service, body: { format: 1, files } })
  const back = await put(bundle.files)
  assert.equal(back.status, 200, back.text)
  assert.deepEqual(await rules(), was)
  // As packages before 40 wrote it on Postgres
  const lost = (text) => text.replace(/(using|with check) \(\(( ?select [^()]*\(\)(?: AS \w+)?)\)\)/gi, '$1 ($2)')
  const files = { ...bundle.files, 'schema/postgres.sql': lost(bundle.files['schema/postgres.sql']) }
  assert.notEqual(files['schema/postgres.sql'], bundle.files['schema/postgres.sql'])
  assert.match(files['schema/postgres.sql'], /using \( ?select/i)
  const old = await put(files)
  assert.equal(old.status, 200, old.text)
  if (mysql) {
    // MySQL keeps the words of a rule, and its own way of writing them
    assert.deepEqual((await rules()).map(({ policyname }) => policyname), was.map(({ policyname }) => policyname))
  } else assert.deepEqual(await rules(), was)
  assert.deepEqual(await seen(), expected)
})
