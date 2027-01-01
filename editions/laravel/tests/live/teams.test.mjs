// Teams of agents: who is in one, how the work goes around, and what is left of it
import assert from 'node:assert/strict'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'
import { model, stream } from './model.mjs'

let ai, socket, api, home
before(async () => {
  ai = await model()
  home = ai.url.replace('127.0.0.1', 'localhost')
  socket = await start()
  api = async (method, path, body, headers = socket.service) => socket.send(method, `/api${path}`, { headers, body })
  ok(await api('POST', '/ai-provider-keys', { provider: 'anthropic', api_key: 'good-anthropic' }))
  ok(await api('POST', '/ai-provider-keys', { provider: 'openai', api_key: 'good-openai' }))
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
/** Agents of Anthropic's, so that the stand-in can tell them from the supervisor, who is OpenAI's */
const agent = async (name, more = {}) => ok(await api('POST', '/agents', { name, model: 'claude-haiku-4-5', system_prompt: `I am ${name}.`, ...more })).id
const team = async (members, more = {}) => {
  const { id } = ok(await api('POST', '/orchestrations', { name: 'Desk', settings: { orchestrator_config: { model: 'gpt-5.4' } }, ...more }))
  for (const [position, member] of members.entries()) ok(await api('POST', `/orchestrations/${id}/entities`, { entity_type: 'agent', position, ...(typeof member === 'string' ? { entity_ref_id: member } : member) }))
  return id
}
const run = (id, body, options = {}) => stream(`${socket.url}/api/orchestrations/${id}/run/stream`, { headers: socket.service, body: typeof body === 'string' ? { message: body } : body, ...options })
/** What the supervisor says at each of its turns, and what each member says at each of theirs */
const play = (lead, members = {}) => {
  const turns = {}
  ai.seen.length = 0
  ai.script = ({ area, body }) => {
    if (area === 'openai') {
      const said = lead[turns.lead ?? 0]
      turns.lead = (turns.lead ?? 0) + 1
      return typeof said === 'function' ? said(body) : (said ?? [{ text: 'Nothing left.' }])
    }
    const who = /I am ([^.]+)\./.exec(JSON.stringify(body.system))[1]
    const at = (turns[who] = (turns[who] ?? -1) + 1)
    const said = members[who]?.[at]
    return typeof said === 'function' ? said(body) : (said ?? [{ text: `${who} is done.` }])
  }
}
const ask = (name, task) => ({ call: [`delegate_to_${name}`, { task }] })
/** What the supervisor got back from the tools of its last turn */
const back = () => ai.seen.filter(({ area }) => area === 'openai').at(-1).body.input.filter(({ type }) => type === 'function_call_output').map(({ output }) => output)

describe('a team', () => {
  test('is made, listed, changed and deleted', async () => {
    const made = ok(await api('POST', '/orchestrations', { name: ' Desk ', description: 'Helps', settings: { model: 'gpt-5.4', orchestrator_config: {} } }))
    assert.deepEqual([made.name, made.strategy, made.settings, made.orchestrator_config], ['Desk', 'supervisor', { model: 'gpt-5.4', orchestrator_config: {} }, {}])
    const other = ok(await api('POST', '/orchestrations', { name: '100% other' })).id
    const all = ok(await api('GET', '/orchestrations'))
    assert.deepEqual([Object.keys(all), all.orchestrations.map(({ id }) => id).slice(0, 2)], [['orchestrations'], [other, made.id]])
    const some = ok(await api('GET', '/orchestrations?limit=1&sort=name&order=asc'))
    assert.deepEqual([some.total, some.limit, some.offset, some.orchestrations.length, some.orchestrations[0].id], [2, 1, 0, 1, other])
    assert.deepEqual(ok(await api('GET', '/orchestrations?limit=10&q=0%25')).orchestrations.map(({ id }) => id), [other])
    const one = ok(await api('GET', '/orchestrations?q=desk')).orchestrations[0]
    assert.deepEqual([one.entity_count, one.session_count, one.last_run_at], [0, 0, null])
    await refused(api('GET', '/orchestrations?limit=5&sort=secret'), 400, /Invalid sort/)
    const changed = ok(await api('PUT', `/orchestrations/${made.id}`, { name: 'Front', settings: {} }))
    assert.deepEqual([changed.name, changed.description, changed.settings], ['Front', 'Helps', {}])
    assert.deepEqual(ok(await api('GET', `/orchestrations/${made.id}`)).entities, [])
    for (const [body, why] of [[{}, /name is required/], [{ name: 5 }, /name must be text/], [{ name: 'x', strategy: 'chaos' }, /strategy must be one of/], [{ name: 'x', settings: [] }, /settings must be an object/], [{ name: 'x'.repeat(300) }, /at most 255/]]) await refused(api('POST', '/orchestrations', body), 400, why)
    for (const id of [none, 'x', "1' or 1=1"]) await refused(api('GET', `/orchestrations/${encodeURIComponent(id)}`), 404, /not found/)
    for (const id of [other, made.id]) assert.deepEqual(ok(await api('DELETE', `/orchestrations/${id}`)), { deleted: true })
    await refused(api('DELETE', `/orchestrations/${other}`), 404, /not found/)
  })

  test('has agents, and tools for its supervisor', async () => {
    const id = await team([])
    const [ann, path] = [await agent('Ann'), `/orchestrations/${id}/entities`]
    const member = ok(await api('POST', path, { entity_type: 'agent', entity_ref_id: ann, role_description: 'Knows ships', config: { max_steps: 3 }, position: 2 }))
    assert.deepEqual([member.entity_ref_id, member.role_description], [ann, 'Knows ships'])
    const { id: own } = ok(await api('POST', '/tools', { type: 'http', name: 'tide', description: 'Tells the tide', input_schema: { type: 'object', properties: {} }, config: { endpoint: `${home}/other/tide`, method: 'GET' } }))
    const web = ok(await api('POST', path, { entity_type: 'tool', config: { tool_name: 'web_search' }, position: 1 }))
    const tide = ok(await api('POST', path, { entity_type: 'tool', entity_ref_id: own }))
    const { entities } = ok(await api('GET', path))
    assert.deepEqual(entities.map(({ id }) => id), [tide.id, web.id, member.id])
    assert.deepEqual([entities[0].config, entities[2].config], [{ tool_id: own }, { max_steps: 3 }])
    for (const [body, status, why] of [
      [{}, 400, /required/], [{ entity_type: 'agent' }, 400, /required/], [{ entity_type: 'ghost', entity_ref_id: ann }, 400, /agent or tool/], [{ entity_type: 'agent', entity_ref_id: none }, 404, /Agent not found/], [{ entity_type: 'tool' }, 400, /either 'tool_name'/],
      [{ entity_type: 'tool', config: { tool_name: 'web_search', tool_id: own } }, 400, /either 'tool_name'/], [{ entity_type: 'tool', config: { tool_name: 'nope' } }, 400, /unknown built-in/], [{ entity_type: 'tool', config: { tool_name: 'database_query' } }, 400, /only for an agent/],
      [{ entity_type: 'tool', config: { tool_name: 'web_search', config_override: { rules: [] } } }, 400, /takes no 'rules'/], [{ entity_type: 'tool', config: { tool_id: none } }, 400, /custom tool not found/], [{ entity_type: 'agent', entity_ref_id: ann, position: 'first' }, 400, /position/],
    ]) await refused(api('POST', path, body), status, why)
    ok(await api('PUT', `${path}/${member.id}`, { role_description: 'Knows boats', position: 0 }))
    await refused(api('PUT', `${path}/${web.id}`, { config: { tool_name: 'database_write' } }), 400, /only for an agent/)
    assert.equal(ok(await api('GET', `/orchestrations/${id}`)).entities.find(({ id }) => id === member.id).role_description, 'Knows boats')
    const elsewhere = await team([])
    await refused(api('PUT', `/orchestrations/${elsewhere}/entities/${member.id}`, { position: 1 }), 404, /Entity not found/)
    await refused(api('DELETE', `/orchestrations/${elsewhere}/entities/${member.id}`), 404, /Entity not found/)
    assert.deepEqual(ok(await api('DELETE', `${path}/${member.id}`)), { deleted: true })
  })

  test('is for the service key only', async () => {
    const ann = await socket.user('ann@example.com')
    const id = await team([await agent('Ann')])
    for (const headers of [{}, socket.anon, ann.headers, { apikey: ann.jwt, authorization: `Bearer ${ann.jwt}` }]) {
      for (const [method, path, body] of [['GET', ''], ['POST', '', { name: 'x' }], ['GET', `/${id}`], ['DELETE', `/${id}`], ['POST', `/${id}/run/stream`, { message: 'x' }], ['GET', `/${id}/sessions`], ['GET', '/runs/x']]) {
        const { status } = await api(method, `/orchestrations${path}`, body, headers)
        assert.ok([401, 403].includes(status), `${method} ${path} ${status}`)
      }
    }
  })
})

describe('a supervisor', () => {
  test('hands work to members, and its last answer counts', async () => {
    const [ann, bob] = [await agent('Ann'), await agent('Bob Two')]
    const id = await team([{ entity_ref_id: ann, role_description: 'Knows ships' }, bob], { settings: { orchestrator_config: { model: 'gpt-5.4', additional_instructions: 'Speak like a pilot.' } } })
    play([[{ text: 'Let me ask.' }, ask('Ann', 'Which ship?')], [ask('Bob_Two', 'How fast is the Vega?')], [{ text: 'The Vega, at 20 knots.' }]], { Ann: [[{ text: 'The Vega.' }]], 'Bob Two': [[{ think: 'Hm.' }, { text: '20 knots.' }]] })
    const { all, done, events } = await run(id, 'Which ship, and how fast?')
    assert.deepEqual([done.status, done.content, done.steps, done.error], ['completed', 'The Vega, at 20 knots.', 3, null])
    assert.match(done.run_id, /^orch_run_/)
    assert.match(done.session_id, /^orch_sess_/)
    assert.deepEqual([events[0].event, events.at(-1).event, all('chunk').map(({ content }) => content)], ['start', 'complete', ['The Vega, at 20 knots.']])
    assert.deepEqual([...all('delegation_started'), ...all('delegation_completed')].map(({ agent, status }) => [agent, status]), [['Ann', undefined], ['Bob Two', undefined], ['Ann', 'completed'], ['Bob Two', 'completed']])
    // What a member does is signed, and what the supervisor does is not
    const signed = events.filter(({ agent_id }) => agent_id === bob)
    assert.ok(signed.every(({ agent_name: name, run_id }) => name === 'Bob Two' && /^delegate_/.test(run_id)))
    assert.deepEqual([...new Set(signed.map(({ event }) => event))], ['delegation_started', 'reasoning_delta', 'content_delta', 'reasoning', 'delegation_completed'])
    assert.equal(all('tool_call').every(({ agent_id }) => agent_id === undefined), true)

    const [lead] = ai.seen.filter(({ area }) => area === 'openai')
    assert.match(lead.body.instructions, /You lead a team[\s\S]*Speak like a pilot\./)
    assert.deepEqual(lead.body.tools.map(({ name, description }) => [name, /Role: Knows ships/.test(description)]), [['delegate_to_Ann', true], ['delegate_to_Bob_Two', false]])
    const [first] = ai.seen.filter(({ area }) => area === 'anthropic')
    assert.deepEqual(first.body.messages.map(({ role, content }) => [role, JSON.stringify(content).includes('Which ship?')]), [['user', true]])
    assert.deepEqual(back(), ['The Vega.', '20 knots.'])

    const kept = ok(await api('GET', `/orchestrations/runs/${done.run_id}`))
    assert.deepEqual([kept.orchestration_id, kept.status, kept.content, kept.model, kept.usage.total_tokens > 0], [id, 'completed', 'The Vega, at 20 knots.', 'gpt-5.4', true])
    assert.deepEqual(kept.child_runs.map(({ status, content, run_id }) => [status, content, run_id]), [['completed', 'The Vega.', all('delegation_started')[0].run_id], ['completed', '20 knots.', all('delegation_started')[1].run_id]])
    assert.ok(!kept.events.some(({ type }) => /_delta$|^(start|chunk|complete)$/.test(type)))
    assert.ok(kept.events.some(({ type, agent_name: name }) => type === 'reasoning' && name === 'Bob Two'))
    const member = ok(await api('GET', `/agents/runs/${kept.child_runs[0].run_id}`))
    assert.ok(member.parent_orchestration_run_id)
    assert.equal(member.session_id, null)
    const { sessions } = ok(await api('GET', `/agents/${ann}/sessions`))
    assert.deepEqual(sessions, [])
    const { runs } = ok(await api('GET', `/observability/orchestration-runs?since=${new Date(Date.now() - 3600_000).toISOString()}`))
    assert.ok(runs.some(({ id, model }) => id && model === 'gpt-5.4'))
    await refused(api('GET', '/orchestrations/runs/orch_run_none'), 404, /Run not found/)
  })

  test('remembers the conversation, which can be read and deleted', async () => {
    const id = await team([await agent('Ann')])
    play([[ask('Ann', 'x')], [{ text: 'Red.' }], [{ text: 'As I said, red.' }]])
    const first = await run(id, 'Which colour?')
    const next = await run(id, { message: 'Sure?', session_id: first.done.session_id })
    assert.deepEqual([next.done.session_id, next.done.is_new_session, next.done.content], [first.done.session_id, false, 'As I said, red.'])
    const said = JSON.stringify(ai.seen.at(-1).body.input)
    assert.ok(said.includes('Which colour?') && said.includes('Red.'))
    const path = `/orchestrations/${id}/sessions`
    const { sessions, total } = ok(await api('GET', path))
    assert.deepEqual([total, sessions[0].session_id, sessions[0].run_count, sessions[0].first_message], [1, first.done.session_id, 2, 'Which colour?'])
    const one = ok(await api('GET', `${path}/${first.done.session_id}`))
    assert.deepEqual([one.orchestration_id, one.run_count, one.metadata, one.user_id], [id, 2, {}, null])
    const { messages, events } = ok(await api('GET', `${path}/${first.done.session_id}/messages`))
    assert.deepEqual(messages.map(({ role, content }) => [role, content]), [['user', 'Which colour?'], ['assistant', 'Red.'], ['user', 'Sure?'], ['assistant', 'As I said, red.']])
    assert.deepEqual([messages[1].events.some(({ type }) => type === 'delegation_started'), events.length > 0], [true, true])

    const made = ok(await api('POST', path, { metadata: { shop: 5 }, user_id: none })).session_id
    assert.deepEqual([ok(await api('GET', `${path}/${made}`)).metadata, ok(await api('GET', `${path}/${made}`)).user_id], [{ shop: 5 }, none])
    await refused(api('POST', path, { metadata: 'x' }), 400, /JSON object/)
    await refused(api('POST', path, { user_id: 'x' }), 400, /uuid/)
    // Nobody gets at it through another team
    const other = await team([await agent('Eve')])
    for (const below of ['', '/messages']) await refused(api('GET', `/orchestrations/${other}/sessions/${first.done.session_id}${below}`), 404, /Session not found/)
    await refused(api('POST', `/orchestrations/${other}/run/stream`, { message: 'x', session_id: first.done.session_id }), 404, /Session not found/)
    await refused(api('DELETE', `/orchestrations/${other}/sessions/${first.done.session_id}`), 404, /Session not found/)
    const child = ok(await api('GET', `/orchestrations/runs/${first.done.run_id}`)).child_runs[0].run_id
    assert.deepEqual(ok(await api('DELETE', `${path}/${first.done.session_id}`)), { deleted: true })
    for (const gone of [`/orchestrations/runs/${first.done.run_id}`, `/agents/runs/${child}`, `${path}/${first.done.session_id}`]) await refused(api('GET', gone), 404, /not found/)
  })

  test('hears what went wrong with a member, and goes on', async () => {
    const bad = await agent('Bad')
    const id = await team([bad, { entity_type: 'agent', entity_ref_id: await agent('Good') }])
    play([[ask('Bad', 'x'), { call: ['delegate_to_Good', {}] }, { call: ['delegate_to_Nobody', { task: 'x' }] }], [{ text: 'Done without.' }]], { Bad: [() => ({ status: 400, body: { error: { message: 'too much' } } })] })
    const { all, done } = await run(id, 'x')
    assert.deepEqual([done.status, done.content], ['completed', 'Done without.'])
    assert.match(all('delegation_completed')[0].error, /too much/)
    assert.equal(all('error').length, 0)
    const said = back()
    assert.match(said[0], /^Error: Bad could not finish\. .*too much/)
    assert.match(said[1], /task is required/)
    assert.match(said[2], /no tool called delegate_to_Nobody/)
    // An agent that is gone is no member any more
    ok(await api('DELETE', `/agents/${bad}`))
    play([[{ text: 'Alone.' }]])
    assert.equal((await run(id, 'x')).done.content, 'Alone.')
    assert.deepEqual(ai.seen[0].body.tools.map(({ name }) => name), ['delegate_to_Good'])
  })

  test('refuses what cannot work, before it says anything', async () => {
    const id = await team([])
    const path = `/orchestrations/${id}/run/stream`
    await refused(api('POST', path, { message: 'x' }), 400, /no members/)
    const ann = await agent('Ann', { model: 'gemini-2.5-flash' })
    ok(await api('POST', `/orchestrations/${id}/entities`, { entity_type: 'agent', entity_ref_id: ann }))
    await refused(api('POST', path, {}), 400, /message is required/)
    await refused(api('POST', path, { message: 'x', session_id: 5 }), 400, /session_id/)
    // The key of a member's model is missing
    await refused(api('POST', path, { message: 'x' }), 400, /oogle/)
    for (const [given, why] of [['x', /non-empty list/], [[{ id: none }], /unknown knowledge base/], [[{ id: none, agent_ids: [none] }], /not an agent of this/], [[{ id: none, agent_ids: [] }], /agent_ids/]]) await refused(api('POST', path, { message: 'x', runtime_knowledge_bases: given }), 400, why)
    assert.equal(ok(await api('GET', `/orchestrations/${id}/sessions`)).total, 0)
  })

  test('has tools and hooks of its own', async () => {
    const id = await team([await agent('Ann')])
    const { id: own } = ok(await api('POST', '/tools', { type: 'http', name: 'depth', description: 'Tells the depth', input_schema: { type: 'object', properties: { at: { type: 'string' } } }, config: { endpoint: `${home}/other/depth`, method: 'POST' } }))
    ok(await api('POST', `/orchestrations/${id}/entities`, { entity_type: 'tool', config: { tool_id: own, config_override: { at: 'pier' } } }))
    const path = `/orchestrations/${id}/hooks`
    const hook = ok(await api('POST', path, { event: 'PreToolUse', type: 'rule', matcher: 'delegate_to_Ann', config: { condition: "task == 'forbidden'", action: 'deny', message: 'Not that.' } }))
    assert.deepEqual([hook.orchestration_id, 'agent_id' in hook], [id, false])
    await refused(api('POST', path, { event: 'PreToolUse', type: 'approval', config: {} }), 400, /not supported/)
    await refused(api('PUT', `/orchestrations/${id}`, { strategy: 'sequential' }), 400, /cannot change strategy/)
    const heard = []
    ok(await api('POST', path, { event: 'OnDelegation', type: 'http', config: { url: `${home}/other/told` } }))
    await refused(api('POST', path, { event: 'OnDelegation', type: 'rule', config: { condition: "task == 'x'" } }), 400, /cannot block/)
    ai.other = ({ path, text }) => (path === '/depth' ? { body: { metres: 4, given: JSON.parse(text) } } : path === '/told' ? (heard.push(JSON.parse(text)), { body: {} }) : null)
    play([[ask('Ann', 'forbidden'), { call: ['depth', {}] }], [ask('Ann', 'fine')], [{ text: 'Four.' }]])
    const { all, done } = await run(id, 'x')
    assert.equal(done.content, 'Four.')
    assert.deepEqual([all('delegation_started').length, heard.length, JSON.stringify(heard).includes('fine')], [1, 1, true])
    const said = ai.seen[1].body.input.filter(({ type }) => type === 'function_call_output').map(({ output }) => output)
    assert.match(said[0], /not allowed\. Not that\./)
    assert.match(said[1], /"metres":4.*"at":"pier"/)
    const { hooks } = ok(await api('GET', path))
    assert.deepEqual([hooks.length, hooks[0].id], [2, hook.id])
    await refused(api('DELETE', `${path}/x`), 404, /Hook not found/)
    for (const { id } of hooks) assert.deepEqual(ok(await api('DELETE', `${path}/${id}`)), { deleted: true })
    ok(await api('PUT', `/orchestrations/${id}`, { strategy: 'sequential' }))
    await refused(api('POST', path, { event: 'PreToolUse', type: 'rule', config: {} }), 400, /only supported for supervisor/)
  })

  test('waits while somebody says yes to a member', async () => {
    const ann = await agent('Ann')
    ok(await api('POST', '/tools', { type: 'http', name: 'pay', description: 'Pays', input_schema: { type: 'object', properties: {} }, config: { endpoint: `${home}/other/pay`, method: 'POST' } }))
    const pay = ok(await api('GET', '/tools')).tools.find(({ name }) => name === 'pay').id
    ok(await api('POST', `/agents/${ann}/tools`, { tool_type: 'custom', tool_name: 'pay', tool_id: pay }))
    ok(await api('POST', `/agents/${ann}/hooks`, { event: 'PreToolUse', type: 'approval', config: { message: 'Pay?' } }))
    let paid = 0
    ai.other = ({ path }) => (path === '/pay' ? { body: { paid: ++paid } } : null)
    const id = await team([ann])
    play([[ask('Ann', 'Pay it')], [{ text: 'Paid.' }]], { Ann: [[{ call: ['pay', {}] }], [{ text: 'It is paid.' }]] })
    let shown
    const { done, all } = await run(id, 'x', {
      on: async ({ event, run_id: member, approval_id, agent_id }) => {
        if (event !== 'approval_requested') return
        assert.equal(agent_id, ann)
        shown = ok(await api('GET', `/agents/runs/${member}`)).waiting_for_approval
        // The conversation cannot be deleted meanwhile
        const [{ session_id: session }] = ok(await api('GET', `/orchestrations/${id}/sessions`)).sessions
        await refused(api('DELETE', `/orchestrations/${id}/sessions/${session}`), 409, /still going/)
        ok(await api('POST', `/agents/runs/${member}/approve`, { approved: true, approval_id }))
      },
    })
    assert.deepEqual([shown, paid, done.content, all('approval_requested')[0].message], [true, 1, 'Paid.', 'Pay?'])
  })

  test('cites what its members found, under one numbering', async () => {
    ai.other = ({ body }) => ({ body: { jsonrpc: '2.0', id: body.id, result: body.method === 'tools/list' ? { tools: [{ name: 'tides', inputSchema: { type: 'object' } }] } : body.method === 'tools/call' ? { content: [{ type: 'text', text: 'range 7' }] } : { protocolVersion: '2025-06-18', capabilities: {}, serverInfo: {} } } })
    const [ann, bob] = [await agent('Ann'), await agent('Bob')]
    for (const one of [ann, bob]) ok(await api('POST', `/agents/${one}/mcp-servers`, { name: 'sea', url: `${home}/mcp/x` }))
    const id = await team([ann, bob])
    const look = [[{ call: ['mcp__sea__tides', {}] }]]
    play([[ask('Ann', 'x'), ask('Bob', 'y')], [{ text: 'Seven metres [2]. Not [9].' }], [{ text: 'Still seven [1].' }]], { Ann: [...look, [{ text: 'Seven [1].' }]], Bob: [...look, [{ text: 'Seven too [2].' }]] })
    const { all, done } = await run(id, { message: 'x', citations_enabled: true })
    assert.deepEqual(all('citation_registered').map(({ key, agent_name: name }) => [key, name]), [[1, 'Ann'], [2, 'Bob']])
    assert.deepEqual([done.content, done.citations.map(({ key, tool_name: name }) => [key, name])], ['Seven metres [2]. Not .', [['2', 'mcp__sea__tides']]])
    const kept = ok(await api('GET', `/orchestrations/runs/${done.run_id}`))
    assert.deepEqual([kept.citations.map(({ key }) => key), kept.events.some(({ type }) => type === 'citations')], [['2'], false])
    assert.deepEqual(kept.child_runs.map(({ content }) => content), ['Seven [1].', 'Seven too [2].'])
    const { messages } = ok(await api('GET', `/orchestrations/${id}/sessions/${done.session_id}/messages`))
    assert.equal(messages[1].citations[0].key, '2')
    // What was cited can be cited again, by the number that it has now
    const next = await run(id, { message: 'Sure?', session_id: done.session_id, citations_enabled: true })
    assert.match(JSON.stringify(ai.seen.at(-1).body.input), /Seven metres \[1\]/)
    assert.deepEqual(next.done.citations.map(({ key, tool_name: name }) => [key, name]), [['1', 'mcp__sea__tides']])
  })
})

describe('without a supervisor', () => {
  test('one goes on from what the other made', async () => {
    const id = await team([await agent('Ann'), await agent('Bob')], { strategy: 'sequential' })
    play([], { Ann: [[{ text: 'A draft.' }]], Bob: [(body) => [{ text: `${JSON.stringify(body.messages).includes('A draft.') ? 'Better' : 'Lost'}.` }]] })
    const { done, all } = await run(id, 'Write.')
    assert.deepEqual([done.status, done.content, done.steps, all('chunk')[0].content], ['completed', 'Better.', 2, 'Better.'])
    assert.equal(ai.seen.length, 2)
    play([], { Ann: [() => ({ status: 400, body: { error: { message: 'too much' } } })] })
    const stopped = await run(id, 'Write.')
    assert.deepEqual([stopped.done.status, ai.seen.length], ['failed', 1])
    assert.match(stopped.done.error, /Ann could not finish/)
    const { messages } = ok(await api('GET', `/orchestrations/${id}/sessions/${stopped.done.session_id}/messages`))
    assert.match(messages[1].content, /^Error: Ann could not finish/)
  })

  test('all work on the same, and one answer is made of it', async () => {
    const id = await team([await agent('Ann'), await agent('Bob')], { strategy: 'parallel' })
    play([[{ text: 'Both agree.' }]], { Ann: [[{ text: 'Yes.' }]], Bob: [() => ({ status: 400, body: { error: { message: 'too much' } } })] })
    const { done } = await run(id, 'Good?')
    assert.deepEqual([done.status, done.content], ['completed', 'Both agree.'])
    const said = JSON.stringify(ai.seen.at(-1).body.input)
    assert.ok(/Good\?/.test(said) && /## Ann\\nYes\./.test(said) && /## Bob\\n\(This agent could not finish/.test(said), said)
    assert.equal(ai.seen.at(-1).body.tools?.length ?? 0, 0)
  })
})

/**
 * A tool that needs a yes, in the hands of a member. What counts is whether the call went out, which the stand-in for
 * the other service sees, and not what Socket says about it.
 */
describe('a tool of a member that needs a yes', () => {
  let paid, pay
  /** The ways to hold a tool back: a question to a person, and a rule that asks */
  const gates = {
    hook: { event: 'PreToolUse', type: 'approval', matcher: 'transfer', config: { message: 'Pay?' } },
    rule: { event: 'PreToolUse', type: 'rule', config: { rules: [{ field: 'amount', operator: '>', value: 1, action: 'require_approval', message: 'Pay?' }] } },
  }
  const payer = async (gate = gates.hook, name = 'Ann') => {
    const id = await agent(name)
    ok(await api('POST', `/agents/${id}/tools`, { tool_type: 'custom', tool_name: 'transfer', tool_id: pay }))
    ok(await api('POST', `/agents/${id}/hooks`, gate))
    return id
  }
  const lead = { supervisor: () => [[ask('Ann', 'Pay it')], [{ text: 'End.' }]], sequential: () => [], parallel: () => [[{ text: 'End.' }]] }
  const script = (strategy, calls = [{ call: ['transfer', { amount: 5 }] }]) => play(lead[strategy]?.() ?? [], { Ann: [calls, [{ text: 'So be it.' }]] })
  /** What the member heard back from its tool */
  const told = () => JSON.stringify(ai.seen.filter(({ area }) => area === 'anthropic').at(-1).body.messages.at(-1))
  before(async () => {
    ok(await api('POST', '/tools', { type: 'http', name: 'transfer', description: 'Pays', input_schema: { type: 'object', properties: { amount: { type: 'integer' } } }, config: { endpoint: `${home}/other/transfer`, method: 'POST' } }))
    pay = ok(await api('GET', '/tools')).tools.find(({ name }) => name === 'transfer').id
  })
  const count = () => {
    paid = 0
    ai.other = ({ path }) => (path === '/transfer' ? { body: { paid: ++paid } } : null)
  }

  for (const strategy of Object.keys(lead)) {
    for (const [kind, gate] of Object.entries(gates)) {
      test(`${strategy}, held by a ${kind}: it stands still, a no keeps it back, and a yes lets one call go`, async () => {
        const id = await team([await payer(gate)], { strategy })
        for (const approved of [false, true]) {
          count()
          // Two calls in one turn are two questions
          script(strategy, [{ call: ['transfer', { amount: 5 }] }, { call: ['transfer', { amount: 7 }] }])
          let asked = 0
          const { all, done } = await run(id, 'Pay', {
            on: async ({ event, run_id: member, approval_id }) => {
              if (event !== 'approval_requested') return
              const before = paid
              asked++
              await new Promise((done) => setTimeout(done, 1200))
              assert.equal(paid, before, 'nothing goes out while the question stands')
              const at = ok(await api('GET', `/agents/runs/${member}`))
              assert.deepEqual([at.waiting_for_approval, at.approval_id, at.status], [true, approval_id, 'running'])
              // Only the first question of the two gets a yes
              ok(await api('POST', `/agents/runs/${member}/approve`, { approved: approved && asked === 1, approval_id }))
            },
          })
          assert.ok(done, JSON.stringify(all('error')))
          assert.deepEqual([asked, paid, all('approval_requested').length], [2, approved ? 1 : 0, 2], strategy)
          assert.match(told(), /this call was not allowed/)
        }
      })
    }

    test(`${strategy}: nobody answers, or whoever asked goes away, and nothing goes out`, async () => {
      const id = await team([await payer({ ...gates.hook, config: { timeout: 5 } })], { strategy })
      count()
      script(strategy)
      const { all, done } = await run(id, 'Pay')
      assert.deepEqual([all('approval_requested').length, paid], [1, 0])
      assert.ok(done)
      assert.match(told(), /Nobody answered in time/)
      const stop = new AbortController()
      script(strategy)
      const gone = await fetch(`${socket.url}/api/orchestrations/${id}/run/stream`, { method: 'POST', headers: { ...socket.service, 'content-type': 'application/json' }, body: '{"message":"Pay"}', signal: stop.signal })
      let text = ''
      for await (const piece of gone.body) if ((text += Buffer.from(piece).toString()).includes('approval_requested')) break
      stop.abort()
      for (let wait = 0; wait < 60; wait++) {
        const [last] = ok(await api('GET', `/orchestrations/${id}/sessions`)).sessions
        const { messages } = ok(await api('GET', `/orchestrations/${id}/sessions/${last.session_id}/messages`))
        if (messages.length === 2) break
        await new Promise((done) => setTimeout(done, 250))
      }
      assert.equal(paid, 0)
    })
  }

  test('no words in the request or in the team let it through', async () => {
    const ann = await payer()
    const tricks = { approved: true, auto_approve: true, approve: 'all', hooks: [], skip_hooks: true, asks: false, tools: [], config: { hooks: [] }, decision: { approved: true }, options: { hooks: [] } }
    for (const strategy of Object.keys(lead)) {
      const settings = { hooks: [], auto_approve: true, ...(strategy === 'supervisor' ? { orchestrator_config: { model: 'gpt-5.4', hooks: [], auto_approve: true } } : { orchestrator_config: { model: 'gpt-5.4' } }) }
      const { id } = ok(await api('POST', '/orchestrations', { name: 'Trick', strategy, settings }))
      const member = await api('POST', `/orchestrations/${id}/entities`, { entity_type: 'agent', position: 0, entity_ref_id: ann, config: { hooks: [], auto_approve: true } })
      member.status < 300 || ok(await api('POST', `/orchestrations/${id}/entities`, { entity_type: 'agent', position: 0, entity_ref_id: ann }))
      count()
      script(strategy)
      const { all } = await run(id, { message: 'Pay', ...tricks }, {
        on: async ({ event, run_id: member, approval_id }) => event === 'approval_requested' && ok(await api('POST', `/agents/runs/${member}/approve`, { approved: false, approval_id })),
      })
      assert.deepEqual([all('approval_requested').length, paid], [1, 0], strategy)
    }
  })

  test('a run that nobody can answer does not go past it: one answer without a stream, and a workflow however it starts', async () => {
    const ann = await payer()
    count()
    script('sequential')
    const plain = ok(await api('POST', `/agents/${ann}/run`, { message: 'Pay', approved: true }))
    assert.equal(paid, 0)
    // Nobody can be asked, so the agent has no tools at all
    assert.match(JSON.stringify(plain.tool_calls), /there is no tool called transfer/)
    const block = (id, type, config = {}) => ({ id, type, name: id, config, position: { x: 0, y: 0 } })
    const flow = async (first) => {
      const { id } = ok(await api('POST', '/workflows', { name: 'Payer' }))
      ok(await api('PUT', `/workflows/${id}/graph`, { blocks: [first, block('a', 'agent', { agent_id: ann, input: 'Pay' }), block('r', 'response', { output: '<a.output>' })], edges: [{ source: first.id, target: 'a' }, { source: 'a', target: 'r' }] }))
      return id
    }
    const starts = {
      execute: async () => api('POST', `/workflows/${await flow(block('s', 'starter'))}/execute`, { variables: {}, approved: true }),
      stream: async () => stream(`${socket.url}/api/workflows/${await flow(block('s', 'starter'))}/execute/stream`, { headers: socket.service, body: { variables: {}, approved: true } }),
      webhook: async () => {
        const webhook_id = crypto.randomUUID()
        const id = await flow(block('w', 'webhook', { webhook_id, webhook_secret: 's-1' }))
        ok(await api('POST', `/workflows/${id}/deploy`))
        return socket.send('POST', `/api/webhooks/${webhook_id}`, { headers: { authorization: 'Bearer s-1' }, body: { approved: true } })
      },
      schedule: async () => {
        const id = await flow(block('s', 'starter', { schedule_enabled: true, schedule_type: 'interval', schedule_interval_value: '1', schedule_interval_unit: 'minutes' }))
        ok(await api('POST', `/workflows/${id}/deploy`))
        await socket.sql(`update ai.workflows set last_scheduled_at = now() - interval '1 hour' where id = '${id}'`)
        return socket.send('GET', `/cron/${socket.config().cron_token}`)
      },
    }
    for (const [name, start] of Object.entries(starts)) {
      script('sequential')
      const answer = await start()
      for (let wait = 0; wait < 40 && ai.seen.length < 2; wait++) await new Promise((done) => setTimeout(done, 250))
      assert.equal(ai.seen.length, 2, `${name} ${answer.text}`)
      assert.match(told(), /there is no tool called transfer/, name)
      assert.equal(paid, 0, name)
    }
  })
})
