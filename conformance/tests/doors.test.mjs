// The ways round a project's row rules. A visitor and two people signed in ask the Data API every
// kind of question about rows that aren't theirs, and try to write them. Each answer is compared
// with the one that PostgREST and Postgres give, kept in fixture/doors/answers.json. To write that
// file anew, run this against the full edition with SOCKET_WRITE_ANSWERS=<where to>.
import { readFile, writeFile } from 'node:fs/promises'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { offers } from '../src/capabilities.mjs'
import { anonClient, call } from '../src/clients.mjs'
import { anonKey, serviceKey } from '../src/env.mjs'

const file = (name) => new URL(`../fixture/doors/${name}`, import.meta.url)
const admin = (path, options = {}) => call(`/socket/v1/admin${path}`, { key: serviceKey, ...options })
const apply = async (sql) => {
  const done = await admin('/schema/apply', { method: 'POST', body: { sql } })
  if (done.status !== 200) throw new Error(`${sql.slice(0, 200)}: ${done.text}`)
}
const writing = process.env.SOCKET_WRITE_ANSWERS
const ann = '00000000-0000-4000-8000-0000000000a1'
const bob = '00000000-0000-4000-8000-0000000000b1'
const password = 'made-up-password'
const hash = '$2y$04$ZKTrQLBA4yuWcZLH4ntiC.gMPn7X8h53RgYc2gzowzF7qcojNgp16'
const people = { visitor: {}, ann: {}, bob: {} }

const notes = 'conf_door_notes'
const reads = [
  // What there is, and what is counted
  `${notes}?select=id&order=id`, `${notes}?select=*&order=id`, `${notes}?select=id,title,state&order=title.desc`, `${notes}?select=id,secret`, `${notes}?select=id,owner&order=id`,
  'conf_door_codes?select=*', 'conf_door_teams?select=*&order=id', 'conf_door_members?select=*', 'conf_door_comments?select=*&order=id', 'conf_door_stars?select=*&order=note_id', 'conf_door_list?select=*&order=id', 'conf_door_list?select=id,secret', 'conf_door_all?select=id&order=id', 'conf_door_all?select=id,secret&order=id',
  // Asking for a row that isn't there to see
  ...['eq.Zoe draft', 'eq.Bob draft', 'eq.Nothing', 'like.Zoe*', 'ilike.*DRAFT', 'match.^Zoe', 'neq.Ann draft', 'gt.Bob', 'in.("Zoe draft","Ann draft")', 'not.eq.Bob public', 'is.null', 'fts.zoe'].map((is) => `${notes}?select=id&title=${is}&order=id`),
  `${notes}?select=id&or=(id.eq.7,title.eq.Ann draft)&order=id`, `${notes}?select=id&not.and=(id.lt.5,state.eq.draft)&order=id`, `${notes}?select=id&id=eq.7`, `${notes}?select=id&id=gt.0&limit=1&offset=3&order=id`,
  // By a column that isn't theirs to read
  `${notes}?select=id&secret=eq.zoe-secret-7`, `${notes}?select=id&secret=like.b*`, `${notes}?select=id&order=secret`, `${notes}?select=id&or=(secret.eq.x,id.eq.6)`, `${notes}?select=id&place=gt.0&order=id`, `${notes}?select=id&order=place.desc,id`, `${notes}?select=s:secret`, `${notes}?select=id,secret::text`,
  // Added up
  `${notes}?select=count()`, `${notes}?select=state,count()&order=state`, `${notes}?select=state,count()&order=state.desc`, `${notes}?select=place.sum()`, `${notes}?select=secret.max()`,
  // Across links, both ways
  `${notes}?select=id,conf_door_teams(name)&order=id`, `${notes}?select=id,conf_door_codes(code)&order=id`, `${notes}?select=id,conf_door_codes!inner(id)&order=id`, `${notes}?select=id,conf_door_codes!inner(id)&conf_door_codes.code=eq.code-two&order=id`,
  `${notes}?select=id,conf_door_codes()&conf_door_codes=not.is.null&order=id`, `${notes}?select=id,conf_door_codes()&conf_door_codes=is.null&order=id`, `${notes}?select=id,...conf_door_codes(code)&order=id`, `${notes}?select=id,conf_door_codes(code)&order=conf_door_codes(code),id`,
  `${notes}?select=id,conf_door_comments(id,body)&order=id&conf_door_comments.order=id`, `${notes}?select=id,conf_door_comments!inner(id)&conf_door_comments.body=like.*draft&order=id`, `${notes}?select=id,conf_door_stars(user_id)&order=id&conf_door_stars.order=user_id`, `${notes}?select=id,conf_door_comments(count)&order=id`,
  `conf_door_comments?select=id,${notes}(id,title)&order=id`, `conf_door_comments?select=id,${notes}!inner(id,conf_door_teams(name))&order=id`, `conf_door_comments?select=id,${notes}(secret)&order=id`, `conf_door_comments?select=id&${notes}.title=eq.Zoe draft&order=id`,
  `conf_door_teams?select=id,${notes}(id)&order=id&${notes}.order=id`, `conf_door_teams?select=id,conf_door_members(user_id)&order=id`, `conf_door_teams?select=id,${notes}!inner(id)&${notes}.state=eq.draft&order=id&${notes}.order=id`, `conf_door_codes?select=id,${notes}(id)`,
  // Through functions
  'rpc/conf_door_found?word=%25&select=id,title&order=id', 'rpc/conf_door_found?word=Zoe%25&select=id', 'rpc/conf_door_found?word=%25&select=id,secret&order=id', 'rpc/conf_door_found?word=%25&secret=like.b*&select=id', 'rpc/conf_door_count', 'rpc/conf_door_role?team=2', 'rpc/conf_door_role?team=3', 'rpc/conf_door_secret?nr=6', 'rpc/conf_door_secret?nr=7',
]
const counted = [`${notes}?select=id`, `${notes}?select=id&title=eq.Zoe draft`, `${notes}?select=id&limit=1&order=id`, `${notes}?select=id&offset=50`, 'conf_door_codes?select=id', `${notes}?select=id,conf_door_codes!inner(id)`]

// PostgREST comes with sums switched off. An install may add up, but only rows and columns that whoever asks may read
const refused = { code: '42501', details: null, hint: null, message: `permission denied for table ${notes}` }
const byState = (who, list) => ({
  [`${who} GET ${notes}?select=count()`]: { status: 200, body: [{ count: list.reduce((sum, [, count]) => sum + count, 0) }] },
  [`${who} GET ${notes}?select=state,count()&order=state`]: { status: 200, body: list.map(([state, count]) => ({ state, count })) },
  [`${who} GET ${notes}?select=state,count()&order=state.desc`]: { status: 200, body: list.map(([state, count]) => ({ state, count })).reverse() },
  [`${who} GET ${notes}?select=secret.max()`]: { status: who === 'visitor' ? 401 : 403, body: refused },
})
const sums = {
  ...byState('visitor', [['public', 1]]), ...byState('ann', [['draft', 1], ['public', 1], ['shared', 2]]), ...byState('bob', [['draft', 1], ['public', 1], ['shared', 3]]),
  [`visitor GET ${notes}?select=place.sum()`]: { status: 401, body: refused }, [`ann GET ${notes}?select=place.sum()`]: { status: 200, body: [{ sum: 130 }] }, [`bob GET ${notes}?select=place.sum()`]: { status: 200, body: [{ sum: 200 }] },
}

const note = (more) => ({ id: 20, team_id: 1, owner: ann, title: 'New', state: 'draft', place: 1, ...more })
const back = { Prefer: 'return=representation' }
const merge = { Prefer: 'resolution=merge-duplicates' }
const pass = { Prefer: 'resolution=ignore-duplicates' }
const plain = `${notes}?select=id,title,state,owner`
/** who, what they send. Each begins with the same rows */
const writes = [
  // New rows, and what an error tells
  ['visitor', 'POST', notes, note()], ['ann', 'POST', notes, note()], ['ann', 'POST', plain, note(), back], ['ann', 'POST', notes, note(), back], ['ann', 'POST', notes, note({ owner: bob })], ['ann', 'POST', notes, note({ state: 'locked' })],
  ['ann', 'POST', notes, note({ id: 7 })], ['ann', 'POST', notes, note({ title: 'Zoe draft' })], ['ann', 'POST', notes, note({ id: 7, owner: bob })], ['ann', 'POST', notes, note({ code_id: 2 })], ['ann', 'POST', notes, note({ code_id: 99 })], ['ann', 'POST', notes, note({ team_id: 3 })], ['ann', 'POST', notes, note({ team_id: 99 })],
  ['ann', 'POST', notes, note({ place: 200, secret: 'mine' })], ['ann', 'POST', notes, note({ title: null, secret: 'mine' })], ['ann', 'POST', notes, [note(), note({ id: 21, title: 'Two', owner: bob })]], ['ann', 'POST', notes, note({ place: 'many' })], ['ann', 'POST', notes, note({ nothing: 1 })],
  ['ann', 'POST', 'conf_door_codes', { id: 3, code: 'mine' }], ['ann', 'POST', 'conf_door_teams', { id: 9, name: 'Mine', owner: ann }], ['ann', 'POST', 'conf_door_list', { id: 30, title: 'x' }], ['visitor', 'POST', 'conf_door_comments', { id: 9, note_id: 6, author: ann }],
  ['ann', 'POST', 'conf_door_comments', { id: 9, note_id: 6, author: ann, body: 'hi' }], ['ann', 'POST', 'conf_door_comments', { id: 9, note_id: 7, author: ann, body: 'hi' }], ['ann', 'POST', 'conf_door_comments', { id: 9, note_id: 99, author: ann, body: 'hi' }], ['ann', 'POST', 'conf_door_comments', { id: 3, note_id: 6, author: ann }],
  ['ann', 'POST', 'conf_door_stars', { note_id: 7, user_id: ann }], ['ann', 'POST', 'conf_door_stars', { note_id: 99, user_id: ann }], ['ann', 'POST', 'conf_door_stars', { note_id: 2, user_id: bob }],
  // Somebody else's row in the way
  ['ann', 'POST', notes, note({ id: 7, title: 'Taken' }), merge], ['ann', 'POST', notes, note({ id: 3, title: 'Taken' }), { Prefer: 'resolution=merge-duplicates,return=representation' }], ['ann', 'POST', notes, note({ id: 4, title: 'Taken', state: 'shared' }), merge], ['ann', 'POST', notes, note({ id: 7 }), pass], ['ann', 'POST', plain, note({ id: 7 }), { Prefer: 'resolution=ignore-duplicates,return=representation' }],
  ['ann', 'POST', 'conf_door_stars', { note_id: 6, user_id: bob }, merge], ['ann', 'POST', 'conf_door_stars', [{ note_id: 2, user_id: ann }, { note_id: 1, user_id: ann }], merge], ['ann', 'POST', `${notes}?on_conflict=title`, note({ id: 22, title: 'Zoe draft' }), merge], ['ann', 'POST', `${notes}?on_conflict=title`, note({ id: 22, title: 'Zoe draft' }), pass], ['ann', 'POST', `${notes}?columns=id,team_id,owner,title,state,place`, note({ id: 1, title: 'Mine still' }), merge],
  // Changes, also into a rule and out of it
  ['visitor', 'PATCH', `${notes}?id=eq.6`, { title: 'x' }], ['ann', 'PATCH', `${notes}?id=eq.1`, { title: 'Changed' }], ['ann', 'PATCH', `${plain}&id=eq.1`, { title: 'Changed' }, back], ['ann', 'PATCH', `${notes}?id=eq.1`, { title: 'Changed' }, back], ['ann', 'PATCH', `${notes}?id=eq.7`, { title: 'x' }], ['ann', 'PATCH', `${plain}&id=eq.3`, { title: 'x' }, back],
  ['ann', 'PATCH', `${notes}?id=eq.1`, { owner: bob }], ['ann', 'PATCH', `${notes}?id=eq.1`, { state: 'locked' }], ['ann', 'PATCH', `${notes}?id=eq.4`, { state: 'public' }], ['ann', 'PATCH', `${notes}?id=eq.4`, { state: 'draft' }], ['ann', 'PATCH', `${notes}?id=eq.4`, { owner: ann }], ['ann', 'PATCH', `${notes}?id=eq.4`, { team_id: 2 }], ['ann', 'PATCH', `${plain}&id=eq.4`, { team_id: 2 }, back],
  ['ann', 'PATCH', `${notes}?id=eq.6`, { title: 'x' }], ['bob', 'PATCH', `${notes}?id=eq.2`, { title: 'x' }], ['bob', 'PATCH', `${notes}?id=eq.2`, { owner: bob }], ['ann', 'PATCH', `${notes}?id=gt.0`, { place: 99 }], ['ann', 'PATCH', `${notes}?id=gt.0`, { place: 200 }], ['ann', 'PATCH', `${notes}?id=eq.1`, { title: 'Zoe draft' }], ['ann', 'PATCH', `${notes}?id=eq.1`, { code_id: 2 }], ['ann', 'PATCH', `${notes}?id=eq.1`, { id: 7 }],
  ['ann', 'PATCH', `${notes}?secret=like.zoe*`, { place: 1 }], ['ann', 'PATCH', `${notes}?id=eq.1`, { secret: 'new' }], ['ann', 'PATCH', `${notes}?id=eq.1&select=id,secret`, { secret: 'new' }, back], ['ann', 'PATCH', `${notes}?title=eq.Zoe draft`, { place: 1 }, { Prefer: 'count=exact' }], ['ann', 'PATCH', 'conf_door_stars?note_id=eq.6', { user_id: bob }], ['ann', 'PATCH', 'conf_door_stars?note_id=eq.2', { note_id: 7 }], ['ann', 'PATCH', 'conf_door_teams?id=eq.1', { name: 'x' }], ['ann', 'PATCH', 'conf_door_members?team_id=eq.1', { role: 'x' }],
  // Removals
  ['visitor', 'DELETE', `${notes}?id=eq.6`], ['ann', 'DELETE', `${notes}?id=gt.0`], ['ann', 'DELETE', `${plain}&id=gt.0`, undefined, back], ['ann', 'DELETE', `${notes}?id=eq.7`, undefined, { Prefer: 'count=exact' }], ['ann', 'DELETE', `${notes}?id=eq.2`], ['bob', 'DELETE', `${notes}?title=like.*draft`, undefined, { Prefer: 'count=exact' }], ['ann', 'DELETE', 'conf_door_stars?note_id=gt.0'], ['ann', 'DELETE', 'conf_door_comments?id=eq.1'], ['ann', 'DELETE', 'conf_door_codes?id=eq.1'],
  // Functions that write for the service only through the rules of whoever calls
  ['ann', 'POST', 'rpc/conf_door_found', { word: 'Zoe%' }], ['visitor', 'POST', 'rpc/conf_door_count', {}],
  ['ann', 'POST', 'rpc/conf_door_recode', { nr: 1, code: 2 }], ['ann', 'POST', 'rpc/conf_door_retitle', { nr: 1, title: 'By a function', place: 5 }], ['ann', 'POST', 'rpc/conf_door_retitle', { nr: 6, title: 'By a function', place: 5 }], ['ann', 'POST', 'rpc/conf_door_retitle', { nr: 7, title: 'By a function', place: 5 }], ['bob', 'POST', 'rpc/conf_door_retitle', { nr: 2, title: 'By a function', place: 5 }], ['visitor', 'POST', 'rpc/conf_door_retitle', { nr: 6, title: 'By a function', place: 5 }],
]

const ask = async (who, method, path, body, headers = {}) => {
  const token = people[who].token
  const answer = await call(`/rest/v1/${path.replace(/ /g, '%20')}`, { method, key: anonKey, ...(token ? { token } : {}), body, headers })
  // How many there are is only told to who asks for it
  const range = /count=/.test(headers.Prefer ?? '') && answer.status !== 416 ? answer.headers.get('content-range') : null
  // Supabase's Postgres 17 adds which GRANT would open the door, and Postgres 15 says nothing there
  const granting = /^Grant the required privileges to the current role with: GRANT /
  const said = answer.json?.code === '42501' && granting.test(answer.json.hint ?? '') ? { ...answer.json, hint: null } : answer.json
  return { status: answer.status, ...(range ? { range } : {}), ...(answer.text ? { body: said ?? answer.text } : {}) }
}
/** What lies in the tables, so that a change is seen that the answer doesn't tell of */
const tables = ['notes', 'comments', 'stars', 'teams', 'members', 'codes']
const lies = async (name) => {
  const read = await admin(`/rows?table=public.conf_door_${name}`)
  if (read.status !== 200 || !read.json?.rows) throw new Error(`the rows of ${name} were not read: ${read.status} ${read.text.slice(0, 300)}`)
  return read.json.rows
}
const state = async () => Object.fromEntries(await Promise.all(tables.map(async (name) => [name, (await lies(name)).map((row) => JSON.stringify(Object.fromEntries(Object.entries(row).sort(([a], [b]) => (a < b ? -1 : 1)))))])))
const changed = (from, to) => tables.flatMap((name) => [...from[name].filter((row) => !to[name].includes(row)).map((row) => `- ${name} ${row}`), ...to[name].filter((row) => !from[name].includes(row)).map((row) => `+ ${name} ${row}`)])
const label = (who, method, path, body, headers) => [who, method, path, body === undefined ? '' : JSON.stringify(body), headers?.Prefer ?? ''].filter(Boolean).join(' ')
const clean = () => apply(`drop view if exists public.conf_door_list, public.conf_door_all; drop function if exists public.conf_door_secret(int); drop function if exists public.conf_door_recode(int, int); drop function if exists public.conf_door_retitle(int, text, int); drop function if exists public.conf_door_found(text); drop function if exists public.conf_door_count(); drop table if exists public.conf_door_stars, public.conf_door_comments, public.conf_door_notes, public.conf_door_members, public.conf_door_teams, public.conf_door_codes cascade; drop function if exists public.conf_door_role(int);`)

/** A change by the app's own server, which passes the rules */
const change = async (method, id, body) => {
  const done = await call(`/rest/v1/${notes}${id ? `?id=eq.${id}` : ''}`, { method, key: serviceKey, body })
  if (done.status > 299) throw new Error(done.text)
  // An install looks at who may see a row when it reads the change, so the next one waits for that
  await new Promise((resolve) => setTimeout(resolve, 700))
}

describe('doors', () => {
  let answers, rows, here
  const given = {}
  /** Compares one answer, or keeps it */
  const same = (name, answer) => {
    given[name] = answer
    if (!writing) expect.soft(answer, name).toEqual(sums[name] && answer.body?.code !== 'PGRST123' ? sums[name] : answers[name])
  }
  beforeAll(async () => {
    here = (await offers('admin.import')) && (await offers('database.sql_functions'))
    if (!here) return
    answers = writing ? {} : JSON.parse(await readFile(file('answers.json'), 'utf8'))
    rows = await readFile(file('rows.sql'), 'utf8')
    await clean()
    await apply(await readFile(file('made.sql'), 'utf8'))
    await apply(rows)
    const added = await admin('/users', { method: 'POST', body: { users: [[ann, 'ann'], [bob, 'bob']].map(([id, name]) => ({ id, email: `conf-door-${name}@conformance.test`, email_confirmed_at: '2026-01-01T00:00:00Z', encrypted_password: hash, raw_app_meta_data: { provider: 'email', providers: ['email'] }, raw_user_meta_data: {} })) } })
    if (added.status !== 200) throw new Error(added.text)
    for (const name of ['ann', 'bob']) {
      const signed = await call('/auth/v1/token?grant_type=password', { method: 'POST', body: { email: `conf-door-${name}@conformance.test`, password } })
      if (!signed.json?.access_token) throw new Error(signed.text)
      people[name].token = signed.json.access_token
    }
    // The Data API reads the schema again after a change, which takes a moment. It reads tables and
    // functions one after the other, so for a moment it can know the one and not yet the other.
    const knows = async () => (await ask('ann', 'GET', 'rpc/conf_door_role?team=1')).body === 'editor' && (await ask('visitor', 'GET', `${notes}?select=id&limit=1`)).status === 200
    for (let attempt = 0; attempt < 120 && !(await knows()); attempt++) await new Promise((resolve) => setTimeout(resolve, 250))
  })
  afterAll(async () => {
    if (!here) return
    if (writing) await writeFile(writing, `{\n${Object.entries(given).map(([name, answer]) => `${JSON.stringify(name)}: ${JSON.stringify(answer)}`).join(',\n')}\n}\n`)
    await clean()
    for (const id of [ann, bob]) await call(`/auth/v1/admin/users/${id}`, { method: 'DELETE', key: serviceKey })
  })
  const ready = (context) => here || context.skip('not offered: admin.import')

  test('reading: filters, order, columns, links and functions show nobody more than their own rows', async (context) => {
    ready(context)
    for (const who of Object.keys(people)) {
      for (const path of reads) same(label(who, 'GET', path), await ask(who, 'GET', path))
      for (const path of counted) same(label(who, 'HEAD', path), await ask(who, 'HEAD', path, undefined, { Prefer: 'count=exact' }))
    }
  }, 120_000)

  test('writing: nothing is changed that a rule forbids, and an error tells no more than on Postgres', async (context) => {
    ready(context)
    await apply(rows)
    let before = await state()
    const first = before
    for (const [who, method, path, body, headers] of writes) {
      const answer = await ask(who, method, path, body, headers)
      const after = await state()
      const difference = changed(before, after)
      same(label(who, method, path, body, headers), { ...answer, ...(difference.length ? { changed: difference } : {}) })
      if (difference.length) {
        await apply(rows)
        before = await state()
        expect(before).toEqual(first)
      }
    }
  }, 240_000)

  test('live updates: each hears only of rows that are theirs to see', async (context) => {
    ready(context)
    if (!(await offers('realtime.postgres_changes'))) return context.skip('not offered: realtime.postgres_changes')
    await apply(rows)
    const heard = {}
    const clients = []
    try {
      for (const who of Object.keys(people)) {
        const client = anonClient()
        clients.push(client)
        if (people[who].token) await client.realtime.setAuth(people[who].token)
        heard[who] = []
        const channel = client.channel(`conf-doors-${who}-${Date.now()}`)
        channel.on('postgres_changes', { event: '*', schema: 'public', table: notes }, (change) => heard[who].push(change))
        await new Promise((resolve, reject) => channel.subscribe((status, error) => (status === 'SUBSCRIBED' ? resolve() : status === 'CHANNEL_ERROR' ? reject(error ?? new Error(status)) : null)))
      }
      // The service begins to read for somebody a moment after they join, so a public row changes until all have heard
      for (let attempt = 0; attempt < 15 && Object.values(heard).some((list) => list.length === 0); attempt++) {
        await change('PATCH', 6, { place: attempt })
        await new Promise((resolve) => setTimeout(resolve, 1500))
      }
      if (!writing) for (const who of Object.keys(people)) expect(heard[who].length, who).toBeGreaterThan(0)
      for (const list of Object.values(heard)) list.length = 0
      await change('POST', null, { id: 30, team_id: 1, owner: ann, title: 'Live draft', state: 'draft', place: 1, secret: 'live-secret', code_id: 1 })
      for (const state of ['shared', 'public', 'draft']) await change('PATCH', 30, { state })
      await change('PATCH', 7, { secret: 'zoe-new' })
      await change('PATCH', 30, { owner: bob, title: 'Moved' })
      await change('DELETE', 7)
      await change('PATCH', 30, { state: 'public', title: 'The end' })
      for (let attempt = 0; attempt < 40 && Object.values(heard).some((list) => list.at(-1)?.new?.title !== 'The end'); attempt++) await new Promise((resolve) => setTimeout(resolve, 250))
      const told = (change) => ({ event: change.eventType, new: change.new, old: change.old, ...(change.errors?.length ? { errors: change.errors } : {}) })
      for (const who of Object.keys(people)) same(`${who} hears`, heard[who].map(told))
    } finally {
      for (const client of clients) await client.removeAllChannels()
    }
  }, 120_000)
})
