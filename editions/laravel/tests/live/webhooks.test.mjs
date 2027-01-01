// Webhooks about projects and the team
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, there, base
let got = []
let answer = 200
const org = '/api/platform/organizations/default-org-slug'
const all = `${org}/webhooks`
const ofFirst = '/api/platform/projects/default/webhooks'
const form = (more = {}) => ({ name: 'mine', url: `${base}/in`, description: 'about', enabled: true, eventTypes: ['*'], customHeaders: [{ key: 'X-Key', value: 'their-key' }], ...more })
const make = async (at, more) => {
  const made = await boss.as('POST', at, { body: form(more) })
  assert.equal(made.status, 201, made.text)
  return made.json
}
const wait = async (how, tries = 60) => {
  for (let i = 0; i < tries; i++) {
    if (await how()) return
    await new Promise((done) => setTimeout(done, 100))
  }
  assert.fail(`did not come: ${how}`)
}
const query = (text) => boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: text } })
const cron = () => socket.send('GET', `/cron/${socket.config().cron_token}`)

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  there = createServer(async (request, reply) => {
    let body = ''
    for await (const part of request) body += part
    got.push({ path: request.url, headers: request.headers, body })
    reply.writeHead(answer, { location: '/elsewhere' }).end(`answer ${answer}`)
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  base = `http://localhost:${there.address().port}`
})
after(() => {
  there.close()
  socket.stop()
})

test('an endpoint is checked, and its secret is shown once', async () => {
  const kinds = (await boss.as('GET', all)).json
  assert.deepEqual(kinds.endpoints, [])
  assert.ok(kinds.eventTypes.includes('project.created') && !(await boss.as('GET', ofFirst)).json.eventTypes.includes('project.created'))
  for (const more of [{ url: 'ftp://x' }, { url: 'https://a:b@example.com' }, { url: 'http://192.168.7.7/x' }, { eventTypes: [] }, { eventTypes: ['nothing'] }, { customHeaders: [{ key: 'Host', value: 'x' }] }, { customHeaders: [{ key: 'webhook-id', value: 'x' }] }, { customHeaders: [{ key: 'a', value: 'x\r\ny: z' }] }, { customHeaders: [{ key: 'a', value: 'x' }, { key: 'A', value: 'y' }] }, { name: 'x'.repeat(65) }])
    assert.equal((await boss.as('POST', all, { body: form(more) })).status, 400, JSON.stringify(more))
  const { endpoint, signingSecret } = await make(all)
  assert.match(signingSecret, /^whsec_[A-Za-z0-9+/]{32}$/)
  const [shown] = (await boss.as('GET', all)).json.endpoints
  assert.deepEqual([shown.url, shown.customHeaders[0].value, shown.eventTypes], [`${base}/in`, 'their-key', ['*']])
  assert.doesNotMatch(JSON.stringify(shown), /whsec_/)
  assert.deepEqual((await boss.as('GET', ofFirst)).json.endpoints, [], 'it is not the project’s')
  assert.equal((await boss.as('DELETE', `${ofFirst}/${endpoint.id}`)).status, 404)
  const kept = JSON.stringify((await query('select * from socket.webhook_endpoints')).json)
  assert.doesNotMatch(kept, /their-key|whsec_|localhost/)
  assert.equal((await boss.as('DELETE', `${all}/${endpoint.id}`)).status, 200)
})
test('a message is signed and has the headers', async () => {
  const { endpoint, signingSecret } = await make(all)
  got = []
  assert.equal((await boss.as('POST', `${all}/${endpoint.id}/test`)).status, 202)
  await wait(() => got.length === 1)
  const [{ headers, body }] = got
  const signed = createHmac('sha256', Buffer.from(signingSecret.slice(6), 'base64')).update(`${headers['webhook-id']}.${headers['webhook-timestamp']}.${body}`).digest('base64')
  assert.equal(headers['webhook-signature'], `v1,${signed}`)
  assert.deepEqual([headers['x-key'], headers['content-type'], JSON.parse(body).type], ['their-key', 'application/json', 'webhook.test'])
  const list = async () => (await boss.as('GET', `${all}/${endpoint.id}/deliveries`)).json.deliveries
  await wait(async () => (await list())[0].status === 'success')
  const [sent] = await list()
  assert.deepEqual([sent.responseCode, sent.responseBody, sent.attempts, sent.payload], [200, 'answer 200', 1, body])
  // A new secret signs from now on
  const { signingSecret: next } = (await boss.as('POST', `${all}/${endpoint.id}/secret`)).json
  assert.notEqual(next, signingSecret)
  await boss.as('DELETE', `${all}/${endpoint.id}`)
})
test('everybody hears what they asked for, once', async () => {
  const everything = (await make(all)).endpoint
  const names = (await make(ofFirst, { url: `${base}/project`, eventTypes: ['project.updated'] })).endpoint
  const off = (await make(all, { url: `${base}/off`, enabled: false })).endpoint
  got = []
  await boss.as('PATCH', '/api/platform/projects/default', { body: { name: 'New name' } })
  await wait(() => got.length === 2)
  assert.deepEqual(got.map(({ path }) => path).sort(), ['/in', '/project'])
  assert.deepEqual(JSON.parse(got[0].body).data, { project: { ref: 'default', internal_ref: 'default', name: 'New name', organization_id: 1, status: 'ACTIVE_HEALTHY' } })
  assert.equal(got[0].headers['webhook-id'], got[1].headers['webhook-id'])
  await boss.as('PATCH', org, { body: { name: 'We' } })
  await boss.as('POST', `${org}/members/invitations`, { body: { email: 'new@example.com', role_id: 3 } })
  await wait(() => got.length === 4)
  assert.deepEqual(got.slice(2).map(({ body }) => JSON.parse(body).type).sort(), ['organization.member_invited', 'organization.updated'])
  assert.doesNotMatch(got.map(({ body }) => body).join(), /token|key/)
  assert.deepEqual(got.map(({ body }) => JSON.parse(body)).find(({ type }) => type === 'organization.member_invited').data, { organization_id: 1, email: 'new@example.com', role_id: 3 })
  got = []
  const branch = await boss.as('POST', '/api/v1/projects/default/branches', { body: { branch_name: 'try' } })
  if (branch.status < 300) {
    await wait(() => got.length === 1)
    assert.deepEqual([JSON.parse(got[0].body).type, JSON.parse(got[0].body).data.branch.name], ['project.branch_created', 'try'])
  }
  for (const [at, one] of [[all, everything], [ofFirst, names], [all, off]]) assert.equal((await boss.as('DELETE', `${at}/${one.id}`)).status, 200)
})
test('what fails is sent again later, and one that is gone is left alone', async () => {
  const { endpoint } = await make(all)
  const list = async () => (await boss.as('GET', `${all}/${endpoint.id}/deliveries`)).json.deliveries
  got = []
  answer = 500
  await boss.as('POST', `${all}/${endpoint.id}/test`)
  await wait(async () => (await list())[0].attempts === 1)
  let [one] = await list()
  assert.deepEqual([one.status, one.responseCode], ['pending', 500])
  assert.ok(new Date(one.nextAttemptAt) - Date.now() > 30_000)
  await cron()
  assert.equal(got.length, 1, 'not before its time')
  await query("update socket.webhook_deliveries set next_attempt_at = now() - interval '1 minute'")
  answer = 307
  await cron()
  assert.deepEqual([got.length, (await list())[0].responseCode], [2, 307], 'it follows no redirect')
  answer = 410
  assert.equal((await boss.as('POST', `${all}/${endpoint.id}/deliveries/${one.id}/retry`)).status, 202)
  await wait(async () => (await list())[0].status === 'failure')
  const [now] = (await boss.as('GET', all)).json.endpoints
  assert.equal(now.enabled, false)
  assert.match(now.disabledReason, /410/)
  assert.equal((await boss.as('POST', `${all}/${endpoint.id}/deliveries/${one.id}/retry`)).status, 409)
  answer = 200
  assert.equal((await boss.as('PUT', `${all}/${endpoint.id}`, { body: form() })).json.disabledReason, null)
  await boss.as('POST', `${all}/${endpoint.id}/deliveries/${one.id}/retry`)
  await wait(async () => (await list())[0].status === 'success')
})
test('only administrators and owners', async () => {
  const { json } = await boss.as('POST', `${org}/members/invitations`, { body: { email: 'd@example.com', role_id: 3 } })
  await socket.send('POST', `${org}/members/invitations/${json.token}`, { body: { username: 'dev', password: 'a-long-password' } })
  const dev = await socket.signIn('dev', 'a-long-password')
  for (const at of [all, ofFirst]) assert.equal((await dev.as('GET', at)).status, 403)
})
