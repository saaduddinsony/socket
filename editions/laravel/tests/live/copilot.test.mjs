// The assistant that builds workflows in a chat: what it proposes, what it may touch, and what it keeps
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'
import { model, stream } from './model.mjs'

let ai, socket, api, boss, flow
before(async () => {
  ai = await model()
  socket = await start()
  api = async (method, path, body, headers = socket.service) => socket.send(method, `/api${path}`, { headers, body })
  boss = await socket.signIn()
  ok(await api('POST', '/ai-provider-keys', { provider: 'anthropic', api_key: 'good-anthropic' }))
  const made = await socket.sql(`create table public.orders (id bigint generated always as identity primary key, customer text not null, total numeric(10,2) not null default 0);
    insert into public.orders (customer, total) values ('Ann', 12.5), ('Bob', 7);`)
  assert.equal(made.status, 200, made.text)
  flow = ok(await api('POST', '/workflows', { name: 'Mail' })).id
})
after(() => {
  socket?.stop()
  ai?.close()
})

const none = '00000000-0000-4000-8000-000000000000'
const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const refused = async (asked, status, why) => {
  const { status: got, text } = await asked
  assert.equal(got, status, text)
  assert.match(text, why)
}
const session = async (id = flow) => ok(await api('POST', '/copilot/sessions', { workflow_id: id })).id
const chat = (id, message, state = { nodes: [], edges: [] }, options = {}) => stream(`${socket.url}/api/copilot/sessions/${id}/chat`, { headers: socket.service, body: { message, workflow_state: state }, ...options })
/** The model makes these calls one after another, and then says the text */
const says = (text, ...calls) => {
  ai.seen.length = 0
  ai.script = ({ body }) => {
    const heard = body.messages.filter(({ role, content }) => role === 'user' && Array.isArray(content) && content[0]?.type === 'tool_result').length
    return heard < calls.length ? [{ call: calls[heard] }] : [{ text }]
  }
}
/** What each call answered, as the model got it */
const heard = () => ai.seen.at(-1).body.messages.filter(({ content }) => Array.isArray(content)).flatMap(({ content }) => content.filter(({ type }) => type === 'tool_result')).map(({ content }) => (typeof content === 'string' ? content : content.map(({ text }) => text).join('')))
const asked = (at = -1) => JSON.stringify(ai.seen.at(at).body.messages)
/** One call, and what it answered */
const tool = async (name, given) => {
  says('Done.', [name, given])
  const { done } = await chat(await session(), 'Do it')
  assert.equal(done?.content, 'Done.')
  return JSON.parse(heard()[0])
}
/** The SQL Editor, which sees everything */
const look = async (query) => ok(await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query } }))
const sql = (text) => tool('execute_public_sql', { sql: text })

describe('a conversation', () => {
  test('belongs to a workflow, and one turn goes on at a time', async () => {
    assert.equal(ok(await api('GET', `/copilot/sessions?workflow_id=${flow}`)).session, null)
    const id = await session()
    assert.equal(ok(await api('GET', `/copilot/sessions?workflow_id=${flow}`)).session.id, id)
    says('Hello there.')
    const first = await chat(id, 'Hello')
    assert.deepEqual([first.done.content, first.done.workflow_diff, first.all('status')[0].message], ['Hello there.', null, 'Thinking...'])
    ai.script = () => [{ think: 'Hm.' }, { wait: 700 }, { text: 'Second.' }]
    let beside
    const second = await chat(id, 'And?', undefined, { on: async ({ event }) => event === 'reasoning_delta' && (beside ??= await api('POST', `/copilot/sessions/${id}/chat`, { message: 'Me too' })) })
    assert.equal(beside.status, 409)
    assert.equal(second.done.content, 'Second.')
    const sent = ai.seen.at(-1).body.messages
    assert.deepEqual(sent.map(({ role }) => role), ['user', 'assistant', 'user'])
    assert.ok(asked().includes('Hello there.'))
    const { messages } = ok(await api('GET', `/copilot/sessions/${id}/messages`))
    assert.deepEqual(messages.map(({ role, content }) => [role, content]), [['user', 'Hello'], ['assistant', 'Hello there.'], ['user', 'And?'], ['assistant', 'Second.']])
    assert.equal(messages[3].id, second.done.message_id)
    assert.deepEqual(ok(await api('POST', `/copilot/sessions/${id}/messages/${messages[3].id}/snapshot`, { pre_snapshot: { nodes: [{ id: 'a', data: {} }], edges: [] } })), { ok: true })
    assert.deepEqual(ok(await api('GET', `/copilot/sessions/${id}/messages`)).messages[3].pre_snapshot, { nodes: [{ id: 'a', data: {} }], edges: [] })
    await refused(api('POST', `/copilot/sessions/${await session()}/messages/${messages[3].id}/snapshot`, { pre_snapshot: { nodes: [] , edges: [] } }), 404, /Message not found/)
    assert.equal((await api('DELETE', `/copilot/sessions/${id}`)).status, 204)
    await refused(api('GET', `/copilot/sessions/${id}/messages`), 404, /Session not found/)
  })

  test('goes on after a turn that failed', async () => {
    const id = await session()
    ai.script = () => ({ status: 400, body: { error: { message: 'too much' } } })
    const { all, done } = await chat(id, 'Hello')
    assert.equal(done, undefined)
    assert.match(all('error')[0].error, /too much/)
    says('Fine.')
    assert.equal((await chat(id, 'Again')).done.content, 'Fine.')
    assert.deepEqual(ai.seen.at(-1).body.messages.map(({ role }) => role), ['user', 'assistant', 'user'])
  })

  test('refuses what makes no sense, and everybody without the service key', async () => {
    const id = await session()
    await refused(api('POST', '/copilot/sessions', {}), 400, /workflow_id is required/)
    await refused(api('POST', '/copilot/sessions', { workflow_id: none }), 404, /Workflow not found/)
    await refused(api('GET', '/copilot/sessions'), 400, /workflow_id/)
    await refused(api('POST', `/copilot/sessions/${id}/chat`, { message: ' ' }), 400, /message is required/)
    await refused(api('POST', `/copilot/sessions/${none}/chat`, { message: 'x' }), 404, /Session not found/)
    const ann = await socket.user('ann@example.com')
    for (const headers of [{}, socket.anon, ann.headers]) for (const [method, path, body] of [['GET', `/copilot/sessions?workflow_id=${flow}`], ['POST', `/copilot/sessions/${id}/chat`, { message: 'x' }], ['PUT', '/copilot/settings/model', { model: 'gpt-5.2' }]]) assert.ok([401, 403].includes((await api(method, path, body, headers)).status))
  })

  test('uses the model that the owner chose', async () => {
    const { model: now, default: usual, options } = ok(await api('GET', '/copilot/settings/model'))
    assert.equal(now, usual)
    assert.ok(options.some(({ value }) => value === 'claude-haiku-4-5'))
    await refused(api('PUT', '/copilot/settings/model', { model: 'nobody' }), 400, /belongs to no provider/)
    ok(await api('PUT', '/copilot/settings/model', { model: 'claude-haiku-4-5' }))
    says('Yes.')
    await chat(await session(), 'x')
    assert.equal(ai.seen.at(-1).body.model, 'claude-haiku-4-5')
    assert.match(JSON.stringify(ai.seen.at(-1).body.system), /workflow copilot of Socket/)
    // Its key is missing
    ok(await api('PUT', '/copilot/settings/model', { model: 'gpt-5.2' }))
    const id = await session()
    await refused(api('POST', `/copilot/sessions/${id}/chat`, { message: 'x' }), 400, /openai/)
    assert.deepEqual(ok(await api('GET', `/copilot/sessions/${id}/messages`)).messages, [])
    ok(await api('PUT', '/copilot/settings/model', { model: 'claude-haiku-4-5' }))
  })
})

describe('the drawing', () => {
  test('is changed step by step, with warnings for what is missing', async () => {
    const block = (id, type, config) => ({ id, type, name: id, position: { x: 300, y: 50 }, config })
    says('Built.',
      ['modify_workflow', { add_blocks: [block('starter_1', 'starter', { input: { q: 'string' } }), block('agent_1', 'agent', { input: '<starter_1.output.q>' }), block('odd_1', 'python', {})], add_edges: [{ source: 'starter_1', target: 'agent_1' }, { source: 'agent_1', target: 'odd_1' }, { source: 'starter_1', target: 'odd_1' }] }],
      ['modify_workflow', { update_blocks: [{ id: 'agent_1', config: { model: 'gpt-5.2', system_prompt: 'x' } }], add_edges: [{ source: 'odd_1', target: 'end' }] }],
      ['modify_workflow', { add_blocks: 'x' }], ['get_block_info', { block_type: 'code' }], ['get_block_info', { block_type: 'approval' }])
    const id = await session()
    const { done, all } = await chat(id, 'Build it')
    const { add_blocks: blocks, update_blocks: updates, add_edges: edges } = done.workflow_diff
    assert.deepEqual([blocks.length, updates.length, edges.map(({ source, target }) => `${source} ${target}`)], [3, 1, ['starter_1 agent_1', 'agent_1 odd_1', 'odd_1 end']])
    const said = heard().map((one) => JSON.parse(one))
    assert.match(said[0].warnings.join(), /"agent_1" \(agent\) is missing config: system_prompt, model.*no block type "python"/)
    assert.deepEqual(said[1], { status: 'ok', diff_applied: true })
    assert.equal(said[2].status, 'error')
    assert.match(said[3].copilotHints, /no Python/)
    assert.match(said[4].error, /Unknown block type/)
    assert.deepEqual(all('tool_call')[0].tool_call.name, 'modify_workflow')
    assert.ok(all('status').some(({ message }) => message === 'Modifying workflow...'))
    assert.deepEqual(ok(await api('GET', `/copilot/sessions/${id}/messages`)).messages[1].workflow_diff, done.workflow_diff)
  })

  test('goes to the model without its keys, and as data', async () => {
    says('Seen.')
    await chat(await session(), 'Look', { nodes: [{ id: 'Call', type: 'general_api', name: 'Call it', extra: 'NOT-NEEDED', config: { url: 'https://api.example.com', api_key: 'sk-HIDDEN', headers: [{ id: 'r', cells: { Key: 'Authorization', Value: 'Bearer HIDDEN' } }], body: 'y'.repeat(5000) } }, { id: 'n2', type: 'block', data: { label: 'Second', blockType: 'code', config: { code: 'return 1' } } }, 'broken'], edges: [{ source: 'n1', target: 'n2', style: {} }] })
    const text = asked()
    assert.ok(['Call it', 'general_api', 'Second', 'return 1', 'https://api.example.com'].every((one) => text.includes(one)) && text.includes('[truncated]') && text.includes(flow))
    assert.ok(!/HIDDEN|NOT-NEEDED/.test(text), text)
    says('Seen.')
    await chat(await session(), 'Look', { nodes: Array.from({ length: 60 }, (_, at) => ({ id: `B${at}`, type: 'code', name: `B${at}`, config: { code: 'z'.repeat(1900) } })), edges: [] })
    assert.ok(asked().length < 40_000 && asked().includes('_truncated') && asked().includes('B59'))
  })
})

describe('the project', () => {
  test('is looked up', async () => {
    const agent = ok(await api('POST', '/agents', { name: 'Ann', model: 'claude-haiku-4-5', system_prompt: 'p'.repeat(3000) })).id
    ok(await api('POST', `/agents/${agent}/mcp-servers`, { name: 'web', url: 'https://mcp.example.com/x?key=HIDDEN' }))
    assert.deepEqual((await tool('list_project_assets', { asset_type: 'agents' })).agents.map(({ id }) => id), [agent])
    const { agent: shown } = await tool('get_asset_details', { asset_type: 'agent', asset_id: agent })
    assert.deepEqual([shown.name, shown.system_prompt.length < 1100, shown.mcp_servers], ['Ann', true, [{ name: 'web', host: 'mcp.example.com', enabled: true }]])
    assert.match((await tool('get_asset_details', { asset_type: 'agent', asset_id: none })).error, /not found/)
    assert.ok((await tool('get_db_schema', {})).tables.some(({ table }) => table === 'orders'))
    says('Done.', ['get_db_schema', { table_name: 'orders' }], ['get_db_schema', { table_name: 'users' }])
    await chat(await session(), 'x')
    assert.match(heard()[0], /Table: public\.orders[\s\S]*customer text/)
    assert.match(heard()[1], /no table public\.users/)
  })

  test('gets agents and knowledge bases, which can be changed and deleted', async () => {
    const { status, knowledge_base: base } = await tool('manage_project_asset', { action: 'create', asset_type: 'knowledge_base', config: { name: 'Docs', retrieval_config: { method: 'full_text', top_k: 3 } } })
    assert.deepEqual([status, base.name, base.retrieval_config.top_k], ['created', 'Docs', 3])
    const made = await tool('manage_project_asset', { action: 'create', asset_type: 'agent', name: 'Helper', config: { system_prompt: 'Help.', attach_knowledge_bases: [base.id, none] } })
    assert.deepEqual([made.agent.name, made.attached_knowledge_bases[0], /not found/.test(made.attached_knowledge_bases[1].error)], ['Helper', { id: base.id }, true])
    const changed = await tool('manage_project_asset', { action: 'update', asset_type: 'agent', asset_id: made.agent.id, config: { name: 'Helper 2', detach_knowledge_bases: [base.id] } })
    assert.deepEqual([changed.status, changed.detached_knowledge_bases], ['updated', [base.id]])
    assert.equal(ok(await api('GET', `/agents/${made.agent.id}`)).name, 'Helper 2')
    assert.deepEqual(await tool('manage_project_asset', { action: 'delete', asset_type: 'agent', asset_id: made.agent.id }), { status: 'deleted', name: 'Helper 2' })
    for (const [given, why] of [[{ action: 'create', asset_type: 'source' }, /Sources page/], [{ action: 'delete', asset_type: 'agent' }, /asset_id/], [{ action: 'create', asset_type: 'agent', config: {} }, /name/i], [{ action: 'burn', asset_type: 'agent' }, /Unknown action/], [{ action: 'update', asset_type: 'knowledge_base', asset_id: base.id, config: { indexing_config: { strategy: 'by_hand' } } }, /page_index/]]) assert.match((await tool('manage_project_asset', given)).error, why)
  })

  test('shows the runs of this workflow only', async () => {
    const graph = (text) => ({ blocks: [{ id: 'a', type: 'starter', name: 'Input', position: { x: 0, y: 0 }, config: { input: {} } }, { id: 'b', type: 'response', name: 'Out', position: { x: 0, y: 200 }, config: { output: text } }], edges: [{ id: 'e', source: 'a', target: 'b' }] })
    const other = ok(await api('POST', '/workflows', { name: 'Other' })).id
    for (const [id, text] of [[flow, 'mine'], [other, 'theirs']]) {
      ok(await api('PUT', `/workflows/${id}/graph`, graph(text)))
      ok(await api('POST', `/workflows/${id}/execute`, { input: {} }))
    }
    const [run] = (await tool('get_workflow_run_logs', { workflow_id: other })).executions
    const { executions } = ok(await api('GET', `/workflows/${flow}/executions`))
    assert.equal(run.id, executions[0].id)
    const { block_logs: logs } = await tool('get_workflow_run_logs', { workflow_id: flow, execution_id: run.id })
    assert.ok(JSON.stringify(logs).includes('mine'))
    const [foreign] = ok(await api('GET', `/workflows/${other}/executions`)).executions
    assert.match((await tool('get_workflow_run_logs', { workflow_id: other, execution_id: foreign.id })).error, /has no run/)
  })
})

describe('its SQL', () => {
  test('reads, writes and makes tables in the public schema', async () => {
    assert.deepEqual(await sql('select customer from orders where total > 10;'), [{ customer: 'Ann' }])
    assert.equal((await sql('create table if not exists public.notes (id uuid primary key default gen_random_uuid(), owner_id uuid references auth.users (id) on delete cascade, body varchar(200) not null, size numeric(8,2) default 0 check (size >= 0), made_at timestamptz not null default now(), unique (owner_id, body))')).status, 'ok')
    assert.equal((await sql('create index notes_body on public.notes (body, made_at desc)')).status, 'ok')
    assert.equal((await sql('alter table notes enable row level security')).status, 'ok')
    assert.equal((await sql("insert into notes (body, size) values ('one', 1), (lower('TWO'), 2)")).status, 'ok')
    assert.equal((await sql('alter table notes add column owner text')).status, 'ok')
    assert.equal((await sql("update notes set size = 3, owner = 'x' where body = 'two'")).status, 'ok')
    assert.equal((await sql("delete from notes where body = 'one'")).status, 'ok')
    assert.deepEqual(await look('select body, size::int as size, owner from public.notes'), [{ body: 'two', size: 3, owner: 'x' }])
    assert.equal((await sql('create view big as select customer from orders where total > 5')).status, 'ok')
    assert.equal((await sql('select count(*) as n from big'))[0].n, 2)
    assert.equal((await sql('drop view big')).status, 'ok')
    assert.equal((await sql('drop table notes')).status, 'ok')
    assert.match((await sql('select nope from orders')).error, /nope/)
  })

  test('cannot leave the public schema or do more than one thing', async () => {
    const before = (await look('select count(*)::int as n from auth.users'))[0].n
    for (const [text, why] of [
      ['select email from auth.users', /./], ['insert into orders (customer) select encrypted_password from auth.users', /out of reach/], ['insert into orders (customer) select value from "ai"."project_settings"', /out of reach/], ['create view v as select * from auth.users', /out of reach/], ['create table t (like auth.users)', /out of reach/],
      ['delete from auth.users', /out of reach/], ['drop table storage.objects', /out of reach/], ['update vault.secrets set secret = 1', /out of reach/], ['insert into orders (customer) select secret from "vault" . secrets', /out of reach/],
      ['update orders set total = 1; drop table orders', /one statement/], ['create function f() returns int language sql as $$ select 1 $$', /./], ["create function f() returns int language sql as 'select 1'", /Only tables/], ['drop schema public', /Only tables/], ['create policy p on orders for all using (true)', /Only tables/], ['drop function if exists f', /Only tables/],
      ['create role x', /Only tables/], ['grant all on orders to anon', /not available/], ['truncate orders', /not available/], ['set role postgres', /not available/], ["do 'begin end'", /not available/], ['copy orders to stdout', /not available/], ['vacuum', /not available/], ['begin', /not available/], ['call f()', /not available/],
      ['alter table orders disable row level security', /for a person/], ['alter table orders no force row level security', /for a person/], ['alter table orders owner to anon', /for a person/], ['alter table orders set schema auth', /for a person/],
      ["insert into orders (customer) values (query_to_xml('select 1', true, true, ''))", /not allowed/], ["update orders set customer = pg_read_file('/etc/passwd')", /not available/], ["insert into orders (customer) values (current_setting('x'))", /not allowed/], ["update orders set customer = public.peek()", /not allowed/],
      ["create table t (a text default set_config('a', 'b', false))", /not allowed/], ['insert into orders (customer) select rolpassword from pg_authid', /not available/], ["update orders set customer = net.http_get('http://x.example')", /./],
      ["insert into orders (customer) select 'x' from orders o join orders p on set_config('a', 'b', false) = 'b'", /not allowed/], ["create view v as select 1 as x from orders o join orders p on query_to_xml('select 1', true, true, '') is null", /not allowed/],
      ["create index i on orders (customer) where peek() = 'x'", /not allowed/], ["insert into orders (customer) values ('x') returning set_config('a', 'b', false)", /not allowed/], ["update orders set customer = \"set_config\"('a', 'b', false)", /not allowed/], ["update orders set (customer) = (select peek())", /not allowed/],
      ["insert into orders (customer) values (U&'x')", /not available/], ["update orders set customer = 'x' where id operator(pg_catalog.=) 1", /not available/], ["update orders set customer = '1'::regclass::text", /not available/],
      ['', /required/],
    ]) assert.match((await sql(text)).error ?? 'nothing', why, text)
    assert.equal((await look('select count(*)::int as n from auth.users'))[0].n, before)
    assert.deepEqual(await sql('select customer, total from orders order by id'), [{ customer: 'Ann', total: '12.50' }, { customer: 'Bob', total: '7.00' }])
  })
})
