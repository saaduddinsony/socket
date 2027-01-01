// Uploaded files in a bucket outside the host: there, back, and nothing lost on the way
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { mysql, start } from './harness.mjs'
import { client, storage } from './s3.mjs'

let socket, boss, away
const place = '/api/platform/projects/default/config/storage-location'
const act = (body) => boss.as('POST', place, { body })
const details = (change = {}) => ({ action: 'check', endpoint: away.url, region: away.region, bucket: away.bucket, pathStyle: true, takeOver: false, accessKey: away.id, secretKey: away.secret, ...change })
const state = async () => (await boss.as('GET', place)).json
const wait = async (good, what) => {
  for (const until = Date.now() + 40_000; Date.now() < until; await new Promise((r) => setTimeout(r, 150))) {
    const found = await good()
    if (found) return found
  }
  assert.fail(what)
}
const settled = () => wait(async () => { const now = await state(); return now.job.state === 'running' ? null : now }, 'it never ended')
const store = (method, path, options = {}) => socket.send(method, `/storage/v1/${path}`, { raw: typeof options.body === 'string', ...options, headers: { ...socket.service, ...options.headers } })
const put = async (name, body, type = 'text/plain') => assert.equal((await store('POST', `object/files/${name}`, { body, headers: { 'content-type': type, 'x-upsert': 'true' } })).status, 200)
const read = async (name) => (await store('GET', `object/files/${name}`)).text
const folder = () => join(socket.data, 'projects', 'default', 'files')
const here = () => (existsSync(folder()) ? readdirSync(folder(), { recursive: true }).filter((one) => /[0-9a-f-]{36}$/.test(one)).map((one) => one.split('/').at(-1)) : [])
const there = () => [...away.files.keys()].filter((one) => one.startsWith('default/files/')).map((one) => one.split('/').at(-1))
const placeOf = async (name) => (await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: `select place from storage.objects where name = '${name}'` } })).json[0]?.place
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAIAAAACUFjqAAAAEklEQVR4nGP4z8CAB+GTG8HSALfKY52fTcuYAAAAAElFTkSuQmCC', 'base64')

before(async () => {
  ;[socket, away] = [await start(), await storage()]
  boss = await socket.signIn()
  assert.equal((await store('POST', 'bucket', { body: { id: 'files', name: 'files', versioning_status: 'ENABLED' } })).status, 200)
  for (let n = 1; n <= 8; n++) await put(`${n}.txt`, `file ${n}`)
  await put('1.txt', 'file 1, again')
})
after(() => (socket.stop(), away.close()))

describe('moving the files', () => {
  test('begins with a look at the bucket', async () => {
    assert.deepEqual([(await state()).available, (await state()).s3, (await state()).job.state], [true, null, 'idle'])
    for (const [change, why] of [[{ secretKey: 'x' }, /secret key does not fit/], [{ bucket: 'none' }, /no bucket/], [{ endpoint: 'http://192.168.1.1' }, /not on the internet/], [{ secretKey: '' }, /missing/]]) {
      const { status, text } = await act(details(change))
      assert.ok(status >= 400, text)
      assert.match(text, why)
    }
    assert.ok((await act({ action: 'move-to-s3' })).status >= 400)
    const { json } = await act(details())
    assert.deepEqual([json.job.kind, json.job.state, json.job.result.files, json.next.bucket, json.s3], ['check', 'done', 9, 'away', null])
    assert.ok(!JSON.stringify(json).includes(away.secret))
  })

  test('can break off, and then nothing has changed', async () => {
    let sent = 0
    away.fail((method, name) => method === 'PUT' && name.includes('/files/') && ++sent > 3)
    await act({ action: 'move-to-s3' })
    const now = await settled()
    assert.deepEqual([now.job.state, now.s3, there().length], ['failed', null, 3])
    assert.match(now.job.error, /may not do this/)
    assert.equal(await read('8.txt'), 'file 8')
    away.fail(null)
  })

  test('goes on where it stopped, with every version, while the app reads and writes', async () => {
    away.seen.length = 0
    await act({ action: 'move-to-s3' })
    await put('during.txt', 'came in between')
    assert.equal(await read('2.txt'), 'file 2')
    const now = await settled()
    assert.deepEqual([now.job.state, now.job.error, now.s3?.bucket, now.next], ['done', undefined, 'away', null])
    await wait(async () => (await placeOf('during.txt')) === 's3', 'the one in between stayed')
    assert.equal(there().length, 10)
    assert.ok(away.seen.filter((line) => /^PUT default\/files/.test(line)).length <= 7, 'what was there did not go again')
    assert.equal(await placeOf('2.txt'), 's3')
  })

  test('leaves a copy here until somebody removes it', async () => {
    assert.ok(here().length >= 9)
    await act({ action: 'remove-local-copy' })
    const now = await settled()
    assert.deepEqual([now.job.kind, now.job.state, here()], ['clear', 'done', []], now.job.error)
    for (let n = 2; n <= 8; n++) assert.equal(await read(`${n}.txt`), `file ${n}`)
    assert.equal(await read('1.txt'), 'file 1, again')
  })
})

describe('with the files in the bucket', () => {
  test('everything works as before', async () => {
    const part = await store('GET', 'object/files/2.txt', { headers: { range: 'bytes=5-5' } })
    assert.deepEqual([part.status, part.text, part.headers.get('content-range')], [206, '2', 'bytes 5-5/6'])
    // An upload is there at once, and in the bucket a moment later
    await put('new.txt', 'a new one')
    assert.equal(await read('new.txt'), 'a new one')
    await wait(async () => (await placeOf('new.txt')) === 's3' && here().length === 0, 'it did not go to the bucket')
    assert.equal(await read('new.txt'), 'a new one')
    assert.equal((await store('POST', 'object/copy', { body: { bucketId: 'files', sourceKey: 'new.txt', destinationKey: 'copy.txt' } })).status, 200)
    assert.equal((await store('POST', 'object/move', { body: { bucketId: 'files', sourceKey: 'copy.txt', destinationKey: 'moved.txt' } })).status, 200)
    assert.equal(await read('moved.txt'), 'a new one')
    const { json } = await store('POST', 'object/sign/files/moved.txt', { body: { expiresIn: 60 } })
    assert.equal((await socket.send('GET', `/storage/v1${json.signedURL}`)).text, 'a new one')
    const { json: list } = await store('POST', 'object/list-v2/files', { body: { prefix: '1.txt', noncurrentVersions: 'include' } })
    const old = list.objects.find((one) => one.archived_at)
    const reply = await boss.as('GET', `/api/platform/storage/default/buckets/files/versions?path=1.txt&versionId=${old.version}&download=1`)
    assert.ok(reply.status < 500, reply.text)
  })

  test('pictures are made smaller, and S3 programs read them', async () => {
    const sent = await fetch(`${socket.url}/storage/v1/object/files/p.png`, { method: 'POST', headers: { ...socket.service, 'content-type': 'image/png' }, body: png })
    assert.equal(sent.status, 200)
    await wait(async () => (await placeOf('p.png')) === 's3' && here().length === 0, 'it did not go to the bucket')
    const small = await fetch(`${socket.url}/storage/v1/render/image/authenticated/files/p.png?width=5`, { headers: socket.service })
    const said = await small.text()
    // PHP has the image library on nearly every host, and it says so where it has not
    if (!said.includes('no image library')) assert.deepEqual([small.status, small.headers.get('content-type')], [200, 'image/png'], said)
    const { json } = await boss.as('POST', '/api/platform/storage/default/credentials', { body: { description: 'a program' } })
    const s3 = client(`${socket.url}/storage/v1/s3`, { id: json.access_key, secret: json.secret_key })
    assert.equal((await s3.ask('GET', '/files/2.txt')).text, 'file 2')
  })

  test('what is deleted goes there too, and what is missing there is not found', async () => {
    const count = there().length
    assert.equal((await store('PUT', 'bucket/files', { body: { versioning_status: 'SUSPENDED' } })).status, 200)
    assert.equal((await store('DELETE', 'object/files/moved.txt')).status, 200)
    await wait(async () => there().length === count - 1, 'it stayed in the bucket')
    const [key] = [...away.files].find(([, one]) => one.body.toString() === 'file 3')
    const kept = away.files.get(key)
    away.files.delete(key)
    assert.ok((await store('GET', 'object/files/3.txt')).status >= 400)
    away.files.set(key, kept)
    away.fail(() => true)
    assert.ok((await store('GET', 'object/files/3.txt')).status >= 500)
    await put('no-bucket.txt', 'an upload does not need it')
    assert.equal(await read('no-bucket.txt'), 'an upload does not need it')
    away.fail(null)
    assert.equal(await read('3.txt'), 'file 3')
  })

  test('a backup says that they are not in it, and a restore finds them where they are', async () => {
    const at = '/api/platform/database/default/backups'
    const done = () => wait(async () => { const { socket: now } = (await boss.as('GET', at)).json; return now.running ? null : now }, 'it never ended')
    assert.equal((await boss.as('POST', at)).status, 202)
    const { backups } = await done()
    assert.equal(backups[0].filesOutside, true)
    await store('DELETE', 'object/files/no-bucket.txt')
    assert.equal((await boss.as('POST', `${at}/restore`, { body: { name: backups[0].name, target: 'in-place', confirm: 'default' } })).status, 202)
    const now = await done()
    assert.equal(now.job.state, 'done', now.job.error)
    assert.equal(await read('4.txt'), 'file 4')
    if (mysql) {
      assert.equal((await boss.as('POST', `${at}/restore`, { body: { name: backups[0].name, target: 'new-project', projectName: 'The copy' } })).status, 202)
      const { newProject, job } = await done()
      assert.equal(newProject.state, 'done', job.error)
      const { service_key } = socket.config().projects[newProject.ref]
      const file = await socket.send('GET', `/projects/${newProject.ref}/storage/v1/object/files/4.txt`, { headers: { apikey: service_key, authorization: `Bearer ${service_key}` } })
      assert.equal(file.text, 'file 4', 'the new project has its own copies')
      assert.equal((await boss.as('DELETE', `/api/platform/projects/${newProject.ref}`)).status, 200)
      assert.equal(await read('4.txt'), 'file 4')
    }
  })

  test('another access key is tried first', async () => {
    assert.ok((await act({ action: 'change-key', accessKey: away.id, secretKey: 'wrong' })).status >= 400)
    assert.equal((await act({ action: 'change-key', accessKey: away.id, secretKey: away.secret })).status, 200)
    assert.equal(await read('5.txt'), 'file 5')
  })
})

describe('moving back', () => {
  test('brings every file to this host, and then the bucket is not needed', async () => {
    await act({ action: 'move-here' })
    const now = await settled()
    assert.deepEqual([now.job.state, now.s3, now.next], ['done', null, null], now.job.error)
    away.fail(() => true)
    for (let n = 2; n <= 8; n++) assert.equal(await read(`${n}.txt`), `file ${n}`)
    assert.equal(await read('new.txt'), 'a new one')
    assert.equal(await placeOf('new.txt'), 'disk')
    away.fail(null)
  })

  test("another server's bucket is taken over only when somebody says so", async () => {
    away.files.set('default/socket-owner', { body: Buffer.from('somebody else'), at: new Date() })
    const { status, text } = await act(details())
    assert.equal(status, 409, text)
    assert.equal((await act(details({ takeOver: true }))).status, 200)
    assert.equal((await act({ action: 'forget' })).json.next, null)
  })
})
