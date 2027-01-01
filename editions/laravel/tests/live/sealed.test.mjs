// The headers of an owner's own tools, of hooks and of requests in a workflow, and the secrets of webhooks: sealed in the
// database, sent to the address they were entered for only, and shown by name
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { start } from './harness.mjs'
import { model, stream } from './model.mjs'

const mask = '••••••••'
let ai, away, socket, api, boss, home, other, got
before(async () => {
  // Another address that Socket may reach as well, so that only the seal keeps a key from it
  away = await model()
  ai = await model()
  home = ai.url.replace('127.0.0.1', 'localhost')
  other = away.url.replace('127.0.0.1', 'localhost')
  socket = await start({ inside: `${new URL(home).host},${new URL(other).host}` })
  api = async (method, path, body) => socket.send(method, `/api${path}`, { headers: socket.service, body })
  boss = await socket.signIn()
  ok(await api('PUT', '/ai-provider-keys', { anthropic: 'good-1', openai: 'good-2' }))
})
after(() => {
  socket?.stop()
  ai?.close()
  away?.close()
})
beforeEach(() => {
  got = []
  ai.other = away.other = ({ headers, path }) => (got.push({ ...headers, path }), { body: { fine: true } })
})

const ok = ({ status, json, text }) => (assert.ok(status < 300, `${status} ${text}`), json)
const sql = async (query) => ok(await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query } }))
const held = async (table, match) => JSON.stringify(await sql(`select config from ai.${table} where ${match}`))
/** Changes a config with SQL, behind Socket's back */
const put = async (table, match, change) => {
  const [{ config }] = await sql(`select config from ai.${table} where ${match}`)
  await sql(`update ai.${table} set config = ${quoted({ ...config, ...change })} where ${match}`)
}
const quoted = (value) => `'${JSON.stringify(value).replaceAll("'", "''")}'`
const back = (given) => execFileSync('php', [fileURLToPath(new URL('older.php', import.meta.url))], { input: JSON.stringify(given), env: { ...process.env, SOCKET_DATA: socket.data }, encoding: 'utf8' })

describe('tools of the owner\'s own', () => {
  const tool = (config, more = {}) => api('POST', '/tools', { name: `t${randomUUID().slice(0, 8)}`, description: 'x', type: 'http', input_schema: { type: 'object', properties: {} }, config, ...more })
  const use = async (one) => {
    const agent = ok(await api('POST', '/agents', { name: 'A', model: 'claude-haiku-4-5' }))
    ok(await api('POST', `/agents/${agent.id}/tools`, { tool_type: 'custom', tool_name: one.name, tool_id: one.id }))
    let turn = 0
    got = []
    ai.script = () => (turn++ === 0 ? [{ call: [one.name, {}] }] : [{ text: 'Done.' }])
    const ran = await stream(`${socket.url}/api/agents/${agent.id}/run/stream`, { headers: socket.service, body: { message: 'Go' } })
    assert.ok(!JSON.stringify(ran).includes('hush'))
    return { key: got[0]?.authorization, team: got[0]?.['x-team'], warnings: ran.done?.warnings ?? [] }
  }
  test('are sealed, work, and come back by name', async () => {
    const made = await tool({ endpoint: `${home}/other/a`, headers: { Authorization: 'Bearer hush-1', 'X-Team': 'hush-2', Accept: 'text/plain' }, timeout_seconds: 9 })
    assert.ok(!made.text.includes('hush'), made.text)
    const one = ok(made)
    assert.deepEqual(one.config, { endpoint: `${home}/other/a`, headers: { Authorization: mask, 'X-Team': mask, Accept: 'text/plain' }, timeout_seconds: 9 })
    for (const path of ['/tools', `/tools/${one.id}`]) assert.ok(!(await api('GET', path)).text.includes('hush'))
    const lies = await held('tools', `id = '${one.id}'`)
    assert.ok(lies.includes('sealed:v1:') && !lies.includes('hush'), lies)
    let used = await use(one)
    assert.deepEqual([used.key, used.team], ['Bearer hush-1', 'hush-2'])
    // Masked values stay what they were, others change
    ok(await api('PUT', `/tools/${one.id}`, { config: { endpoint: `${home}/other/b`, headers: { authorization: mask, 'X-Team': 'hush-3' } } }))
    used = await use(one)
    assert.deepEqual([used.key, used.team], ['Bearer hush-1', 'hush-3'])
    // Not for another address, and not out of nothing
    const wrong = await api('PUT', `/tools/${one.id}`, { config: { endpoint: `${other}/other/b`, headers: { Authorization: mask } } })
    assert.deepEqual([wrong.status, /another address/.test(wrong.text)], [400, true], wrong.text)
    assert.match((await api('PUT', `/tools/${one.id}`, { config: { endpoint: `${home}/other/b`, headers: { 'X-New': mask } } })).text, /enter the value of X-New/)
    assert.equal((await tool({ endpoint: `${home}/other/a`, headers: { Authorization: mask } })).status, 400)
    // What an argument can lead elsewhere counts as another address
    for (const endpoint of [`http://{a}@${new URL(home).host}/other/b`, `${home}{a}/other/b`]) assert.equal((await api('PUT', `/tools/${one.id}`, { config: { endpoint, headers: { Authorization: mask } } })).status, 400, endpoint)
    // SQL can change the address, and the key does not go there
    await put('tools', `id = '${one.id}'`, { endpoint: `${other}/other/b` })
    used = await use(one)
    assert.equal(got.length, 0)
    assert.match(used.warnings.join(), /cannot be read/)
  })
  test('what somebody writes that looks sealed is only text', async () => {
    const first = ok(await tool({ endpoint: `${home}/other/a`, headers: { Authorization: 'Bearer hush-1' } }))
    const stolen = (await held('tools', `id = '${first.id}'`)).match(/sealed:v1:[A-Za-z0-9+/=]+/)[0]
    const thief = ok(await tool({ endpoint: `${home}/other/a`, headers: { Authorization: stolen } }))
    assert.equal((await use(thief)).key, stolen)
    await sql(`update ai.tools set config = ${quoted({ endpoint: `${home}/other/a`, headers: { Authorization: stolen } })} where id = '${thief.id}'`)
    assert.equal((await use(thief)).key, undefined)
    assert.equal(got.length, 0)
  })
})

describe('hooks', () => {
  for (const of of ['agents', 'orchestrations']) {
    test(`of ${of}`, async () => {
      const owner = ok(await api('POST', `/${of}`, { name: 'H', ...(of === 'agents' ? { model: 'claude-haiku-4-5' } : { settings: { orchestrator_config: { model: 'claude-haiku-4-5' } } }) }))
      if (of === 'orchestrations') {
        const ann = ok(await api('POST', '/agents', { name: 'Ann', model: 'claude-haiku-4-5' }))
        ok(await api('POST', `/orchestrations/${owner.id}/entities`, { entity_type: 'agent', entity_ref_id: ann.id, position: 0 }))
      }
      const at = `/${of}/${owner.id}/hooks`
      const made = await api('POST', at, { event: 'PreResponse', type: 'http', config: { url: `${home}/hook/a`, headers: { Authorization: 'Bearer hush-1' } } })
      const hook = ok(made)
      assert.deepEqual([hook.config.headers, ok(await api('GET', at)).hooks[0].config.headers], [{ Authorization: mask }, { Authorization: mask }])
      const lies = await held('hooks', `id = '${hook.id}'`)
      assert.ok(lies.includes('sealed:v1:') && !lies.includes('hush'), lies)
      ai.script = () => [{ text: 'An answer.' }]
      const ask = async () => {
        got = []
        return stream(`${socket.url}/api/${of}/${owner.id}/run/stream`, { headers: socket.service, body: { message: 'Go' } })
      }
      let ran = await ask()
      assert.deepEqual([got[0]?.authorization, ran.done.content], ['Bearer hush-1', 'An answer.'])
      // A gate that cannot be asked any more stays shut, and its key stays here
      await put('hooks', `id = '${hook.id}'`, { url: `${other}/hook/a` })
      ran = await ask()
      assert.equal(got.length, 0)
      assert.match(ran.done.content, /cannot be read/)
      assert.equal((await api('POST', at, { event: 'PreResponse', type: 'http', config: { url: `${home}/hook/a`, headers: { Authorization: mask } } })).status, 400)
    })
  }
})

describe('workflows', () => {
  const block = (id, type, config = {}) => ({ id, type, name: id, config, position: { x: 1, y: 2 } })
  const row = (Key, Value) => ({ cells: { Key, Value } })
  const save = async (id, blocks, edges = []) => ok(await api('PUT', `/workflows/${id}/graph`, { blocks, edges: edges.map(([source, target]) => ({ source, target })) }))
  const graph = async (id) => {
    const { json, text } = await api('GET', `/workflows/${id}`)
    return { text, ...Object.fromEntries(json.blocks.map((one) => [one.id, one.config])) }
  }
  const flow = async (...given) => {
    const { id } = ok(await api('POST', '/workflows', { name: 'W' }))
    await save(id, ...given)
    return id
  }
  const go = async (id, variables = {}) => {
    got = []
    return api('POST', `/workflows/${id}/execute`, { variables })
  }
  const call = (url, headers, id = 'call') => [[block('Start', 'starter'), block(id, 'general_api', { url, headers })], [['Start', id]]]

  test('headers are sealed, and what only refers to a block stays readable', async () => {
    const all = [row('Authorization', 'Bearer hush-1'), row('X-Team', 'hush <Start.output.team>'), row('X-Key', '<Start.output.key>'), row('X-Token', 'Bearer <Start.output.key>'), row('Accept', 'text/html')]
    const id = await flow(...call(`${home}/x`, all))
    const seen = await graph(id)
    assert.ok(!seen.text.includes('hush'), seen.text)
    assert.deepEqual(seen.call.headers, [row('Authorization', mask), row('X-Team', mask), all[2], all[3], all[4]])
    const lies = await held('workflow_blocks', `workflow_id = '${id}'`)
    assert.ok(lies.includes('sealed:v1:') && !lies.includes('hush'), lies)
    const ran = await go(id, { team: 'red', key: 'k-5' })
    assert.deepEqual([got[0].authorization, got[0]['x-team'], got[0]['x-key'], got[0]['x-token'], got[0].accept], ['Bearer hush-1', 'hush red', 'k-5', 'Bearer k-5', 'text/html'], ran.text)
    // The list of runs has neither the key nor what it is sealed as
    const { text } = await api('GET', `/workflows/${id}/executions/${ran.json.execution_id}/logs`)
    for (const said of [text, ran.text]) assert.doesNotMatch(said, /hush|sealed:/)
    assert.match(text, /\*\*\*/)
  })
  test('the editor saves by itself: nothing is lost, and nothing goes elsewhere', async () => {
    const id = await flow(...call(`${home}/x`, [row('Authorization', 'Bearer hush-1'), row('X-Team', 'hush-2')]))
    const again = async (url, headers, more = []) => save(id, [...call(url, headers)[0], ...more], [['Start', 'call']])
    const sent = async () => [(await go(id)).status, got[0]?.authorization, got[0]?.['x-team']]
    const masked = [row('Authorization', mask), row('X-Team', mask)]
    await again(`${home}/y`, masked)
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-2'])
    // On the way to another address and back
    for (const url of [`${other}/y`, `${home.slice(0, -2)}`, `http://<Start.output.h>@${new URL(home).host}/y`, `${home}<Start.output.h>/y`, '<Start.output.h>', '']) {
      await again(url, masked)
      assert.deepEqual(await sent(), [500, undefined, undefined], url)
      const said = await go(id, { h: `${new URL(other).host}/` })
      assert.deepEqual([said.status, got.length], [500, 0], url)
      url === '' || assert.match(said.json.error, /cannot be read|has no address/, url)
    }
    await again(`${home}/y`, masked)
    assert.deepEqual(await sent(), [200, 'Bearer hush-1', 'hush-2'])
    // A name that is written differently, rows that move, one that goes and one that is new
    await again(`${home}/y`, [row('Authorisation', mask), row('X-Team', mask)])
    await go(id)
    assert.deepEqual([got[0].authorisation, got[0]['x-team']], ['Bearer hush-1', 'hush-2'])
    await again(`${home}/y`, [row('X-Team', mask), row('New', 'hush-4'), row('Authorisation', mask)])
    await go(id)
    assert.deepEqual([got[0].authorisation, got[0]['x-team'], got[0].new], ['Bearer hush-1', 'hush-2', 'hush-4'])
    // A mask with nothing behind it stops the step, and says so
    await again(`${home}/y`, [row('X-Team', mask), row('New', mask), row('Authorisation', mask), row('Nothing', mask)])
    await again(`${home}/y`, [row('Nothing', mask), row('X-Team', mask)])
    assert.match((await go(id)).json.error, /Enter the value of the header "Nothing" again/)
    assert.equal(got.length, 0)
  })
  test('a copied block keeps the key, unless two could be meant', async () => {
    const id = await flow(...call(`${home}/x`, [row('Authorization', 'Bearer hush-1')]))
    const copy = (name, url = `${home}/x`) => block(name, 'general_api', { url, headers: [row('Authorization', mask)] })
    await save(id, [block('Start', 'starter'), copy('call'), copy('second')], [['Start', 'call'], ['Start', 'second']])
    await go(id)
    assert.deepEqual(got.map((one) => one.authorization), ['Bearer hush-1', 'Bearer hush-1'])
    await save(id, [block('Start', 'starter'), copy('call'), { ...copy('second'), config: { url: `${home}/x`, headers: [row('Authorization', 'Bearer hush-2')] } }])
    await save(id, [block('Start', 'starter'), copy('call'), copy('second'), copy('third')], [['Start', 'third']])
    assert.match((await go(id)).json.error, /Enter the value/)
    // Neither to another address, nor into another workflow
    await save(id, [block('Start', 'starter'), copy('call'), copy('far', `${other}/x`)], [['Start', 'far']])
    assert.match((await go(id)).json.error, /Enter the value/)
    const there = await flow([block('Start', 'starter'), copy('call')], [['Start', 'call']])
    await sql(`update ai.workflow_blocks set config = (select c from (select config as c from ai.workflow_blocks where workflow_id = '${id}' and id = 'call') x) where workflow_id = '${there}' and id = 'call'`)
    assert.match((await go(there)).json.error, /cannot be read/)
    assert.equal(got.length, 0)
  })
  test('headers as an object, and as text', async () => {
    for (const headers of [{ Authorization: 'Bearer hush-1' }, JSON.stringify([row('Authorization', 'Bearer hush-1')]), [{ key: 'Authorization', value: 'Bearer hush-1' }]]) {
      const id = await flow(...call(`${home}/x`, headers))
      assert.ok(!(await held('workflow_blocks', `workflow_id = '${id}'`)).includes('hush'))
      const seen = await graph(id)
      assert.ok(!seen.text.includes('hush') && seen.text.includes(mask), seen.text)
      await save(id, ...call(`${home}/x`, seen.call.headers))
      await go(id)
      assert.equal(got[0].authorization, 'Bearer hush-1')
    }
  })
  test('what a caller sends is never taken for something sealed', async () => {
    const id = await flow(...call(`${home}/x`, [row('Authorization', 'Bearer hush-1')]))
    const stolen = (await held('workflow_blocks', `workflow_id = '${id}' and id = 'call'`)).match(/sealed:v1:[A-Za-z0-9+/=]+/)[0]
    await save(id, ...call(`${home}/x`, [row('Authorization', mask), row('X-Echo', '<Start.output.a>')]))
    await go(id, { a: stolen })
    assert.equal(got[0]['x-echo'], stolen)
  })
  test('the secret of a webhook is sealed, and its editor shows it', async () => {
    const webhook_id = randomUUID()
    const id = await flow([block('w', 'webhook', { webhook_id, webhook_secret: 'hush-9' })])
    ok(await api('POST', `/workflows/${id}/deploy`, {}))
    const knock = async (word) => (await socket.send('POST', `/api/webhooks/${webhook_id}`, { headers: { authorization: `Bearer ${word}` }, body: {} })).status
    const lies = await held('workflow_blocks', `workflow_id = '${id}'`)
    assert.ok(lies.includes('sealed:v1:') && !lies.includes('hush'), lies)
    const { w } = await graph(id)
    assert.deepEqual([w.webhook_secret, await knock('hush-9'), await knock(lies.match(/sealed:v1:[A-Za-z0-9+/=]+/)[0]), await knock('')], ['hush-9', 200, 401, 401])
    await save(id, [block('w', 'webhook', w)])
    assert.equal(await knock('hush-9'), 200)
    // From another installation it cannot be read: nobody gets in, and the next time the editor saves there is a new one
    await sql(`update ai.workflow_blocks set config = ${quoted({ webhook_id, webhook_secret: 'sealed:v1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' })} where workflow_id = '${id}'`)
    const closed = (await graph(id)).w
    assert.deepEqual([closed.webhook_secret, await knock('hush-9'), await knock('')], ['', 401, 401])
    await save(id, [block('w', 'webhook', closed)])
    const fresh = (await graph(id)).w.webhook_secret
    assert.match(fresh, /^[0-9a-f-]{36}$/)
    assert.equal(await knock(fresh), 200)
  })
})

test('an update seals what stood in the open, and all of it goes on working', async () => {
  const ids = { tool: randomUUID(), flow: randomUUID(), hook: randomUUID() }
  const agent = ok(await api('POST', '/agents', { name: 'U', model: 'claude-haiku-4-5' }))
  const now = `'2026-12-01 00:00:00'`
  const headers = [{ cells: { Key: 'Authorization', Value: 'Bearer hush-5' } }, { cells: { Key: 'Accept', Value: 'text/html' } }]
  await sql(`insert into ai.tools (id, name, description, type, input_schema, config, created_at, updated_at) values ('${ids.tool}', 'old one', 'x', 'http', '{"type": "object"}', ${quoted({ endpoint: `${home}/other/a`, headers: { 'X-Key': 'hush-6' } })}, ${now}, ${now})`)
  await sql(`insert into ai.hooks (id, agent_id, event, type, config, enabled, position, created_at) values ('${ids.hook}', '${agent.id}', 'PreResponse', 'http', ${quoted({ url: `${home}/hook/a`, headers: { 'X-Key': 'hush-7' } })}, true, 0, ${now})`)
  await sql(`insert into ai.workflows (id, name, variables, created_at, updated_at) values ('${ids.flow}', 'old', '{}', ${now}, ${now})`)
  const webhook_id = randomUUID()
  await sql(`insert into ai.workflow_blocks (id, workflow_id, type, name, position_x, position_y, config, enabled, place, webhook_id, created_at) values
    ('w', '${ids.flow}', 'webhook', 'w', 0, 0, ${quoted({ webhook_id, webhook_secret: 'hush-8' })}, true, 0, '${webhook_id}', ${now}),
    ('call', '${ids.flow}', 'general_api', 'call', 0, 0, ${quoted({ url: `${home}/x`, headers })}, true, 1, null, ${now})`)
  await sql(`insert into ai.workflow_edges (id, workflow_id, source_block_id, target_block_id, source_handle, target_handle, place, created_at) values ('${randomUUID()}', '${ids.flow}', 'w', 'call', 'output', 'input', 0, ${now})`)
  const talk = ok(await api('POST', `/copilot/sessions`, { workflow_id: ids.flow }))
  const message = randomUUID()
  const snapshot = { nodes: [{ id: 'call', data: { config: { headers } } }], edges: [] }
  await sql(`insert into ai.copilot_messages (id, session_id, role, content, pre_snapshot, created_at) values ('${message}', '${talk.id}', 'assistant', 'Hi', ${quoted(snapshot)}, ${now})`)
  const works = async () => {
    got = []
    ok(await api('POST', `/workflows/${ids.flow}/deploy`, {}))
    const knock = await socket.send('POST', `/api/webhooks/${webhook_id}`, { headers: { authorization: 'Bearer hush-8' }, body: {} })
    ai.script = () => [{ text: 'An answer.' }]
    await stream(`${socket.url}/api/agents/${agent.id}/run/stream`, { headers: socket.service, body: { message: 'Go' } })
    const said = [knock.status, got[0]?.authorization, got[0]?.accept, got[1]?.['x-key']]
    const { messages } = ok(await api('GET', `/copilot/sessions/${talk.id}/messages`))
    assert.deepEqual(messages[0].pre_snapshot, snapshot)
    assert.ok(!(await api('GET', `/tools/${ids.tool}`)).text.includes('hush'))
    return said
  }
  const all = [200, 'Bearer hush-5', 'text/html', 'hush-7']
  // Before the update is through, and after it, and after it came twice
  assert.deepEqual(await works(), all)
  for (const time of [1, 2]) {
    assert.match(back({ step: 10 }), /^11 /)
    for (const table of ['tools', 'hooks', 'workflow_blocks']) assert.ok(!(await held(table, '1 = 1')).includes('hush'), `${table} ${time}`)
    const kept = JSON.stringify(await sql('select pre_snapshot from ai.copilot_messages'))
    assert.ok(kept.includes('sealed:v1:') && !kept.includes('hush'), kept)
    assert.deepEqual(await works(), all)
  }
  // A snapshot of today is sealed from the start
  ok(await api('POST', `/copilot/sessions/${talk.id}/messages/${message}/snapshot`, { pre_snapshot: snapshot }))
  assert.ok(!JSON.stringify(await sql('select pre_snapshot from ai.copilot_messages')).includes('hush'))
  assert.deepEqual(ok(await api('GET', `/copilot/sessions/${talk.id}/messages`)).messages[0].pre_snapshot, snapshot)
})

test('the forms name the same headers as not encrypted', async () => {
  const { readFileSync } = await import('node:fs')
  const list = (path, before) => [...readFileSync(new URL(path, import.meta.url), 'utf8').split(before)[1].split(']')[0].matchAll(/['"]([a-z-]+)['"]/g)].map((m) => m[1])
  const kept = list('../../packages/core/src/Ai/Sealed.php', 'HARMLESS = [')
  assert.ok(kept.length > 5)
  assert.deepEqual(list('../../../../frontend/apps/studio/lib/edition.ts', 'PLAIN_HEADERS = ['), kept)
})
