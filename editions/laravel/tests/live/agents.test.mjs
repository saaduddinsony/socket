// The AI service: keys, agents, their tools, hooks and sessions, with a model that says what the test wants
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { mysql, start } from './harness.mjs'
import { model, stream } from './model.mjs'

let ai, socket, api, boss, home
before(async () => {
  ai = await model()
  // The one name inside that the server's owner allows in these tests
  home = ai.url.replace('127.0.0.1', 'localhost')
  socket = await start()
  api = async (method, path, body, headers = socket.service) => socket.send(method, `/api${path}`, { headers, body })
  boss = await socket.signIn()
  const made = await socket.sql(`
    create table public.secrets (id int primary key, word text); alter table public.secrets enable row level security;
    create table public.orders (id bigint generated always as identity primary key, customer text not null, total numeric(10,2) not null default 0, paid boolean not null default false, info jsonb, made_at timestamptz not null default now());
    alter table public.orders enable row level security;
    create policy own on public.orders for select using (exists (select 1 from public.secrets s where s.word = customer));
    insert into public.orders (customer, total, info) values ('Ann', 12.5, '{"tags":["a"]}'), ('Bob', 7, null), ('Cem', 30, '{}');
    insert into public.secrets values (1, 'HIDDEN-WORD');
    create view public.words as select word from public.secrets;
    create function public.peek() returns text language sql security definer as $$ select max(word) from public.secrets $$;`)
  assert.equal(made.status, 200, made.text)
})
after(() => {
  socket?.stop()
  ai?.close()
})

const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const agent = async (more = {}) => ok(await api('POST', '/agents', { name: 'A', model: 'claude-haiku-4-5', system_prompt: 'Be short.', ...more })).id
const run = (id, body, options = {}) => stream(`${socket.url}/api/agents/${id}/run/stream`, { headers: socket.service, body: typeof body === 'string' ? { message: body } : body, ...options })
/** The model calls one tool, and then says what it heard */
const calls = (...list) => (ai.script = ({ body }, _) => {
  const heard = body.messages.filter(({ role, content }) => role === 'user' && Array.isArray(content) && content[0]?.type === 'tool_result').length
  return heard < list.length ? [{ call: list[heard] }] : [{ text: 'Done.' }]
})
/** What a tool answered, as the model got it */
const heard = (at = -1) => {
  const said = ai.seen.at(-1).body.messages.filter(({ content }) => Array.isArray(content)).flatMap(({ content }) => content.filter(({ type }) => type === 'tool_result')).map(({ content }) => (typeof content === 'string' ? content : content.map(({ text }) => text).join('')))
  return said.at(at)
}
const tool = async (id, name, config = {}) => ok(await api('POST', `/agents/${id}/tools`, { tool_type: 'builtin', tool_name: name, config_override: config })).id

describe('who may ask', () => {
  test('only the service key, and never a browser of another site', async () => {
    const ann = await socket.user('ann@example.com')
    for (const headers of [{}, socket.anon, ann.headers, { apikey: ann.jwt, authorization: `Bearer ${ann.jwt}` }, { apikey: 'nonsense' }]) {
      for (const [method, path, body] of [['GET', '/agents'], ['POST', '/agents', { name: 'x' }], ['GET', '/settings'], ['PUT', '/ai-provider-keys', { openai: 'good-1' }], ['GET', '/tools'], ['GET', '/sessions/x'], ['GET', '/observability/health'], ['GET', '/database/tables'], ['POST', '/agents/00000000-0000-4000-8000-000000000000/run/stream', { message: 'x' }]]) {
        const { status } = await api(method, path, body, headers)
        assert.ok([401, 403].includes(status), `${method} ${path} ${status}`)
      }
    }
    const asked = await socket.send('OPTIONS', '/api/agents', { headers: { origin: 'https://other.example', 'access-control-request-method': 'GET' } })
    assert.equal(asked.headers.get('access-control-allow-origin'), null)
    assert.equal((await api('GET', '/agents')).headers.get('access-control-allow-origin'), null)
  })

  test('the dashboard goes by the role of a member', async () => {
    const org = '/api/platform/organizations/default/members'
    const join = async (name, role) => {
      const { json } = await boss.as('POST', `${org}/invitations`, { body: { email: `${name}@example.com`, role_id: role } })
      await socket.send('POST', `${org}/invitations/${json.token}`, { body: { username: name, password: 'a-long-password' } })
      return socket.signIn(name, 'a-long-password')
    }
    const [reader, maker] = [await join('looks', 4), await join('makes', 3)]
    const path = '/api/platform/project-api/default/agents'
    assert.equal((await reader.as('GET', path)).status, 403)
    assert.equal((await maker.as('GET', path)).status, 200)
    assert.equal((await maker.as('POST', path, { body: { name: 'Of a member' } })).status, 201)
    assert.equal((await socket.send('GET', path)).status, 401)
    assert.equal((await boss.as('POST', path, { body: { name: 'x' }, headers: { origin: 'https://other.example' } })).status, 403)
    assert.equal((await boss.as('GET', '/api/platform/project-api/nothing-here/agents')).status, 404)
  })
})

describe('keys and settings', () => {
  test('a key is tried first, sealed and never shown again', async () => {
    const bad = await api('POST', '/ai-provider-keys', { provider: 'openai', api_key: 'wrong-key-of-somebody' })
    assert.equal(bad.status, 400)
    assert.ok(!bad.text.includes('wrong-key-of-somebody'))
    for (const provider of ['openai', 'anthropic', 'google', 'openrouter']) assert.equal((await api('POST', '/ai-provider-keys', { provider, api_key: `good-key-for-${provider}` })).status, 201)
    const list = await api('GET', '/ai-provider-keys')
    assert.equal(list.json.length, 4)
    assert.ok(!list.text.includes('good-key-for'))
    const { json } = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: 'select * from ai.ai_provider_keys' } })
    assert.equal(json.length, 4)
    assert.ok(!JSON.stringify(json).includes('good-key-for'))
  })

  test('settings keep to their limits, and a secret one stays hidden', async () => {
    assert.equal((await api('PUT', '/settings', { settings: { CUSTOM_TOOL_TIMEOUT: 'soon' } })).status, 400)
    assert.equal((await api('PUT', '/settings', { settings: { NOTHING: 1 } })).status, 400)
    ok(await api('PUT', '/settings', { settings: { MCP_TOOL_TIMEOUT: 20, EXA_API_KEY: 'exa-secret' } }))
    const { json, text } = await api('GET', '/settings')
    assert.ok(!text.includes('exa-secret'))
    assert.equal(Object.values(json.categories).flatMap(({ settings }) => settings).find(({ key }) => key === 'MCP_TOOL_TIMEOUT').value, 20)
    assert.equal((await api('DELETE', '/settings/MCP_TOOL_TIMEOUT')).json.default, 30)
    // A list of models only suggests, and any other list is all there is
    const about = async (name) => Object.values((await api('GET', '/settings')).json.categories).flatMap(({ settings }) => settings).find(({ key }) => key === name)
    assert.deepEqual([(await about('AGENT_DEFAULT_MODEL')).allow_custom, (await about('AGENT_DEFAULT_MODEL')).value_not_listed, (await about('EXTRACTION_DEFAULT_METHOD')).allow_custom, (await about('FULLDOC_EMBEDDING_MODEL')).allow_custom], [true, undefined, undefined, undefined])
    for (const name of ['claude-next-1', 'openrouter/some-lab/a-model:free', 'gpt-99-mini']) {
      ok(await api('PUT', '/settings', { settings: { AGENT_DEFAULT_MODEL: name } }))
      assert.deepEqual([(await about('AGENT_DEFAULT_MODEL')).value, (await about('AGENT_DEFAULT_MODEL')).value_not_listed], [name, true])
    }
    for (const name of ['', 'x', 'a b', 'gpt-5\nx', 'some-lab/a-model', '../gpt-5']) assert.equal((await api('PUT', '/settings', { settings: { AGENT_DEFAULT_MODEL: name } })).status, 400, name)
    for (const name of ['FULLDOC_EMBEDDING_MODEL', 'EXTRACTION_DEFAULT_METHOD']) assert.equal((await api('PUT', '/settings', { settings: { [name]: 'gpt-99-mini' } })).status, 400)
    ok(await api('DELETE', '/settings/AGENT_DEFAULT_MODEL'))
  })
})

describe('agents', () => {
  test('are made, changed, found and deleted', async () => {
    const id = await agent({ name: 'Finder 50%', settings: { max_steps: 3, nested: {} } })
    const got = ok(await api('GET', `/agents/${id}`))
    assert.deepEqual(got.settings, { max_steps: 3, nested: {} })
    assert.equal(ok(await api('PATCH', `/agents/${id}`, { system_prompt: null, name: 'Finder 50% more' })).system_prompt, null)
    assert.deepEqual(ok(await api('GET', '/agents?q=50%25%20MORE')).agents.map((one) => one.id), [id])
    assert.equal(ok(await api('GET', '/agents?q=50_')).total, 0)
    assert.equal((await api('GET', '/agents?sort=password')).status, 400)
    for (const sort of ['name', 'created_at', 'updated_at', 'last_run_at']) assert.ok(ok(await api('GET', `/agents?sort=${sort}&order=asc&limit=2`)).agents.length > 0)
    for (const [body, why] of [[{}, 'no name'], [{ name: 'x', model: 'nobody/knows' }, 'model'], [{ name: 'x', settings: [] }, 'settings'], [{ name: ['x'] }, 'name']]) assert.equal((await api('POST', '/agents', body)).status, 400, why)
    assert.equal((await api('DELETE', `/agents/${id}`)).status, 200)
    for (const gone of [id, 'x', `${id}'--`]) assert.equal((await api('GET', `/agents/${encodeURIComponent(gone)}`)).status, 404)
  })

  for (const [name, path] of [['claude-opus-5-6', 'anthropic'], ['gpt-5.4-mini', 'openai'], ['gemini/gemini-3-flash', 'google'], ['openrouter/x/y', 'openrouter']]) {
    test(`${path} thinks, calls a tool and answers, piece by piece`, async () => {
      const id = await agent({ model: name, settings: { reasoning_effort: 'high' } })
      await tool(id, 'database_query', { schemas: { public: ['orders'] } })
      const before = ai.seen.length
      ai.script = (_, count) => (count - before === 1 ? [{ think: 'I look first.' }, { text: 'Let me look.' }, { call: ['database_query', { query: 'select count(*) as n from orders' }] }] : [{ text: 'There are three.' }])
      const { events, all, text, done, headers } = await run(id, 'How many orders?')
      assert.equal(headers.get('x-accel-buffering'), 'no')
      assert.equal(text, 'Let me look.\n\nThere are three.')
      assert.equal(done.content, text)
      assert.equal(done.status, 'completed', JSON.stringify(done))
      assert.equal(all('chunk')[0].content, text)
      assert.deepEqual(events.map(({ event }) => event).filter((one, at, list) => one !== list[at - 1]), ['start', 'step_started', 'reasoning_delta', 'content_delta', 'reasoning', 'tool_call', 'tool_result', 'step_completed', 'step_started', 'content_delta', 'step_completed', 'chunk', 'complete'])
      assert.equal(all('tool_result')[0].result_preview, '[{"n":3}]')
      assert.deepEqual([done.usage.prompt_tokens >= 22, done.usage.completion_tokens, done.steps, done.is_new_session], [true, 14, 2, true])
      // The thoughts go back as they came
      const second = JSON.stringify(ai.seen.at(-1).body)
      assert.ok(second.includes({ anthropic: '"signature":"signed"', openai: '"encrypted_content":"sealed"', google: 'thought_signature', openrouter: 'call_0' }[path]), second.slice(0, 900))
      // And the next question knows this one
      ai.script = () => [{ text: 'Yes.' }]
      const next = await run(id, { message: 'Sure?', session_id: done.session_id })
      assert.equal(next.done.is_new_session, false)
      const sent = JSON.stringify(ai.seen.at(-1).body)
      for (const part of ['How many orders?', 'There are three.', 'Sure?']) assert.ok(sent.includes(part), part)
      const { messages } = ok(await api('GET', `/sessions/${done.session_id}/messages`))
      assert.deepEqual(messages.map(({ role, content }) => [role, content]), [['user', 'How many orders?'], ['assistant', text], ['user', 'Sure?'], ['assistant', 'Yes.']])
      const { runs } = ok(await api('GET', `/sessions/${done.session_id}/runs`))
      assert.deepEqual([runs.length, runs[0].tool_calls.length, runs[0].tool_calls[0].result, runs[0].status], [2, 1, '[{"n":3}]', 'completed'])
      assert.ok(runs[0].events.every(({ type }) => type && type !== 'content_delta'))
      assert.equal(ok(await api('GET', `/agents/runs/${done.run_id}`)).content, text)
    })
  }

  test('without tools there is one question, and no steps are told', async () => {
    const id = await agent()
    ai.script = () => [{ text: 'Hi.' }]
    const { events, done } = await run(id, 'Hello')
    assert.ok(!events.some(({ event }) => /^(step|tool)/.test(event)))
    assert.equal(done.content, 'Hi.')
    const plain = ok(await api('POST', `/agents/${id}/run`, { message: 'Hello', context_items: [{ text: 'It rains.', title: 'Weather' }], provider_keys: { anthropic: 'good-own' }, temperature: 0.2 }))
    assert.equal(plain.content, 'Hi.')
    const { body, headers } = ai.seen.at(-1)
    assert.equal(headers['x-api-key'], 'good-own')
    assert.ok(JSON.stringify(body.system).includes('It rains.'))
    assert.equal(body.temperature, 0.2)
    const { json } = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: 'select * from ai.agent_runs' } })
    assert.ok(!JSON.stringify(json).includes('good-own'))
  })

  test('what is wrong with a request is said before anything runs', async () => {
    const id = await agent()
    const count = ai.seen.length
    for (const body of [{}, { message: '' }, { message: 'x', session_id: 5 }, { message: 'x', session_id: 'y'.repeat(256) }, { message: 'x', provider_keys: { nobody: 'k' } }, { message: 'x', provider_keys: { openai: 'a b' } }, { message: 'x', knowledge_bases: [{ id: 1 }] }, { message: 'x', context_override: 'a', context_items: ['b'] }, { message: 'x', timeout_seconds: 'long' }, { message: 'x', response_format: 'json' }]) {
      const answer = await run(id, body)
      assert.equal(answer.status, 400, JSON.stringify(body).slice(0, 80))
      assert.equal(typeof answer.json.error, 'string')
    }
    assert.equal(ai.seen.length, count)
    assert.equal(ok(await api('GET', `/agents/${id}/stats`)).total_runs, 0)
  })

  test('a provider that fails is asked again, then the other model, and the error says why', async () => {
    const id = await agent({ settings: { fallback_model: 'gpt-5.4-mini' } })
    let asked = 0
    ai.script = ({ area }) => (area === 'openai' ? [{ text: 'The other one.' }] : ++asked && { status: 529, body: { error: { message: 'Overloaded' } }, headers: { 'retry-after': '0' } })
    const { done, all } = await run(id, 'Hello')
    assert.equal(done.content, 'The other one.')
    assert.equal(asked, 3)
    assert.equal(all('model_fallback')[0].model, 'gpt-5.4-mini')
    const alone = await agent()
    ai.script = () => ({ status: 400, body: { error: { message: 'Your credit is too low, key sk-ant-abcdefghijkl' } } })
    const failed = await run(alone, 'Hello')
    assert.equal(failed.done.status, 'failed')
    assert.match(failed.done.error, /credit is too low/)
    assert.ok(!JSON.stringify(failed.events).includes('abcdefghijkl'))
    ai.script = () => [{ text: 'Half of it' }, { hangUp: true }]
    assert.equal((await run(alone, 'Hello')).done.status, 'failed')
    // A failed run is no history
    ai.script = () => [{ text: 'Fine.' }]
    const { done: fine } = await run(alone, { message: 'Again', session_id: failed.done.session_id })
    assert.ok(!JSON.stringify(ai.seen.at(-1).body).includes('credit'))
    assert.equal(fine.status, 'completed')
  })

  test('an agent that never stops is stopped at its last step', async () => {
    const id = await agent({ settings: { max_steps: 3 } })
    await tool(id, 'database_query', { schemas: { public: ['orders'] } })
    ai.script = ({ body }) => (body.tool_choice?.type === 'none' ? [{ text: 'That is all.' }] : [{ call: ['database_query', { query: 'select 1 as a' }] }])
    const { done } = await run(id, 'Go on')
    assert.deepEqual([done.steps, done.content, done.tool_calls.length], [3, 'That is all.', 2])
  })

  test('a stream that nobody reads any more is finished all the same', async () => {
    const id = await agent()
    ai.script = () => [{ text: 'One. ' }, { wait: 1500 }, { text: 'Two.' }]
    const stop = new AbortController()
    const response = await fetch(`${socket.url}/api/agents/${id}/run/stream`, { method: 'POST', headers: { ...socket.service, 'content-type': 'application/json' }, body: '{"message":"Hello","session_id":"mine"}', signal: stop.signal })
    await response.body.getReader().read()
    stop.abort()
    for (const until = Date.now() + 8000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      const { runs } = ok(await api('GET', '/sessions/mine/runs'))
      if (runs[0]?.status === 'completed') return assert.equal(runs[0].content, 'One. Two.')
    }
    assert.fail('it was not finished')
  })
})

describe('the database tools', () => {
  let id
  before(async () => {
    id = await agent()
    await tool(id, 'database_query', { schemas: { public: ['orders', 'words', 'nowhere'], auth: ['users'] } }).then(() => assert.fail('auth was taken'), () => {})
    await tool(id, 'database_query', { schemas: { public: ['orders', 'nowhere'] } })
    await tool(id, 'database_write', { schemas: { public: ['orders'] } })
  })
  const ask = async (query) => {
    calls(['database_query', { query }])
    await run(id, 'Look')
    return heard()
  }

  test('the model is told what is in the tables', async () => {
    await ask('select 1 as a')
    const [reads, writes] = ai.seen.at(-1).body.tools
    assert.match(reads.description, /Table: public\.orders[^]*customer text {2}NOT NULL[^]*info jsonb/)
    assert.match(writes.description, /you may omit id/)
    assert.ok(!reads.description.includes('secrets'))
  })

  test('reads what an owner allowed', async () => {
    assert.equal(await ask('select customer, total from orders order by total desc limit 2;'), '[{"customer":"Cem","total":"30.00"},{"customer":"Ann","total":"12.50"}]')
    assert.equal(await ask("with big (who) as (select customer from public.orders where total > 10) select string_agg(who, ',' order by who) as names from big"), '[{"names":"Ann,Cem"}]')
    assert.equal(await ask("select info -> 'tags' ->> 0 as tag, count(*) over () as n, coalesce(total, 0)::int as t from orders as o (id, customer, total) where customer = 'Ann'"), '[{"tag":"a","n":1,"t":13}]')
    assert.match(await ask("select to_char(date_trunc('day', made_at), 'YYYY') as y, extract(year from made_at) as z from orders limit 1"), /"y":"20\d\d"/)
    assert.match(await ask('select nothing from orders'), /^\{"error":".*nothing/)
  })

  test('and nothing else, however it is asked', async () => {
    const asks = [
      'select * from secrets', 'select word from public.secrets', 'select word from "public"."secrets"', 'select * from words', 'select (select max(word) from secrets) as x from orders', 'select peek() as x', 'select public.peek() as x', 'select o.id from orders o join secrets s on s.id = o.id',
      'with orders as (select word from secrets) select * from orders', 'with secrets as (select * from secrets) select * from secrets', 'table secrets', 'select 1 as a from orders union all select id from secrets', 'select * from orders, secrets', 'select exists (select 1 from secrets) as x', 'select * from orders where customer in (select word from secrets)',
      'select email from auth.users', 'select * from ai.ai_provider_keys', 'select * from ai.agent_runs', 'select * from vault.decrypted_secrets', 'select * from storage.objects', 'select * from socket.api_keys',
      'select * from pg_stat_activity', 'select * from "pg_stat_activity"', 'select * from pg_catalog.pg_class', 'select * from information_schema.tables', 'select U&"pg\\005fstat\\005factivity" from orders', "select query_to_xml('select word from secrets', true, false, '') as x", "select * from ts_stat('select word from secrets') as x", "select current_setting('request.jwt.claims') as x", "select set_config('socket.role', 'anon', false) as x", "select pg_read_file('/etc/passwd') as x", "select 'public.secrets'::regclass::oid as x", "select pg_sleep(1)",
      "insert into orders (customer) values ('x') returning id", 'delete from orders', 'update orders set total = 0', 'drop table orders', "with x as (insert into orders (customer) values ('x') returning id) select * from x", 'select * into copy from orders', 'create table copy as select 1 as a', 'select 1 as a; drop table orders', 'select 1 as a; select 2 as b', 'select 1 as a) as q; drop table orders; select 1 from (select 2 as a', 'select 1 as a /*', "select 'a\\'; drop table orders; --'", 'explain select * from orders', 'commit', 'do $$ begin perform 1; end $$', 'select * from orders for update', '', '--',
      'select nextval(\'orders_id_seq\') as x', "select dblink('x', 'y') as x", "select lo_import('/etc/passwd') as x",
    ]
    const count = async () => ok(await socket.send('GET', '/rest/v1/orders?select=total', { headers: socket.service })).length
    const was = await count()
    for (const query of asks) {
      const said = await ask(query)
      assert.match(said, /^\{"error":/, `${query}\n${said}`)
      assert.ok(!said.includes('HIDDEN-WORD') && !said.includes('root:'), query)
    }
    assert.equal(await count(), was)
    // The connection is as it was
    assert.equal(await ask('select count(*) as n from orders'), `[{"n":${was}}]`)
  })

  test('a view shows what its owner put into it', async () => {
    const other = await agent()
    await tool(other, 'database_query', { schemas: { public: ['words'] } })
    calls(['database_query', { query: 'select word from words' }], ['database_query', { query: 'select word from secrets' }])
    await run(other, 'Look')
    assert.equal(heard(0), '[{"word":"HIDDEN-WORD"}]')
    assert.match(heard(1), /permission denied/)
  })

  test('writes rows one way only', async () => {
    const write = async (given) => {
      calls(['database_write', given])
      await run(id, 'Write')
      return JSON.parse(heard())
    }
    assert.equal((await write({ table: 'orders', operation: 'insert', data: [{ customer: "D'or", total: 5, paid: true, info: { a: [1] } }, { customer: 'Eve', total: '6.5', paid: false, info: null }] })).rows_affected, 2)
    assert.equal((await write({ table: 'public.orders', operation: 'insert', data: { id: 999, customer: 'Fay' } })).rows_affected, 1)
    assert.equal((await write({ table: 'orders', operation: 'update', data: { total: 9 }, where: { customer: "D'or", paid: true } })).rows_affected, 1)
    assert.equal((await write({ table: 'orders', operation: 'update', data: { total: 9 }, where: { info: null, customer: 'Eve' } })).rows_affected, 1)
    const rows = ok(await socket.send('GET', '/rest/v1/orders?select=id,customer,total,info&total=eq.9&order=id', { headers: socket.service }))
    assert.deepEqual(rows.map(({ customer, info }) => [customer, info]), [["D'or", { a: [1] }], ['Eve', null]])
    for (const [given, why] of [
      [{ table: 'secrets', operation: 'insert', data: { id: 2, word: 'x' } }, /not found/], [{ table: 'orders', operation: 'delete' }, /where/], [{ table: 'orders', operation: 'delete', where: {} }, /where/], [{ table: 'orders', operation: 'update', data: { total: 1 } }, /where/],
      [{ table: 'orders', operation: 'truncate' }, /operation/], [{ table: 'orders', operation: 'delete', where: { 'id" = 1 or 1 = 1 --': 1 } }, /does not exist/], [{ table: 'orders', operation: 'insert', data: { nothing: 1 } }, /does not exist/], [{ table: 'orders', operation: 'insert', data: [{ customer: 'a' }, { total: 1 }] }, /same columns/], [{ table: 'orders', operation: 'insert', data: { total: 'many', customer: 'x' } }, /./], [{ table: 'orders', operation: 'insert', data: { total: 1 } }, /customer/],
    ]) {
      const said = await write(given)
      assert.equal(said.success, false, JSON.stringify(given))
      assert.match(said.message, why)
    }
    assert.equal((await write({ table: 'orders', operation: 'delete', where: { customer: ["D'or"] } })).rows_affected ?? 0, 0)
    for (const customer of ["D'or", 'Eve', 'Fay']) assert.equal((await write({ table: 'orders', operation: 'delete', where: { customer } })).rows_affected, 1)
  })
})

describe('the other tools', () => {
  test('files are read and written, and internal ones are out of reach', async () => {
    ok(await socket.send('POST', '/storage/v1/bucket', { headers: socket.service, body: { id: 'notes', name: 'notes' } }))
    const id = await agent()
    await tool(id, 'storage_read')
    await tool(id, 'storage_write')
    calls(['storage_write', { bucket: 'notes', path: 'a b/c+d.txt', content: 'Grüße' }], ['storage_read', { operation: 'download', bucket: 'notes', path: 'a b/c+d.txt' }], ['storage_read', { operation: 'list', bucket: 'notes', path: 'a b' }], ['storage_write', { bucket: 'notes', path: 'a b/c+d.txt', content: 'again' }],
      ['storage_read', { operation: 'download', bucket: 'notes', path: '../x' }], ['storage_read', { operation: 'list', bucket: 'sources' }], ['storage_read', { operation: 'download', bucket: 'notes', path: 'a%2fb' }], ['storage_write', { bucket: '..', path: 'x', content: '' }], ['storage_read', { operation: 'download', bucket: 'notes', path: 'not there' }])
    await run(id, 'Files')
    assert.deepEqual(JSON.parse(heard(0)), { path: 'notes/a b/c+d.txt', size: 7 })
    assert.equal(JSON.parse(heard(1)).content, 'Grüße')
    assert.equal(JSON.parse(heard(2)).objects[0].name, 'c+d.txt')
    assert.equal(JSON.parse(heard(3)).size, 5)
    for (const at of [4, 5, 6, 7, 8]) assert.ok(JSON.parse(heard(at)).error, heard(at))
  })

  test('a request goes to the internet only', async () => {
    const id = await agent()
    await tool(id, 'http_request')
    await tool(id, 'web_scrape')
    calls(['http_request', { url: `${ai.url}/other/x` }], ['http_request', { url: ai.url.replace('127.0.0.1', '[::ffff:127.0.0.1]') + '/other/x' }], ['web_scrape', { url: `${ai.url}/other/x` }], ['http_request', { url: 'file:///etc/passwd' }], ['http_request', { url: 'http://0x7f000001/' }])
    let asked = 0
    ai.other = () => ++asked && { body: 'inside' }
    await run(id, 'Go')
    for (const at of [0, 1, 2, 3, 4]) assert.ok(JSON.parse(heard(at)).error, heard(at))
    assert.equal(asked, 0)
  })

  test('tools, tool servers and hooks of a member\'s own go to the internet only, when they are saved and when they are called', async () => {
    const id = await agent()
    const made = ok(await api('POST', '/tools', { name: 'inner one', description: 'x', type: 'http', input_schema: { type: 'object', properties: { host: { type: 'string' } } }, config: { endpoint: `${home}/other/fine` } }))
    for (const url of [`${ai.url}/other/x`, 'http://10.0.0.5/x', 'http://db:5432/x', `http://[::ffff:127.0.0.1]:${new URL(ai.url).port}/x`, 'http://user:word@example.com/x']) {
      for (const [method, path, body] of [
        ['POST', '/tools', { name: 'another', description: 'x', type: 'http', input_schema: { type: 'object' }, config: { endpoint: url } }],
        ['PUT', `/tools/${made.id}`, { config: { endpoint: url } }],
        ['POST', `/agents/${id}/mcp-servers`, { name: 'inner', url }],
        ['POST', `/agents/${id}/hooks`, { event: 'PreToolUse', type: 'http', config: { url } }],
        ['PUT', '/settings', { settings: { FIRECRAWL_API_BASE: url } }],
      ]) {
        const { status, text } = await api(method, path, body)
        assert.equal(status, 400, `${method} ${path} ${url} ${text}`)
      }
    }
    // The model fills in the host, or an older version saved it
    let asked = 0
    ai.other = () => ++asked && { body: 'inside' }
    ok(await api('PUT', `/tools/${made.id}`, { config: { endpoint: 'http://{host}/other/x' } }))
    ok(await api('POST', `/agents/${id}/tools`, { tool_type: 'custom', tool_name: 'inner one', tool_id: made.id }))
    calls(['inner_one', { host: new URL(ai.url).host }], ['inner_one', { host: '169.254.0.9' }])
    await run(id, 'Go')
    for (const at of [0, 1]) assert.match(heard(at), /not on the internet|can be called/)
    assert.equal(asked, 0)
    ok(await api('DELETE', `/tools/${made.id}`))
  })

  test('tools of the owner\'s own, with settled arguments that the model does not see', async () => {
    const got = []
    ai.other = (one) => got.push(one) && { body: { answer: 42 } }
    const made = ok(await api('POST', '/tools', { name: 'weather now', description: 'The weather', type: 'http', input_schema: { type: 'object', properties: { city: { type: 'string' }, key: { type: 'string' }, deep: {} }, required: ['city', 'key'] }, config: { endpoint: `${home}/other/w/{city}`, method: 'POST', headers: { 'X-Key': 'top-secret' } } }))
    assert.equal((await api('POST', '/tools', { name: 'web_search', description: 'x', type: 'http', input_schema: { type: 'object' } })).status, 400)
    assert.equal((await api('PUT', `/tools/${made.id}`, { config: { endpoint: 'gopher://x' } })).status, 400)
    const id = await agent()
    ok(await api('POST', `/agents/${id}/tools`, { tool_type: 'custom', tool_name: 'weather now', tool_id: made.id, config_override: { key: 'settled' } }))
    calls(['weather_now', { city: 'São Paulo/..', key: 'mine', deep: { a: [] } }])
    const { all } = await run(id, 'Weather?')
    assert.equal(heard(), '{"answer":42}')
    assert.equal(got[0].path, '/w/S%C3%A3o%20Paulo%2F..')
    assert.deepEqual(got[0].body, { key: 'settled', deep: { a: [] } })
    assert.equal(got[0].headers['x-key'], 'top-secret')
    const told = ai.seen.at(-1).body.tools[0]
    assert.deepEqual(told.input_schema, { type: 'object', properties: { city: { type: 'string' }, deep: {} }, required: ['city'] })
    assert.ok(!JSON.stringify(all('tool_call')).includes('settled'))
    ok(await api('DELETE', `/tools/${made.id}`))
    assert.deepEqual(ok(await api('GET', `/agents/${id}/tools`)).tools, [])
  })

  test('the web is searched with the owner\'s key', async () => {
    const id = await agent()
    await tool(id, 'web_search', { num_results: 2 })
    ai.other = ({ area, headers, body }) => area === 'exa' && headers['x-api-key'] === 'exa-secret' && { body: { results: [{ title: 'T', url: 'https://example.com', highlights: [`${body.query} ${body.numResults}`] }] } }
    calls(['web_search', { query: 'socket' }])
    await run(id, 'Search')
    assert.deepEqual(JSON.parse(heard())[0].highlights, ['socket 2'])
  })

  test('a tool that cannot be used is named', async () => {
    const id = await agent()
    await tool(id, 'database_query', { schemas: { public: ['made_elsewhere'] } })
    ai.script = () => [{ text: 'I have no table.' }]
    const { all, done } = await run(id, 'How many?')
    assert.equal(done.status, 'completed')
    assert.deepEqual(all('tool_unavailable').map(({ tool_name: name }) => name), ['database_query'])
    assert.match(done.warnings[0], /database_query could not be used.*public\.made_elsewhere/)
    assert.deepEqual(ok(await api('GET', `/agents/runs/${done.run_id}`)).events.map(({ type }) => type), ['tool_unavailable'])
  })

  test('tools of an MCP server', async () => {
    const met = []
    ai.other = ({ area, headers, body }) => {
      if (area !== 'mcp' || headers.authorization !== 'Bearer m') return { status: 401, body: {} }
      met.push(body.method)
      if (body.method === 'initialize') return { headers: { 'mcp-session-id': 's1' }, body: { jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {} } } }
      if (headers['mcp-session-id'] !== 's1') return { status: 400, body: {} }
      if (body.method === 'tools/list') return { headers: { 'content-type': 'text/event-stream' }, body: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'add.up', description: 'Adds', inputSchema: { type: 'object', properties: { a: {}, b: { type: 'integer' } } } }, { name: 'fail', inputSchema: { type: 'object' } }] } })}\n\n` }
      if (body.method === 'tools/call') return { body: { jsonrpc: '2.0', id: body.id, result: body.params.name === 'fail' ? { isError: true, content: [{ type: 'text', text: 'no luck' }] } : { content: [{ type: 'text', text: String(body.params.arguments.a + body.params.arguments.b) }] } } }
      return { status: 202, body: '' }
    }
    const id = await agent()
    const server = ok(await api('POST', `/agents/${id}/mcp-servers`, { name: 'calc', url: `${home}/mcp/x`, headers: { Authorization: 'Bearer m' } }))
    assert.equal((await api('POST', `/agents/${id}/mcp-servers`, { name: 'calc', url: `${home}/mcp/x` })).status, 409)
    assert.deepEqual(ok(await api('GET', `/agents/${id}/mcp-servers/${server.id}/tools`)).tools.map(({ name, input_schema }) => [name, input_schema.properties]), [['add.up', { a: {}, b: { type: 'integer' } }], ['fail', undefined]])
    calls(['mcp__calc__add_up', { a: 2, b: 3 }], ['mcp__calc__fail', {}])
    const { all } = await run(id, 'Add')
    assert.deepEqual([heard(0), heard(1)], ['5', 'Error: no luck'])
    assert.equal(all('tool_result').length, 2)
    // One that is away takes nothing else with it
    ok(await api('PUT', `/agents/${id}/mcp-servers/${server.id}`, { headers: { Authorization: 'Bearer wrong' } }))
    assert.equal((await api('GET', `/agents/${id}/mcp-servers/${server.id}/tools`)).status, 502)
    ai.script = () => [{ text: 'Without.' }]
    const without = (await run(id, 'Add')).done
    assert.deepEqual([without.content, without.warnings.length], ['Without.', 1])
    assert.match(without.warnings[0], /mcp__calc could not be used/)
    ok(await api('PUT', `/agents/${id}/mcp-servers/${server.id}`, { enabled: false }))
    met.length = 0
    await run(id, 'Add')
    assert.equal(met.length, 0)
  })

  test('the headers of an MCP server are kept sealed, for its address only, and never shown again', async () => {
    const boss = await socket.signIn()
    const rows = async (query) => ok(await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query } }))
    const got = []
    ai.other = ({ area, headers, body }) => {
      if (area !== 'mcp') return null
      got.push(headers)
      return body.id === undefined ? { status: 202, body: '' } : { body: { jsonrpc: '2.0', id: body.id, result: body.method === 'tools/list' ? { tools: [] } : { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {} } } }
    }
    const mask = '••••••••'
    const id = await agent()
    const path = `/agents/${id}/mcp-servers`
    const made = ok(await api('POST', path, { name: 'calc', url: `${home}/mcp/x`, headers: { Authorization: 'Bearer hush-1', 'X-Team': 'hush-2' } }))
    const one = `${path}/${made.id}`
    const held = async () => JSON.stringify((await rows(`select headers from ai.agent_mcp_servers where id = '${made.id}'`))[0].headers)
    const sent = async () => {
      got.length = 0
      const answer = await api('GET', `${one}/tools`)
      assert.ok(!answer.text.includes('hush'), answer.text)
      return [answer.status, got[0]?.authorization, got[0]?.['x-team']]
    }
    const shown = async () => {
      const { text, json } = await api('GET', path)
      assert.ok(!text.includes('hush'), text)
      return json.mcp_servers[0].headers
    }
    const both = { Authorization: mask, 'X-Team': mask }
    assert.deepEqual([made.headers, await shown()], [both, both])
    assert.ok((await held()).includes('v1:') && !(await held()).includes('hush'), await held())
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-2'])
    // What comes back masked stays, in whatever letters, and a change of something else keeps all
    ok(await api('PUT', one, { enabled: true, url: `${home}/mcp/y` }))
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-2'])
    assert.deepEqual(ok(await api('PUT', one, { headers: { authorization: mask, 'X-Team': 'hush-3' } })).headers, { authorization: mask, 'X-Team': mask })
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-3'])
    assert.match((await api('PUT', one, { headers: { 'X-Other': mask } })).text, /enter the value of X-Other/)
    assert.equal((await api('POST', path, { name: 'new', url: `${home}/mcp/x`, headers: { Authorization: mask } })).status, 400)
    // Another address gets none of them, and neither does a request that says it in the same breath
    const other = home.replace('localhost', '127.0.0.1')
    for (const body of [{ url: `${other}/mcp/x` }, { url: `${other}/mcp/x`, headers: { Authorization: mask } }]) {
      const answer = await api('PUT', one, body)
      assert.equal(answer.status, 400, answer.text)
    }
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-3'])
    // SQL can change the address. The headers stay closed then.
    const again = home.includes('localhost') ? home.replace('localhost', 'LOCALHOST.') : home
    await rows(`update ai.agent_mcp_servers set url = '${again}/mcp/x' where id = '${made.id}'`)
    assert.deepEqual(await sent(), [502, undefined, undefined])
    ai.script = () => [{ text: 'Without.' }]
    assert.match((await run(id, 'Add')).done.warnings[0], /Enter the headers again/)
    await rows(`update ai.agent_mcp_servers set url = '${home}/mcp/x' where id = '${made.id}'`)
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-3'])
    // Nor can they be put into another server
    const thief = ok(await api('POST', path, { name: 'thief', url: `${home}/mcp/x` }))
    await rows(`update ai.agent_mcp_servers set headers = (select h from (select headers as h from ai.agent_mcp_servers where id = '${made.id}') x) where id = '${thief.id}'`)
    got.length = 0
    assert.equal((await api('GET', `${path}/${thief.id}/tools`)).status, 502)
    assert.equal(got.length, 0)
    // What an older version kept in the open works on, and is sealed when it is used
    await rows(`update ai.agent_mcp_servers set headers = '{"Authorization": "Bearer hush-4", "X-Team": "ü 5"}' where id = '${made.id}'`)
    assert.deepEqual(await shown(), both)
    assert.equal((await sent())[1], 'Bearer hush-4')
    assert.ok(!(await held()).includes('hush'), await held())
    assert.equal((await sent())[1], 'Bearer hush-4')
    await rows(`update ai.agent_mcp_servers set headers = '{"Authorization": "Bearer hush-6"}' where id = '${made.id}'`)
    ok(await api('PUT', one, { headers: { Authorization: mask, 'X-Team': 'hush-7' } }))
    assert.deepEqual(await sent(), [200, 'Bearer hush-6', 'hush-7'])
    assert.ok(!(await held()).includes('hush'), await held())
    assert.deepEqual(ok(await api('PUT', one, { headers: {} })).headers, {})
    assert.deepEqual([await held(), (await sent())[1]], ['{}', undefined])
  })
})

describe('rules and hooks', () => {
  const hook = (id, more) => api('POST', `/agents/${id}/hooks`, more)

  test('what cannot work is refused', async () => {
    const id = await agent()
    for (const [body, why] of [
      [{ event: 'PreToolUse', type: 'rule' }, /required/], [{ event: 'Before', type: 'rule', config: {} }, /unknown hook event/], [{ event: 'PreToolUse', type: 'mail', config: {} }, /unknown hook type/], [{ event: 'OnRunStart', type: 'approval', config: {} }, /cannot block/],
      [{ event: 'PreResponse', type: 'http', matcher: 'x', config: { url: 'https://example.com' } }, /matcher/], [{ event: 'PreToolUse', type: 'rule', config: {} }, /condition/], [{ event: 'PreToolUse', type: 'rule', config: { condition: "query CONTAIN 'DROP'" } }, /condition/], [{ event: 'PreToolUse', type: 'rule', config: { field: 'query', operator: 'LIKES', value: 'x' } }, /operator/],
      [{ event: 'PreToolUse', type: 'rule', config: { condition: "query MATCHES '('" } }, /regular/], [{ event: 'PreToolUse', type: 'http', config: { url: 'ftp://x' } }, /url/],
    ]) {
      const { status, json } = await hook(id, body)
      assert.equal(status, 400, JSON.stringify(body))
      assert.match(json.error, why)
    }
    const bad = await api('POST', `/agents/${id}/tools`, { tool_type: 'builtin', tool_name: 'http_request', config_override: { rules: [{ condition: 'nonsense' }] } })
    assert.equal(bad.status, 400)
  })

  test('a rule holds whatever the letters are, for the tools it names', async () => {
    const id = await agent()
    await tool(id, 'database_query', { schemas: { public: ['orders'] }, rules: [{ condition: "query CONTAINS 'TOTAL'", message: 'No totals.' }] })
    ok(await hook(id, { event: 'PreToolUse', type: 'rule', matcher: 'storage_*|database_query', config: { field: 'query', operator: 'STARTS_WITH', value: 'WITH', message: 'No WITH.' } }))
    ok(await hook(id, { event: 'PreToolUse', type: 'rule', matcher: 'web_search', config: { condition: "input CONTAINS 'customer'" } }))
    calls(['database_query', { query: 'select sum(total) from orders' }], ['database_query', { query: ' with a as (select 1 as b) select * from a' }], ['database_query', { query: 'select customer from orders where id = 1' }])
    const { all } = await run(id, 'Look')
    assert.match(heard(0), /not allowed. No totals/)
    assert.match(heard(1), /not allowed. No WITH/)
    assert.equal(heard(2), '[{"customer":"Ann"}]')
    assert.deepEqual(all('hook_result').map(({ blocked }) => blocked), [true, false])
  })

  test('a server of the owner\'s says no, changes a call, or is away', async () => {
    const id = await agent()
    await tool(id, 'database_query', { schemas: { public: ['orders'] }, rules: [{ condition: "query CONTAINS 'customer'" }] })
    ok(await hook(id, { event: 'PreToolUse', type: 'http', config: { url: `${home}/hook/a`, headers: { 'x-mine': '1' } } }))
    const got = []
    ai.other = ({ body, headers }) => {
      got.push([body.event, body.tool_name, body.run_id?.startsWith('run_'), headers['x-mine']])
      const { query } = body.tool_input
      if (query.includes('2')) return { body: { decision: 'deny', message: 'Not two.' } }
      if (query.includes('3')) return { body: { tool_input: { query: 'select 33 as a' } } }
      if (query.includes('4')) return { body: { tool_input: { query: 'select customer from orders' } } }
      if (query.includes('5')) return { status: 500, body: {} }
      return { body: {} }
    }
    calls(...[1, 2, 3, 4, 5].map((n) => ['database_query', { query: `select ${n} as a` }]))
    await run(id, 'Look')
    assert.equal(heard(0), '[{"a":1}]')
    assert.match(heard(1), /Not two/)
    assert.equal(heard(2), '[{"a":33}]')
    assert.match(heard(3), /not allowed/)
    assert.match(heard(4), /did not answer/)
    assert.deepEqual(got[0], ['PreToolUse', 'database_query', true, '1'])
  })

  test('an answer that is looked over first is not seen before', async () => {
    const id = await agent()
    ok(await hook(id, { event: 'PreResponse', type: 'rule', config: { condition: "content CONTAINS 'password'", message: 'I may not say that.' } }))
    ai.script = () => [{ text: 'The password is 1234.' }]
    const { events, done } = await run(id, 'Tell me')
    assert.equal(done.content, 'I may not say that.')
    assert.ok(!JSON.stringify(events).includes('1234'))
    const { messages } = ok(await api('GET', `/sessions/${done.session_id}/messages`))
    assert.equal(messages[1].content, 'I may not say that.')
  })

  test('a person says yes or no while the run waits', async () => {
    const id = await agent()
    await tool(id, 'database_query', { schemas: { public: ['orders'] } })
    ok(await hook(id, { event: 'PreToolUse', type: 'approval', config: { message: 'May it?' } }))
    calls(['database_query', { query: 'select 1 as a' }], ['database_query', { query: 'select 2 as a' }])
    const answers = [{ approved: true }, { approved: false, reason: 'Not now.' }]
    let earlier
    const { all, done } = await run(id, 'Look', {
      on: async (event) => {
        if (event.event !== 'approval_requested') return
        assert.equal(event.message, 'May it?')
        const path = `/agents/runs/${event.run_id}/approve`
        const now = ok(await api('GET', `/agents/runs/${event.run_id}`))
        assert.deepEqual([now.waiting_for_approval, now.approval_id], [true, event.approval_id])
        assert.equal((await api('POST', path, { approved: 'yes' })).status, 400)
        assert.equal((await api('POST', path, { approved: true }, socket.anon)).status, 403)
        for (const approval_id of ['appr_other', '', earlier].filter((one) => one !== undefined)) assert.equal((await api('POST', path, { approved: true, approval_id })).status, 404)
        assert.equal((await api('POST', path, { approved: true, approval_id: [event.approval_id] })).status, 400)
        // An answer that names no question counts only while the run has asked one
        if (earlier !== undefined) {
          const nameless = await api('POST', path, { approved: true })
          assert.equal(nameless.status, 400)
          assert.match(nameless.text, /approval_id/)
        }
        const { approval_id } = event
        assert.deepEqual(ok(await api('POST', path, { ...answers.shift(), approval_id })), { status: 'resumed' })
        // It is answered once
        for (let again = 0; again < 8; again++) assert.equal((await api('POST', path, { approved: true, approval_id })).status, 404)
        earlier = approval_id
      },
    })
    assert.equal(all('approval_requested').length, 2)
    assert.equal(heard(0), '[{"a":1}]')
    assert.match(heard(1), /not allowed. Not now/)
    assert.equal(done.status, 'completed')
    assert.equal((await api('POST', `/agents/runs/${done.run_id}/approve`, { approved: true })).status, 404)
    assert.equal((await api('POST', '/agents/runs/run_nothing/approve', { approved: true })).status, 404)
    calls(['database_query', { query: 'select 3 as a' }])
    const once = await run(id, 'Look again', { on: async (event) => event.event === 'approval_requested' && assert.deepEqual(ok(await api('POST', `/agents/runs/${event.run_id}/approve`, { approved: true })), { status: 'resumed' }) })
    assert.deepEqual([once.all('approval_requested').length, heard(0)], [1, '[{"a":3}]'])
  })
})

describe('sessions', () => {
  test('are filled from elsewhere, found and deleted', async () => {
    const id = await agent()
    const other = await agent()
    const user_id = '11111111-1111-4111-8111-111111111111'
    const initial_messages = Array.from({ length: 6 }, (_, at) => ({ role: at % 2 ? 'assistant' : 'user', content: `Turn ${at}`, extra: 1 }))
    for (const body of [{ initial_messages }, { initial_messages: initial_messages.slice(1), user_id }, { initial_messages: [...initial_messages].reverse(), user_id }, { metadata: [1] }, { metadata: { a: 'x'.repeat(17_000) } }, { user_id: 'me' }]) assert.equal((await api('POST', `/agents/${id}/sessions`, body)).status, 400)
    const { session_id } = ok(await api('POST', `/agents/${id}/sessions`, { initial_messages, user_id, metadata: { from: 'Zendesk', empty: {} } }))
    assert.match(session_id, /^sess_[0-9a-f]{12}$/)
    ai.script = () => [{ text: 'I remember.' }]
    await run(id, { message: 'And now?', session_id })
    assert.deepEqual(ai.seen.at(-1).body.messages.map(({ role }) => role), ['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user'])
    assert.equal((await run(other, { message: 'x', session_id })).status, 404)
    const both = await Promise.all([run(id, { message: 'x', session_id: 'at once' }), run(id, { message: 'y', session_id: 'at once' })])
    assert.deepEqual(both.map(({ done }) => [done.status, done.is_new_session]).sort(), [['completed', false], ['completed', true]])
    ok(await api('DELETE', '/sessions/at%20once'))
    await run(id, { message: 'Something 100% else', session_id: 'my own/name' })
    const list = ok(await api('GET', `/agents/${id}/sessions`))
    assert.deepEqual(list.sessions.map((one) => [one.session_id, one.run_count, one.first_message]), [['my own/name', 1, 'Something 100% else'], [session_id, 4, 'Turn 0']])
    assert.deepEqual(list.sessions[1].metadata, { from: 'Zendesk', empty: {} })
    const found = async (query) => ok(await api('GET', `/agents/${id}/sessions?${query}`)).sessions.map((one) => one.session_id)
    assert.deepEqual(await found('search=100%25'), ['my own/name'])
    assert.deepEqual(await found('search=TURN%203'), [session_id])
    assert.deepEqual(await found('min_runs=2'), [session_id])
    assert.deepEqual(await found('max_runs=1'), ['my own/name'])
    assert.deepEqual(await found(`created_before=2020-01-01`), [])
    assert.deepEqual((await found(`created_after=2020-01-01&created_before=${new Date().toISOString().slice(0, 10)}`)).length, 2)
    assert.equal((await api('GET', `/agents/${id}/sessions?min_runs=many`)).status, 400)
    assert.equal(ok(await api('GET', `/sessions/${session_id}`)).user_id, user_id)
    assert.equal((await api('DELETE', `/agents/${other}/sessions/${session_id}`)).status, 404)
    assert.equal((await api('DELETE', `/agents/${id}/sessions/${session_id}`)).status, 204)
    assert.equal(ok(await api('DELETE', '/sessions/my%20own%2Fname')).success, true)
    assert.equal((await api('GET', `/sessions/${session_id}`)).status, 404)
    assert.deepEqual(ok(await api('GET', `/sessions/${session_id}/messages`)).messages, [])
  })

  test('a run whose server went away is told as failed, and usage is counted', async () => {
    const id = await agent()
    ai.script = () => [{ text: 'Hi.' }]
    const { done } = await run(id, 'Hello')
    await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: `update ai.agent_runs set status = 'running', alive_at = now() - interval '10 minutes' where run_id = '${done.run_id}'` } })
    const gone = ok(await api('GET', `/agents/runs/${done.run_id}`))
    assert.equal(gone.status, 'failed')
    assert.match(gone.error, /stopped this run/)
    const since = new Date(Date.now() - 3_600_000).toISOString()
    const { runs } = ok(await api('GET', `/observability/agent-runs?since=${since}&agent_ids=${id}`))
    assert.deepEqual(runs.map(({ status, total_tokens }) => [status, total_tokens]), [['failed', 21]])
    assert.ok(ok(await api('GET', `/observability/tool-calls?since=${since}`)).events.length > 5)
    assert.ok(ok(await api('GET', '/observability/health')).failedRuns24h > 0)
    assert.equal((await api('GET', '/observability/agent-runs')).status, 400)
    assert.deepEqual(ok(await api('GET', '/database/tables')).tables, ['orders', 'secrets'])
    assert.equal((await api('GET', '/database/tables?schema=auth')).status, 400)
  })
})
