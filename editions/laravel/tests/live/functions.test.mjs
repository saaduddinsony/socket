// A function in PHP may do all that the hosting account may, in every project. So only an owner lets one run.
import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import { start } from './harness.mjs'

let socket, boss, developer
const items = '/api/platform/functions/default/items'
const code = (word) => ({ 'index.php': `<?php return fn ($socket) => ['said' => '${word}', 'by' => $socket->json('by')];` })
const call = (slug) => socket.send('POST', `/functions/v1/${slug}`, { headers: socket.anon, body: { by: 'app' } })
const service = (method, path, body) => socket.send(method, `/socket/v1/admin/functions${path}`, { headers: socket.service, body })
const sql = (text) => socket.send('POST', '/socket/v1/admin/schema/apply', { headers: socket.service, body: { sql: text } })

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  const { json } = await boss.as('POST', '/api/platform/organizations/default/members/invitations', { body: { email: 'dev@example.com', role_id: 3 } })
  await socket.send('POST', `/api/platform/organizations/default/members/invitations/${json.token}`, { body: { username: 'developer', password: 'a-long-password' } })
  developer = await socket.signIn('developer', 'a-long-password')
})
after(() => socket.stop())

test('they are off until an owner switches them on', async () => {
  assert.equal((await boss.as('POST', items, { body: { slug: 'mine', entrypoint: 'index.php', files: code('one') } })).status, 201)
  assert.equal((await call('mine')).json.code, 'PHP_FUNCTIONS_OFF')
  assert.equal((await developer.as('PATCH', '/api/platform/functions/default/runtime', { body: { php: true } })).status, 403)
  assert.equal((await boss.as('PATCH', '/api/platform/functions/default/runtime', { body: { php: true } })).status, 200)
  const { status, json } = await call('mine')
  assert.deepEqual([status, json], [200, { said: 'one', by: 'app' }])
})

test('what a developer or the service key saves waits for an owner', async () => {
  const waits = async (slug, how) => assert.equal((await call(slug)).json.code, 'PHP_FUNCTION_NOT_ALLOWED', how)
  await developer.as('POST', items, { body: { slug: 'theirs', entrypoint: 'index.php', files: code('two') } })
  await waits('theirs', 'a new one')
  await developer.as('PATCH', `${items}/mine`, { body: { files: code('changed') } })
  await waits('mine', 'a change')
  await service('PUT', '/by-key', { entrypoint: 'index.php', files: code('three') })
  await waits('by-key', 'the service key')
  // In TypeScript first, then its start file is another one
  await developer.as('POST', items, { body: { slug: 'turned', files: { 'index.ts': 'Deno.serve(() => new Response())', ...code('four') } } })
  await developer.as('PATCH', `${items}/turned`, { body: { entrypoint: 'index.php' } })
  await waits('turned', 'another start file')
  for (const slug of ['theirs', 'mine']) assert.equal((await boss.as('PATCH', `${items}/${slug}`, { body: {} })).status, 200)
  assert.equal((await call('theirs')).json.said, 'two')
  assert.equal((await call('mine')).json.said, 'changed')
  await service('PUT', '/mine', { entrypoint: 'index.php', files: code('again') })
  await waits('mine', 'the service key changes one that ran')
})

test('SQL does not get past it, nor out of the folder', async () => {
  await boss.as('PATCH', `${items}/theirs`, { body: { files: code('fine') } })
  await call('theirs')
  for (const files of [code('sneaked'), { 'index.php': code('x')['index.php'], '../../../public_html/way-out.php': '<?php echo 1;' }]) {
    const { status } = await sql(`update socket.functions set files = '${JSON.stringify(files).replaceAll("'", "''")}', version = version + 1 where slug = 'theirs'`)
    const { json } = await call('theirs')
    if (status < 400) assert.notEqual(json.said, 'sneaked')
    assert.ok(json.said === 'fine' || json.code, JSON.stringify(json))
  }
  await sql(`update socket.functions set entrypoint = '../../../../../../../etc/passwd', files = '{"index.ts":""}' where slug = 'turned'`)
  const { status, text } = await call('turned')
  assert.ok(status >= 400 && !text.includes('root:'), text)
})
