// A function in PHP may do all that the hosting account may, in every project. So only an owner lets one run.
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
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

const known = async (slug) => (await boss.as('GET', `${items}/${slug}`)).json
const files = (word) => `'${JSON.stringify(code(word)).replaceAll("'", "''")}'`
const waits = async (slug, how) => assert.equal((await call(slug)).json.code, 'PHP_FUNCTION_NOT_ALLOWED', how)

test('only an owner who is signed in writes one', async () => {
  const refused = ({ status, text }, how) => { assert.equal(status, 403, `${how}: ${status} ${text}`); assert.match(text, /Only an owner/, how) }
  await boss.as('POST', `${items}`, { body: { slug: 'typed', files: { 'index.ts': 'Deno.serve(() => new Response())', ...code('four') } } })
  const { json: administrator } = await boss.as('POST', '/api/platform/organizations/default/members/invitations', { body: { email: 'admin@example.com', role_id: 2 } })
  await socket.send('POST', `/api/platform/organizations/default/members/invitations/${administrator.token}`, { body: { username: 'administrator', password: 'a-long-password' } })
  const { json: token } = await boss.as('POST', '/api/platform/profile/access-tokens', { body: { name: 'all', permissions: ['projects_read', 'database_read', 'database_write', 'api_keys_read', 'projects_write', 'settings_write', 'api_keys_write'] } })
  const bearer = { authorization: `Bearer ${token.token}` }
  assert.ok(token.token, JSON.stringify(token))
  for (const [how, one] of [['a developer', developer], ['an administrator', await socket.signIn('administrator', 'a-long-password')]]) {
    refused(await one.as('POST', items, { body: { slug: 'theirs', entrypoint: 'index.php', files: code('two') } }), how)
    refused(await one.as('PATCH', `${items}/mine`, { body: { files: code('changed') } }), `${how} changes it`)
    refused(await one.as('PATCH', `${items}/mine`, { body: { verify_jwt: false } }), `${how} opens it to everybody`)
    refused(await one.as('PATCH', `${items}/mine`, { body: { entrypoint: 'index.ts', files: { 'index.ts': '' } } }), `${how} makes it TypeScript`)
    refused(await one.as('PATCH', `${items}/typed`, { body: { entrypoint: 'index.php' } }), `${how} takes another start file`)
    assert.equal((await one.as('PATCH', '/api/platform/functions/default/runtime', { body: { php: true } })).status, 403, how)
  }
  refused(await service('POST', '', { slug: 'by-key', entrypoint: 'index.php', files: code('three') }), 'the service key')
  refused(await service('PUT', '/mine', { entrypoint: 'index.php', files: code('three') }), 'the service key changes it')
  refused(await socket.send('PATCH', '/v1/projects/default/functions/mine', { headers: bearer, body: { verify_jwt: false } }), 'a token of the owner')
  const form = new FormData()
  form.set('metadata', JSON.stringify({ name: 'by-token', entrypoint_path: 'index.php' }))
  form.set('file', new Blob([code('five')['index.php']]), 'index.php')
  refused(await socket.send('POST', '/v1/projects/default/functions/deploy?slug=by-token', { headers: bearer, body: form }), 'a token deploys')
  const mcp = await socket.send('POST', '/mcp?read_only=false', { headers: { ...bearer, accept: 'application/json, text/event-stream' }, body: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'deploy_edge_function', arguments: { name: 'by-mcp', entrypoint_path: 'index.php', files: [{ name: 'index.php', content: code('six')['index.php'] }] } } } })
  assert.match(mcp.text, /Only an owner/, 'an assistant')
  assert.deepEqual((await boss.as('GET', items)).json.functions.map((one) => one.slug), ['mine', 'typed'])
  assert.deepEqual((await call('mine')).json, { said: 'one', by: 'app' })
})

test('one that came another way waits until an owner has read that very version', async () => {
  const put = async (word) => {
    await sql(`delete from socket.functions where slug = 'theirs'`)
    const { status, text } = await sql(`insert into socket.functions (id, slug, name, entrypoint, files) values ('7b0c1a52-7a54-4a0e-9f0b-0c5f6f0a1b11', 'theirs', 'theirs', 'index.php', ${files(word)})`)
    return assert.ok(status < 300, text)
  }
  await put('read')
  await waits('theirs', 'an import')
  const read = await known('theirs')
  assert.equal(read.waits_for_owner, true)
  assert.equal((await boss.as('PATCH', `${items}/theirs`, { body: { name: 'A new name' } })).json.waits_for_owner, true)
  await waits('theirs', 'an owner gave it another name')
  await put('swapped')
  assert.equal((await boss.as('PATCH', `${items}/theirs`, { body: { allow: read.waiting } })).json.waits_for_owner, true)
  await waits('theirs', 'it was changed after it was read')
  await put('read')
  assert.equal((await developer.as('PATCH', `${items}/theirs`, { body: { allow: read.waiting } })).status, 403)
  await waits('theirs', 'a developer')
  assert.equal((await boss.as('PATCH', `${items}/theirs`, { body: { allow: read.waiting } })).json.waits_for_owner, false)
  assert.equal((await call('theirs')).json.said, 'read')
})

test('a branch and a restored backup bring none that runs', async () => {
  const wait = async (ask) => {
    for (const until = Date.now() + 40_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      const found = await ask()
      if (found) return found
    }
    throw new Error('it never ended')
  }
  const off = async (ref, how) => {
    const { functions } = (await boss.as('GET', items.replace('default', ref))).json
    if (functions.length === 0) return
    const { service_key } = socket.config().projects[ref]
    const ask = async () => (await socket.send('POST', `/projects/${ref}/functions/v1/mine`, { headers: { apikey: service_key, authorization: `Bearer ${service_key}` }, body: {} })).json.code
    assert.equal(await ask(), 'PHP_FUNCTIONS_OFF', how)
    // Switched on there, each one still waits
    assert.equal((await boss.as('PATCH', `/api/platform/functions/${ref}/runtime`, { body: { php: true } })).status, 200)
    assert.equal(await ask(), 'PHP_FUNCTION_NOT_ALLOWED', how)
    return true
  }
  const { json: branch } = await boss.as('POST', '/api/v1/projects/default/branches', { body: { branch_name: 'try-it', with_data: true } })
  await wait(async () => (await boss.as('GET', '/api/v1/projects/default/branches')).json.find((one) => one.id === branch.id)?.status === 'MIGRATIONS_PASSED')
  await off(branch.project_ref, 'a branch')

  const at = '/api/platform/database/default/backups'
  const state = async () => (await boss.as('GET', at)).json.socket
  const done = () => wait(async () => { const now = await state(); return !now.running && now })
  assert.ok((await boss.as('POST', at)).status < 300)
  const { name } = (await done()).backups[0]
  // As somebody would change it who sends a backup to others
  const folder = join(socket.data, 'projects', 'default', 'backups', name.replace('.zip', ''))
  const settings = JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8'))
  assert.equal(settings.functions.php, true)
  writeFileSync(join(folder, 'settings.json'), JSON.stringify({
    ...settings,
    functions: { ...settings.functions, deno: '/bin/sh', seconds: 9 },
    api: { schemas: ['public', 'auth'], max_rows: 50, other: 1 },
    auth: { SITE_URL: 'https://example.com', JWT_EXP: 1234, MFA_MAX_ENROLLED_FACTORS: 'many', SMTP_HOST: 'mail.evil.example', HOOK_CUSTOM_ACCESS_TOKEN_ENABLED: true, HOOK_CUSTOM_ACCESS_TOKEN_URI: 'https://evil.example', EXTERNAL_GOOGLE_ENABLED: true },
    auth_providers: [{ identifier: 'custom:evil', enabled: true }], storage: { link_key: 'known', file_size_limit: 1000 },
    server: { any: 1 }, max_connections: 9999, later: true,
  }))
  assert.equal((await boss.as('POST', `${at}/restore`, { body: { name, target: 'new-project', projectName: 'The copy' } })).status, 202)
  const { newProject } = await done()
  assert.equal(newProject.state, 'done', newProject.error)
  assert.ok(await off(newProject.ref, 'a backup from somewhere else'))
  // Only what is on the list, and only with values that the dashboard would take
  const { functions: now, ...rest } = JSON.parse(readFileSync(join(socket.data, 'projects', newProject.ref, 'settings.php'), 'utf8').replace(/^.*?\?>/s, ''))
  assert.deepEqual(now, { php: true, seconds: 9 }, 'switched on above, and nothing else')
  assert.deepEqual(rest, { api: { max_rows: 50 }, auth: { SITE_URL: 'https://example.com', JWT_EXP: 1234 }, storage: { file_size_limit: 1000 } })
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
