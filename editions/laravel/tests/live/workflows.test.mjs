// Workflows: blocks that hand on what they said, run by hand, by a webhook and by the clock
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'
import { model, stream } from './model.mjs'

let ai, socket, api, boss, home
before(async () => {
  ai = await model()
  home = ai.url.replace('127.0.0.1', 'localhost')
  // Nothing else inside is open, the databases of this machine least of all
  socket = await start({ inside: new URL(home).host })
  api = async (method, path, body, headers = socket.service) => socket.send(method, `/api${path}`, { headers, body })
  boss = await socket.signIn()
  ok(await api('PUT', '/ai-provider-keys', { anthropic: 'good-1', openai: 'good-2' }))
  ok(await socket.sql(`create table public.notes (id bigint generated always as identity primary key, word text not null, size int); alter table public.notes enable row level security;
    insert into public.notes (word, size) values ('first', 1), ('second', 2);
    create table public.pairs (a int, b int, primary key (a, b)); alter table public.pairs enable row level security;`))
})
after(() => {
  socket?.stop()
  ai?.close()
})

const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const block = (id, type, config = {}, more = {}) => ({ id, type, name: id, config, position: { x: 1, y: 2 }, ...more })
/** "a b" is a line from a to b, and "a:if b" one that leaves a by its way "if" */
const line = (text) => {
  const [from, target] = text.split(' ')
  const [source, way = null] = from.split(':')
  return { source, target, sourceHandle: way, targetHandle: null, condition: way }
}
const flow = async (blocks, lines, more = {}) => {
  const { id } = ok(await api('POST', '/workflows', { name: 'W', ...more }))
  ok(await api('PUT', `/workflows/${id}/graph`, { blocks, edges: lines.map(line) }))
  return id
}
const go = (id, variables = {}) => api('POST', `/workflows/${id}/execute`, { variables })
/** Runs these blocks one after another, and gives what the last one, a response, returns */
const chain = async (blocks, variables, output) => {
  const all = [block('Start', 'starter'), ...blocks, block('End', 'response', output === undefined ? {} : { output })]
  return go(await flow(all, all.slice(1).map(({ id }, at) => `${all[at].id.replaceAll(' ', '_')} ${id.replaceAll(' ', '_')}`)), variables)
}

describe('kept and changed', () => {
  test('only the service key gets in, and a member by role', async () => {
    const id = await flow([block('a', 'starter')], [])
    for (const headers of [{}, socket.anon, (await socket.user('ann@example.com')).headers]) {
      for (const [method, path] of [['GET', '/workflows'], ['GET', `/workflows/${id}`], ['POST', `/workflows/${id}/execute`], ['POST', `/workflows/${id}/arm`], ['PUT', `/workflows/${id}/graph`]]) assert.ok([401, 403].includes((await api(method, path, method === 'GET' ? undefined : {}, headers)).status), `${method} ${path}`)
    }
    const org = '/api/platform/organizations/default/members'
    const { json } = await boss.as('POST', `${org}/invitations`, { body: { email: 'looks@example.com', role_id: 4 } })
    await socket.send('POST', `${org}/invitations/${json.token}`, { body: { username: 'looks', password: 'a-long-password' } })
    const reader = await socket.signIn('looks', 'a-long-password')
    assert.equal((await reader.as('GET', `/api/platform/project-api/default/workflows/${id}`)).status, 403)
    assert.equal((await boss.as('GET', `/api/platform/project-api/default/workflows/${id}`)).status, 200)
  })

  test('made, listed, renamed and deleted', async () => {
    const { id } = ok(await api('POST', '/workflows', { name: 'Letters 100%', description: 'For post', variables: { tone: 'kind', empty: {} } }))
    assert.equal((await api('POST', '/workflows', {})).status, 400)
    ok(await api('PATCH', `/workflows/${id}`, { name: 'Post 100%', color: 'red' }))
    assert.equal((await api('PATCH', `/workflows/${id}`, {})).status, 400)
    assert.equal((await api('PATCH', `/workflows/${id}`, { variables: [1] })).status, 400)
    const { workflows, total } = ok(await api('GET', '/workflows?q=100%25&sort=last_execution_at&order=asc'))
    assert.deepEqual([total, workflows[0].name, workflows[0].execution_count, workflows[0].last_execution_at, workflows[0].state], [1, 'Post 100%', 0, null, 'internal'])
    const one = ok(await api('GET', `/workflows/${id}`))
    assert.deepEqual([one.variables, one.blocks, one.edges, one.schedule_config, one.version], [{ tone: 'kind', empty: {} }, [], [], null, 1])
    assert.equal((await api('GET', '/workflows?sort=webhook')).status, 400)
    assert.equal((await api('DELETE', `/workflows/${id}`)).status, 204)
    const gone = await api('GET', `/workflows/${id}`)
    assert.deepEqual([gone.status, gone.json.error_code], [404, 'WORKFLOW_NOT_FOUND'])
    assert.equal((await api('GET', '/workflows/not-an-id')).status, 404)
  })

  test('a picture is saved whole or not at all', async () => {
    const blocks = [block('a', 'starter', { input: { name: 'string', deep: {}, list: [] } }), block('b', 'function', { code: 'x' }), block('c', 'response', {}, { enabled: false })]
    const id = await flow(blocks, ['a b', 'b c'])
    const seen = ok(await api('GET', `/workflows/${id}`))
    assert.deepEqual(seen.blocks.map(({ id, type, enabled, config }) => [id, type, enabled, config]), [['a', 'starter', true, blocks[0].config], ['b', 'code', true, { code: 'x' }], ['c', 'response', false, {}]])
    assert.deepEqual(seen.edges.map(({ source, target }) => [source, target]), [['a', 'b'], ['b', 'c']])
    for (const graph of [
      { blocks: [{ id: 'a' }] }, { blocks: [block('a', 'shell')] }, { blocks: [block('a', 'agent'), block('a', 'agent')] }, { blocks: 'x' }, { blocks: [block('a', 'agent', [1])] }, { blocks: [block('x'.repeat(101), 'agent')] },
      { blocks: [block('a', 'agent')], edges: [{ source: 'a', target: 'z' }] }, { blocks: [], edges: [{ source: 'a' }] }, { blocks: Array.from({ length: 501 }, (_, at) => block(`b${at}`, 'split')) },
    ]) assert.equal((await api('PUT', `/workflows/${id}/graph`, graph)).status, 400, JSON.stringify(graph).slice(0, 80))
    assert.deepEqual(ok(await api('GET', `/workflows/${id}`)).blocks.length, 3)
    // The editor saves by itself, also twice at once
    const many = await Promise.all(Array.from({ length: 6 }, (_, at) => api('PUT', `/workflows/${id}/graph`, { blocks: Array.from({ length: 5 }, (_, n) => block(`${at}-${n}`, 'split')), edges: [{ source: `${at}-0`, target: `${at}-1` }] })))
    assert.ok(many.every(({ status }) => status === 200), many.map(({ text }) => text).join())
    const after = ok(await api('GET', `/workflows/${id}`))
    assert.deepEqual([after.blocks.length, after.edges.length, new Set(after.blocks.map(({ id }) => id[0])).size], [5, 1, 1])
  })
})

describe('what blocks say to each other', () => {
  test('references keep what kind of value it is, and are followed once', async () => {
    const { json } = await chain([block('Two Words', 'split', { input: '<Start.output>' })].map((one) => ({ ...one, id: 'two' })), { n: 7, list: [1, { a: null }], text: '<Start.output.secret> {{variables.secret}} </b>', secret: 'S', no: false }, '<two.output>')
    assert.deepEqual(json.output, { n: 7, list: [1, { a: null }], text: '<Start.output.secret> {{variables.secret}} </b>', secret: 'S', no: false })
    const words = await flow([block('s1', 'starter', { input: { greeting: 'Hello', name: '' } }, { name: 'My Start.1' }), block('r1', 'response', { output: '<My Start.1.output.greeting> <s1.output.name>, {{ variables.count }} <s1.output.obj> <s1.output.nothing> <nobody.output> 1 < 2' })], ['s1 r1'])
    assert.equal((await go(words, { name: 'Ann', count: 3, obj: { a: [1] } })).json.output, 'Hello Ann, 3 {"a":[1]} <s1.output.nothing> <nobody.output> 1 < 2')
  })

  test('without words of its own, a response returns what came before', async () => {
    assert.deepEqual((await chain([], { a: 1 })).json.output, { a: 1 })
    const two = await flow([block('s', 'starter'), block('x', 'split', { input: 'X' }), block('y', 'split', { input: 'Y' }), block('r', 'response')], ['s x', 's y', 'x r', 'y r'])
    assert.deepEqual((await go(two)).json.output, { x: 'X', y: 'Y' })
  })

  test('what the editor connected to a field goes into it', async () => {
    const id = await flow([block('s', 'starter', { input: { q: 'How?' } }), block('r', 'response', { output: 'Asked:', _inputMappings: [{ sourceId: 's', outputField: 'q', targetField: 'output' }] })], ['s r'])
    assert.equal((await go(id)).json.output, 'Asked:\n\nHow?')
    const bare = await flow([block('s', 'starter'), block('r', 'response', { output: '', _inputMappings: [{ sourceId: 's', outputField: 'output.list', targetField: 'output' }] })], ['s r'])
    assert.deepEqual((await go(bare, { list: [1, 2] })).json.output, [1, 2])
  })
})

describe('ways', () => {
  const by = async (expression, variables = {}) => {
    const id = await flow([block('s', 'starter'), block('c', 'condition', { branches: [].concat(expression).map((one) => ({ expression: one })) }), block('yes', 'response', { output: 'yes' }), block('also', 'response', { output: 'also' }), block('no', 'response', { output: 'no' })], ['s c', 'c:if yes', 'c:elif_1 also', 'c:else no'])
    const { json } = await go(id, variables)
    return json.error ?? json.output
  }
  test('expressions', async () => {
    const given = { age: 20, text: "it's \"fine\" or 1 == 1", word: '7', yes: 'true', no: 'false', list: ['a', 'b'], deep: { a: [{ b: 5 }] }, zero: 0, none: null }
    const holds = ['<s.output.age> >= 18', '<s.output.age> > 9', "<s.output.word> == 7", '<s.output.word> < 10', '<s.output.yes> == true', '<s.output.yes>', 'not <s.output.no>', "'a' in <s.output.list>", "'c' not in <s.output.list>", "'fine' in <s.output.text>",
      '<s.output.deep>.a[0].b == 5', '<s.output.deep.a>[-1]["b"] * 2 + 1 == 11', '1 < 2 < 3', '(1 == 2 or 2 == 2) and not (1 == 2)', "<s.output.none> == None", '<s.output.gone> == null', '-1 < 0', "'<s.output.word>!' == '7!'", '7 % 4 == 3 && !false', '{{variables.age}} == 20', "<s.output.word> == '7'", "<s.output.age> in [1, 20]", "'a' + 'b' == 'ab'"]
    const not = ['', '<s.output.age> < 18', "<s.output.text> == 'x'", '<s.output.no>', '<s.output.zero>', '<s.output.gone> > 1', '1 < 2 > 3', "'7' == '7.0'", "<s.output.deep> == {}".replace('{}', '1'), 'false', "''"]
    const said = await Promise.all([...holds, ...not].map((one) => by(one, given)))
    assert.deepEqual(said, [...holds.map(() => 'yes'), ...not.map(() => 'no')])
  })
  test('what a block said is never read as a part of the expression', async () => {
    for (const evil of ["' or 1 == 1 or '", '" or true or "', "x' or 'x' == 'x", '1 == 1', '<s.output.key>']) {
      assert.equal(await by("<s.output.a> == 'admin'", { a: evil, key: 'admin' }), 'no')
      assert.equal(await by("'<s.output.a>' == 'admin'", { a: evil, key: 'admin' }), 'no')
    }
  })
  test('one that cannot be read says so', async () => {
    for (const [text, why] of [['len(<s.output>) > 1', /Functions such as len/], ['a == 1', /"a" means nothing here/], ['1 ==', /missing at the end/], ['(1 == 1', /\) is missing/], ['1 / 0 == 1', /divides by zero/], ["'x' * 2", /needs numbers/], ['1 1', /should end/], ['$x', /cannot be read/], [`${'('.repeat(500)}1`, /nested too deeply/], ["__import__('os')", /Functions such as/], ['<s.output>.constructor.name("x")', /should end/]]) assert.match(await by(text), why, text)
    assert.match(await by(['1 == 2', 'x']), /Else if 1/)
  })
  test('the way that is not taken does not run, and where ways meet again the run goes on', async () => {
    const id = await flow([
      block('s', 'starter'), block('c', 'condition', { branches: [{ expression: "<s.output.kind> == 'a'" }, { expression: "<s.output.kind> == 'b'" }] }), block('one', 'split', { input: 'one' }), block('two', 'split', { input: 'two' }), block('after', 'split', { input: 'after two' }), block('three', 'split', { input: 'three' }),
      block('r', 'response', { output: '[<one.output>|<two.output>|<after.output>|<three.output>]' }), block('off', 'split', { input: 'x' }, { enabled: false }), block('behind', 'split', { input: 'x' }),
    ], ['s c', 'c:if one', 'c:elif_1 two', 'c:else three', 'two after', 'one r', 'after r', 'three r', 's off', 'off behind'])
    for (const [kind, said, ran] of [['a', '[one|||]', 's,c,one,r'], ['b', '[|two|after two|]', 's,c,two,after,r'], ['z', '[|||three]', 's,c,three,r']]) {
      const { json } = await go(id, { kind })
      assert.deepEqual([json.output, json.block_logs.map(({ block_id }) => block_id).join()], [said, ran])
    }
  })
  test('blocks in a circle are named', async () => {
    const { status, json } = await go(await flow([block('s', 'starter'), block('a', 'split'), block('b', 'split')], ['s a', 'a b', 'b a']))
    assert.deepEqual([status, json.error_code, json.error], [500, 'EXECUTION_FAILED', 'These blocks wait for each other in a circle: a, b'])
  })
})

describe('models', () => {
  test('a block of its own, with words as they come', async () => {
    ai.script = () => [{ text: 'Short answer.' }]
    const id = await flow([block('s', 'starter'), block('Agent 1', 'agent', { agent_id: '', model: 'claude-haiku-4-5', system_prompt: 'Be <s.output.tone>.', input: 'Say: <s.output.text>', temperature: 0.2, max_tokens: '50', knowledge_bases: [] }), block('r', 'response', { output: '<Agent 1.output>' })], []).then(async (id) => (ok(await api('PUT', `/workflows/${id}/graph`, { blocks: ok(await api('GET', `/workflows/${id}`)).blocks, edges: [{ source: 's', target: 'Agent 1' }, { source: 'Agent 1', target: 'r' }] })), id))
    const seen = await stream(`${socket.url}/api/workflows/${id}/execute/stream`, { headers: socket.service, body: { variables: { text: 'hi', tone: 'kind' } } })
    const types = seen.events.map(({ type, block_id }) => `${type}${block_id ? ` ${block_id}` : ''}`)
    assert.equal(types.filter((one) => one !== 'block_chunk Agent 1').join(), 'block_start s,block_complete s,block_start Agent 1,block_complete Agent 1,block_start r,block_complete r,done', JSON.stringify(seen.events.slice(-3)))
    assert.equal(seen.events.filter(({ type }) => type === 'block_chunk').map(({ chunk }) => chunk).join(''), 'Short answer.')
    const { body } = ai.seen.at(-1)
    assert.deepEqual([body.messages.at(-1).content[0].text, body.temperature, body.max_tokens, JSON.stringify(body.system).includes('Be kind.')], ['Say: hi', 0.2, 50, true])
    const { executions } = ok(await api('GET', `/workflows/${id}/executions`))
    assert.deepEqual([executions[0].status, executions[0].output, executions[0].input], ['completed', 'Short answer.', { text: 'hi', tone: 'kind' }])
    const { block_logs } = ok(await api('GET', `/workflows/${id}/executions/${executions[0].id}/logs`))
    const log = block_logs[1]
    assert.deepEqual([log.status, log.output.model, log.output.usage.total_tokens > 0, block_logs.map((one) => one.execution_order)], ['success', 'claude-haiku-4-5', true, [0, 1, 2]])
    assert.match(log.agent_run_id, /^[0-9a-f-]{36}$/)
    const usage = ok(await api('GET', '/observability/workflow-block-logs?since=2020-01-01'))
    assert.equal(usage.logs[0].model, 'claude-haiku-4-5')
    assert.equal(ok(await api('GET', '/observability/workflow-runs?since=2020-01-01')).runs[0].workflow_id, id)
  })

  test('an agent of the project, without its tools', async () => {
    ai.script = ({ body }) => [{ text: `${body.tools?.length ?? 0} tools` }]
    const { id: agent_id } = ok(await api('POST', '/agents', { name: 'A', model: 'gpt-5.4-mini', system_prompt: 'You are A.' }))
    ok(await api('POST', `/agents/${agent_id}/tools`, { tool_type: 'builtin', tool_name: 'database_write', config_override: { schemas: { public: ['notes'] } } }))
    const { json } = await chain([block('a', 'agent', { agent_id })], { question: 'Who?' })
    assert.equal(json.output, '0 tools')
    assert.match(JSON.stringify(ai.seen.at(-1).body), /Who\?.*You are A\./)
    assert.match((await chain([block('a', 'agent', { agent_id: randomUUID(), input: 'x' })])).json.error, /^a: Agent not found/)
    assert.match((await chain([block('a', 'agent', { input: ' ' })])).json.error, /nothing to say/)
    ai.script = () => ({ status: 400, body: { error: { message: 'too long' } } })
    const failed = await chain([block('a', 'agent', { model: 'claude-haiku-4-5', input: 'x' })])
    assert.deepEqual([failed.status, failed.json.block_logs.at(-1).status], [500, 'error'])
    assert.match(failed.json.error, /too long/)
  })

  test('JSON that a model wrote can be looked into', async () => {
    ai.script = () => [{ text: '{"kind": "spam", "score": 9}' }]
    const id = await flow([block('s', 'starter'), block('a', 'agent', { model: 'claude-haiku-4-5', input: 'x' }), block('c', 'condition', { branches: [{ expression: "<a.output.kind> == 'spam' and <a.output.score> > 5" }] }), block('r', 'response', { output: 'Spam <a.output.score>' })], ['s a', 'a c', 'c:if r'])
    const spam = await go(id)
    assert.equal(spam.json.output, 'Spam 9', spam.text)
  })
})

describe('requests', () => {
  test('address, headers and a body that nothing can break out of', async () => {
    const got = []
    ai.other = ({ path, method, headers, text }) => (got.push({ path, method, headers, text }), { body: { done: [1], big: '9007199254740993' } })
    const evil = '", "admin": true, "x": "\\ \n<Start.output.key>'
    const said = await chain([block('call', 'general_api', {
      url: `${home}/hook/<Start.output.id>?a=1`, method: 'POST', params: [{ cells: { Key: 'q', Value: 'ä &<Start.output.id>' } }, { cells: { Key: '', Value: '' } }], headers: [{ cells: { Key: 'X-Key', Value: 'k-<Start.output.id>' } }, { cells: { Key: 'Host', Value: 'evil.example' } }],
      body: '{ "text": "<Start.output.evil>", "raw": <Start.output.list>, "both": "a <Start.output.evil>", "again": <Start.output.evil> }',
    })], { id: 5, evil, list: [1, 'x'], key: 'SECRET' })
    assert.deepEqual([said.status, said.json.output], [200, { done: [1], big: '9007199254740993' }], said.text)
    assert.deepEqual([got[0].path, got[0].method, got[0].headers['x-key'], got[0].headers['content-type']], ['/5?a=1&q=%C3%A4%20%265', 'POST', 'k-5', 'application/json'])
    assert.notEqual(got[0].headers.host, 'evil.example')
    assert.deepEqual(JSON.parse(got[0].text), { text: evil, raw: [1, 'x'], both: `a ${evil}`, again: evil })
    const text = await chain([block('call', 'general_api', { url: `${home}/t`, method: 'PUT', body: 'Dear <Start.output.name>,' })], { name: 'Ann' })
    assert.deepEqual([text.status, got.at(-1).text, got.at(-1).headers['content-type']], [200, 'Dear Ann,', 'text/plain; charset=utf-8'])
    await chain([block('call', 'general_api', { url: `${home}/f`, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: { a: '<Start.output.name>', b: '2' } })], { name: 'A&b=3' })
    assert.equal(got.at(-1).text, 'a=A%26b%3D3&b=2')
    assert.match((await chain([block('call', 'general_api', { url: `${home}/h`, headers: { X: 'a\r\nEvil: 1' } })])).json.error, /cannot be sent/)
  })
  test('nothing inside the host is reached', async () => {
    for (const url of ['http://127.0.0.1:22/', 'http://[::1]/', 'http://10.0.0.1/', 'file:///etc/passwd', 'http://<Start.output.to>/', 'gopher://x/', '']) assert.equal((await chain([block('call', 'general_api', { url })], { to: '127.0.0.1:3306' })).status, 500, url)
    assert.match((await chain([block('call', 'general_api', { url: 'http://10.0.0.1/' })])).json.error, /^call: /)
  })
  test('a failure stops what hangs on it, unless a condition asks', async () => {
    ai.other = () => ({ status: 503, body: { why: 'busy' } })
    const call = block('call', 'general_api', { url: `${home}/x` })
    const plain = await chain([call, block('next', 'split', { input: 'x' })])
    assert.deepEqual([plain.status, plain.json.error_code, plain.json.block_logs.map(({ block_id, status }) => `${block_id} ${status}`)], [500, 'EXECUTION_FAILED', ['Start success', 'call error']])
    assert.equal(plain.json.error, 'call: The address answered 503: {"why":"busy"}')
    const id = await flow([block('s', 'starter'), call, block('c', 'condition', { branches: [{ expression: '<call.status> == 503' }] }), block('sorry', 'response', { output: 'Sorry: <call.output.why>' }), block('fine', 'response', { output: '<call.output>' })], ['s call', 'call c', 'c:if sorry', 'c:else fine'])
    const cared = await go(id)
    assert.deepEqual([cared.status, cared.json.status, cared.json.output], [200, 'completed', 'Sorry: busy'])
    const { executions } = ok(await api('GET', `/workflows/${id}/executions`))
    assert.equal(executions[0].status, 'completed')
  })
  test('keys stay out of the list of runs', async () => {
    ai.other = () => ({ body: {} })
    const id = await flow([block('w', 'webhook', { webhook_id: randomUUID(), webhook_secret: 'hidden-1' }), block('call', 'general_api', { url: `${home}/x`, headers: [{ cells: { Key: 'Authorization', Value: 'Bearer hidden-2' } }, { cells: { Key: 'Accept', Value: 'text/html' } }] })], ['w call'])
    const done = await go(id)
    const { text } = await api('GET', `/workflows/${id}/executions/${done.json.execution_id}/logs`)
    assert.doesNotMatch(text + done.text, /hidden/)
    assert.match(text, /text\/html/)
  })
})

describe('the project itself', () => {
  const does = (config, variables) => chain([block('p', 'platform_api', config)], variables)
  test('rows of a table', async () => {
    const db = (db_operation, more = {}, variables) => does({ resource: 'database', db_operation, db_table: 'notes', ...more }, variables)
    assert.ok((await does({ resource: 'database', db_operation: 'list_tables' })).json.output.tables.includes('notes'))
    assert.deepEqual((await db('list', { db_list_limit: '1' })).json.output.length, 1)
    const made = await db('create', { db_body: '{"word": "<Start.output.w>", "size": <Start.output.n>}' }, { w: '", "size": 99, "x":"', n: 3 })
    assert.deepEqual([made.json.output.word, made.json.output.size], ['", "size": 99, "x":"', 3], made.text)
    const db_row_id = made.json.output.id
    assert.equal((await db('update', { db_row_id, use_raw_json: true, body: { word: 'new' } })).json.output.word, 'new')
    assert.equal((await db('get', { db_row_id: '<Start.output.id>' }, { id: db_row_id })).json.output.word, 'new')
    assert.equal((await db('delete', { db_row_id })).json.output.id, db_row_id)
    assert.match((await db('delete', { db_row_id })).json.error, /no row with this ID/)
    assert.match((await db('delete', { db_row_id: '' })).json.error, /ID of a row/)
    assert.equal(ok(await socket.send('GET', '/rest/v1/notes?select=id', { headers: socket.service })).length, 2)
    for (const id of ['1&id=neq.0', '1,2', 'x) or (1=1']) assert.equal((await db('delete', { db_row_id: id })).status, 500)
    assert.equal(ok(await socket.send('GET', '/rest/v1/notes?select=id', { headers: socket.service })).length, 2)
    assert.match((await does({ resource: 'database', db_operation: 'get', db_table: 'pairs', db_row_id: '1' })).json.error, /primary key of one column/)
    for (const more of [{ db_schema: 'auth', db_table: 'users' }, { db_schema: 'ai', db_table: 'ai_provider_keys' }, { db_table: '../auth/v1/admin/users' }, { db_schema: 'socket', db_table: 'secrets' }]) assert.match((await db('list', more)).json.error, /There is no table/)
  })
  test('agents, conversations and knowledge', async () => {
    ai.script = () => [{ text: 'Hello.' }]
    const made = await does({ resource: 'agents', agents_operation: 'create', agents_cu_name: 'By a flow', agents_cu_model: 'claude-haiku-4-5', agents_cu_settings: '{"temperature": 0.5}' })
    const { id } = made.json.output
    assert.ok((await does({ resource: 'agents', agents_operation: 'list', agents_list_limit: '100' })).json.output.agents.some((one) => one.id === id))
    const ran = await does({ resource: 'agents', agents_operation: 'run', resource_id: id, agents_run_message: 'Hi <Start.output.who>', agents_run_session_id: 'talk-1' }, { who: 'you' })
    assert.equal(ran.json.output.content, 'Hello.', ran.text)
    assert.equal((await does({ resource: 'sessions', sessions_operation: 'list_messages', resource_id: 'talk-1' })).json.output.messages[0].content, 'Hi you')
    assert.equal((await does({ resource: 'agents', agents_operation: 'update', resource_id: id, use_raw_json: true, body: '{"name": "<Start.output.who>"}' }, { who: 'B' })).json.output.name, 'B')
    assert.equal((await does({ resource: 'agents', agents_operation: 'delete', resource_id: id })).status, 200)
    assert.match((await does({ resource: 'agents', agents_operation: 'get', resource_id: id })).json.error, /Agent not found/)
    const base = await does({ resource: 'knowledge_bases', kb_operation: 'create', kb_cu_name: 'K' })
    const found = await does({ resource: 'knowledge_bases', kb_operation: 'search', resource_id: base.json.output.id, kb_search_query: 'x', kb_search_retrieval_method: 'full_text', kb_search_similarity_threshold: 0 })
    assert.match(found.json.error, /No chunks indexed/)
    for (const [config, why] of [[{ resource: 'agents', agents_operation: 'get' }, /needs the ID/], [{ resource: 'agents', agents_operation: 'get', resource_id: '../settings' }, /not found/i], [{ resource: 'settings', operation: 'list' }, /does not know/], [{ resource: 'sources', sources_operation: 'create' }, /does not know/], [{}, /Choose what/], [{ resource: 'agents', agents_operation: 'create', use_raw_json: true, body: 'nonsense' }, /not JSON/]]) assert.match((await does(config)).json.error, why)
  })
})

const deno = (process.env.PATH ?? '').split(':').some((folder) => existsSync(join(folder, 'deno')))
describe('code', { skip: deno ? false : 'there is no Deno here' }, () => {
  const code = (text, more = {}, variables = {}) => chain([block('My code', 'code', { language: 'javascript', code: text, ...more })].map((one) => ({ ...one, id: 'code_1' })), variables)
  test('gets what was said, and hands on what it makes', async () => {
    const said = await code("import { posix } from 'node:path'\nconsole.log('looking', Start.output.list.length)\nconst sum = input_data['Start'].output.list.reduce((a, b) => a + b)\noutput = { sum, name: posix.basename('/a/b'), same: Start.output.list.length === variables.list.length }", {}, { list: [1, 2, 3] })
    assert.deepEqual([said.json.output, said.json.block_logs?.[1].output.logs], [{ sum: 6, name: 'b', same: true }, ['looking 3']], said.text)
    assert.equal((await code('const x: number = 4\nreturn x * 2', { language: 'typescript' })).json.output, 8)
    assert.equal((await code('const x = 1')).json.output, null)
    assert.deepEqual(readdirSync(join(socket.data, 'projects', 'default', 'cache')).filter((name) => name.startsWith('piece-')), [])
  })
  test('knows no secret, and reaches nothing inside', async () => {
    const said = await code("const at = async (work) => { try { return String(await work()).slice(0, 60) } catch (error) { return 'no' } }\noutput = { names: Object.keys(Deno.env.toObject()).sort(), file: await at(() => Deno.readTextFile('/etc/passwd')), run: await at(() => new Deno.Command('id').output()), write: await at(() => Deno.writeTextFile('/tmp/x-flow', 'x')), db: await at(async () => (await Deno.connect({ hostname: '127.0.0.1', port: 3306 })).close()), web: await at(async () => (await fetch('http://127.0.0.1:22')).status) }")
    assert.deepEqual(said.json.output, { names: ['DENO_NODE_SHIM_ACTIVE', 'PATH', 'SUPABASE_URL'], file: 'no', run: 'no', write: 'no', db: 'no', web: 'no' }, said.text)
  })
  test('what goes wrong is said', async () => {
    assert.match((await code("throw new Error('no luck')")).json.error, /no luck/)
    assert.match((await code('const = 1')).json.error, /^My code: /)
    assert.doesNotMatch((await code('const = 1')).json.error, /socket-live|cache/)
    assert.match((await code('while (true) {}', { timeout: '1' })).json.error, /took too long/)
    assert.match((await code('output = 1', { language: 'python' })).json.error, /no safe place for Python/)
    assert.match((await code('output = 1', { language: '' })).json.error, /Python/)
    assert.match((await code('')).json.error, /no code yet/)
  })
})

describe('from outside', () => {
  const hooked = async (more = {}) => {
    const webhook_id = randomUUID()
    const id = await flow([block('w', 'webhook', { webhook_id, webhook_secret: 's-1', ...more }), block('r', 'response', { output: '<w.output>' })], ['w r'])
    return { id, webhook_id, call: (headers = { authorization: 'Bearer s-1' }, body = { a: 1 }, query = '') => socket.send('POST', `/api/webhooks/${webhook_id}${query}`, { headers, body }) }
  }
  test('only with the secret, and only when it is switched on', async () => {
    const { id, webhook_id, call } = await hooked()
    assert.equal((await call()).status, 403)
    ok(await api('POST', `/workflows/${id}/deploy`))
    for (const headers of [{}, { authorization: 'Bearer ' }, { authorization: 'Bearer s-2' }, socket.anon, socket.service, { authorization: 's-1' }]) assert.deepEqual((await call(headers)).json, { error: 'Unauthorized' })
    const said = ok(await call())
    assert.deepEqual([Object.keys(said).sort(), said.output], [['execution_id', 'output', 'status'], { a: 1 }])
    assert.equal((await call({}, {}, '?token=s-1')).status, 200)
    assert.deepEqual((await socket.send('GET', `/api/webhooks/${webhook_id}?token=s-1`)).status, 405)
    assert.equal((await socket.send('POST', '/api/webhooks/nonsense', { body: {} })).status, 400)
    assert.equal((await socket.send('POST', `/api/webhooks/${randomUUID()}`, { body: {} })).status, 404)
    ok(await api('POST', `/workflows/${id}/undeploy`))
    assert.equal((await call()).status, 403)
    const open = await hooked({ webhook_secret: '' })
    ok(await api('POST', `/workflows/${open.id}/deploy`))
    for (const headers of [{}, { authorization: 'Bearer ' }]) assert.equal((await open.call(headers, {}, '?token=')).status, 401)
  })
  test('armed, it takes one call, and a wrong secret does not use it up', async () => {
    const { id, call } = await hooked()
    const { armed_until } = ok(await api('POST', `/workflows/${id}/arm`))
    assert.ok(Math.abs(Date.parse(armed_until) - Date.now() - 600_000) < 5000)
    assert.equal((await call({ authorization: 'Bearer no' })).status, 401)
    const all = await Promise.all(Array.from({ length: 6 }, () => call()))
    assert.deepEqual(all.map(({ status }) => status).sort(), [200, 403, 403, 403, 403, 403])
  })
  test('forms, lists and nothing at all are taken', async () => {
    const { id, webhook_id } = await hooked()
    ok(await api('POST', `/workflows/${id}/deploy`))
    const post = async (type, body) => (await (await fetch(`${socket.url}/api/webhooks/${webhook_id}`, { method: 'POST', headers: { authorization: 'Bearer s-1', 'content-type': type }, body })).json()).output
    assert.deepEqual([await post('application/x-www-form-urlencoded', 'a=1&b[]=2'), await post('application/json', '[1,2]'), await post('application/json', ''), await post('text/plain', 'hi')], [{ a: '1', b: ['2'] }, { body: [1, 2] }, {}, {}])
  })
  test('one webhook belongs to one workflow, and strangers are not told what went wrong', async () => {
    const { webhook_id } = await hooked()
    const { id } = ok(await api('POST', '/workflows', { name: 'Copy' }))
    assert.match((await api('PUT', `/workflows/${id}/graph`, { blocks: [block('w', 'webhook', { webhook_id, webhook_secret: 'mine' })] })).json.error, /Another workflow/)
    const bad = randomUUID()
    ok(await api('PUT', `/workflows/${id}/graph`, { blocks: [block('w', 'webhook', { webhook_id: bad, webhook_secret: 'mine' }), block('c', 'condition', { branches: [{ expression: 'secret_name(1)' }] })], edges: [{ source: 'w', target: 'c' }] }))
    ok(await api('POST', `/workflows/${id}/deploy`))
    const said = await socket.send('POST', `/api/webhooks/${bad}`, { headers: { authorization: 'Bearer mine' }, body: {} })
    assert.deepEqual([said.status, said.json.error, said.json.error_code], [500, 'Workflow execution failed', 'EXECUTION_FAILED'])
  })
  test('a workflow that calls itself comes to an end', async () => {
    const { id, webhook_id } = await hooked()
    const address = `${socket.url}/api/webhooks/${webhook_id}`
    ok(await api('PUT', `/workflows/${id}/graph`, { blocks: [block('w', 'webhook', { webhook_id, webhook_secret: 's-1' }), block('again', 'general_api', { url: address, method: 'POST', headers: { Authorization: 'Bearer s-1' }, timeout: '4000' })], edges: [{ source: 'w', target: 'again' }] }))
    ok(await api('POST', `/workflows/${id}/deploy`))
    const said = await socket.send('POST', `/api/webhooks/${webhook_id}`, { headers: { authorization: 'Bearer s-1', 'x-socket-workflow-depth': '4' }, body: {} })
    assert.equal(said.status, 500)
    const { executions } = ok(await api('GET', `/workflows/${id}/executions`))
    assert.deepEqual([executions.length, executions.at(0).error.includes('508')], [2, true], JSON.stringify(executions.map(({ error }) => error)))
  })
})

describe('by the clock', () => {
  const cron = async () => assert.equal((await socket.send('POST', `/cron/${socket.config().cron_token}`)).status, 200)
  const timed = async (config) => {
    const id = await flow([block('s', 'starter', { input: { a: '1' }, schedule_enabled: true, ...config }), block('r', 'response')], ['s r'])
    const deployed = await api('POST', `/workflows/${id}/deploy`)
    return { id, deployed, runs: async () => ok(await api('GET', `/workflows/${id}/executions`)).executions }
  }
  test('runs when it is due, once, and as often as it may', async () => {
    const each = await timed({ schedule_interval_value: '1', schedule_max_runs: '1' })
    const later = await timed({ schedule_start_at: '2999-01-01T00:00' })
    const over = await timed({ schedule_end_at: '2020-01-01 00:00' })
    const night = await timed({ schedule_type: 'cron', schedule_cron: '0 3 1 1 *', schedule_timezone: 'Asia/Dhaka' })
    const off = await timed({ schedule_enabled: false })
    await Promise.all([cron(), cron()])
    await cron()
    assert.deepEqual([(await each.runs()).length, (await later.runs()).length, (await over.runs()).length, (await night.runs()).length, (await off.runs()).length], [1, 0, 0, 0, 0])
    const [run] = await each.runs()
    assert.deepEqual([run.status, run.input, run.output], ['completed', { _trigger: 'schedule' }, { a: '1', _trigger: 'schedule' }])
    const { schedule_config } = ok(await api('GET', `/workflows/${night.id}`))
    assert.deepEqual([schedule_config.type, schedule_config.cron, schedule_config.timezone, schedule_config.enabled], ['cron', '0 3 1 1 *', 'Asia/Dhaka', true])
    ok(await api('POST', `/workflows/${night.id}/undeploy`))
    assert.equal(ok(await api('GET', `/workflows/${night.id}`)).schedule_config, null)
  })
  test('a plan that cannot be read is refused at once', async () => {
    for (const config of [{ schedule_type: 'cron', schedule_cron: 'often' }, { schedule_timezone: 'Moon/Base' }, { schedule_start_at: 'tomorrow' }]) {
      const { id, deployed } = await timed(config)
      assert.equal(deployed.status, 400, JSON.stringify(config))
      assert.equal(ok(await api('GET', `/workflows/${id}`)).state, 'internal')
    }
  })
})

describe('what a host ends', () => {
  test('a run is told as failed where a host ended it, with what was done until then', async () => {
    ai.script = () => [{ text: 'a' }, { wait: 8000 }, { text: 'b' }]
    const id = await flow([block('s', 'starter'), block('a', 'agent', { model: 'claude-haiku-4-5', input: 'x' })], ['s a'])
    const run = go(id).catch(() => null)
    await new Promise((done) => setTimeout(done, 1500))
    const { executions } = ok(await api('GET', `/workflows/${id}/executions`))
    assert.equal(executions[0].status, 'running', JSON.stringify(executions[0]))
    await socket.crash()
    await run
    for (const table of ['agent_runs', 'workflow_executions']) ok(await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: `update ai.${table} set alive_at = now() - interval '5 minutes' where status = 'running'` } }))
    const [last] = ok(await api('GET', `/workflows/${id}/executions`)).executions
    assert.deepEqual([last.status, /stopped this run/.test(last.error)], ['failed', true])
    assert.equal(ok(await api('GET', `/workflows/${id}/executions/${last.id}/logs`)).block_logs.length, 1)
  })
})
