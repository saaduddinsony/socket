// Clearing a Cloudflare cache, against a stand-in for Cloudflare
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

const zone = '0123456789abcdef0123456789abcdef'
const token = 'cf-token-that-works'
const at = '/api/platform/projects/default/integrations/cloudflare'
const asked = []
let socket, boss, there

before(async () => {
  there = createServer(async (request, reply) => {
    let text = ''
    for await (const part of request) text += part
    asked.push([request.method, request.url, text])
    const said = request.headers.authorization !== `Bearer ${token}` ? [403, { success: false }] : request.url.includes(zone) ? [200, { success: true }] : [404, { success: false, errors: [{ message: 'Invalid zone identifier' }] }]
    reply.writeHead(said[0], { 'content-type': 'application/json' }).end(JSON.stringify(said[1]))
  })
  await new Promise((done) => there.listen(0, '127.0.0.1', done))
  process.env.SOCKET_CLOUDFLARE_URL = `http://localhost:${there.address().port}/client/v4`
  socket = await start()
  boss = await socket.signIn()
})
after(() => {
  there.close()
  socket.stop()
})

test('nothing is connected at first, and what cannot work is refused', async () => {
  assert.deepEqual((await boss.as('GET', at)).json, { configured: false, zone: null, savedAt: null, purgedAt: null })
  for (const [body, why] of [[{ action: 'purge' }, /Connect Cloudflare/], [{ zone: '../../user', token }, /32-character/], [{ zone: `${zone}\n`.repeat(2), token }, /32-character/], [{ zone, token: 'a b c d e f' }, /API token/], [{ zone, token: `${token}\r\nx: y` }, /API token/]]) {
    const refused = await boss.as('POST', at, { body })
    assert.equal(refused.status, 400, refused.text)
    assert.match(refused.json.message, why)
  }
  assert.equal(asked.length, 0)
  assert.match((await boss.as('POST', at, { body: { zone, token: 'wrong-token' } })).json.message, /Cache Purge/)
  assert.match((await boss.as('POST', at, { body: { zone: 'f'.repeat(32), token } })).json.message, /Invalid zone identifier/)
  assert.equal((await boss.as('GET', at)).json.configured, false)
})
test('connected, one press clears the cache, and the token stays on the server', async () => {
  const made = await boss.as('POST', at, { body: { action: 'connect', zone: zone.toUpperCase(), token } })
  assert.equal(made.status, 200, made.text)
  assert.equal(made.json.zone, zone)
  const cleared = await boss.as('POST', at, { body: { action: 'purge' } })
  assert.equal(cleared.status, 200, cleared.text)
  assert.ok(Date.parse(cleared.json.purgedAt) > Date.now() - 60_000)
  assert.deepEqual(asked.at(-1), ['POST', `/client/v4/zones/${zone}/purge_cache`, '{"purge_everything":true}'])
  assert.doesNotMatch(made.text + cleared.text + (await boss.as('GET', at)).text, new RegExp(token))
  assert.doesNotMatch(readFileSync(join(socket.data, 'projects/default/settings.php'), 'utf8'), new RegExp(token))
})
test('only administrators reach it, and disconnecting forgets the token', async () => {
  const { json } = await boss.as('POST', '/api/platform/organizations/default/members/invitations', { body: { email: 'dev@example.com', role_id: 3 } })
  await socket.send('POST', `/api/platform/organizations/default/members/invitations/${json.token}`, { body: { username: 'dev', password: 'a-long-password' } })
  const dev = await socket.signIn('dev', 'a-long-password')
  for (const answer of [await dev.as('GET', at), await dev.as('POST', at, { body: { action: 'purge' } }), await dev.as('DELETE', at)]) assert.equal(answer.status, 403, answer.text)
  assert.equal((await boss.as('DELETE', at)).json.configured, false)
  assert.doesNotMatch(readFileSync(join(socket.data, 'projects/default/settings.php'), 'utf8'), /cloudflare/)
  const day = `iso_timestamp_start=${new Date(Date.now() - 86_400_000).toISOString()}&iso_timestamp_end=${new Date(Date.now() + 60_000).toISOString()}`
  const log = (await boss.as('GET', `/api/platform/organizations/default/audit?${day}`)).text
  assert.match(log, /Cleared the Cloudflare cache/)
  assert.doesNotMatch(log, new RegExp(token))
})
