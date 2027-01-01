// Copies of the backups outside the host: sealed, complete, tried again, and enough for a new server
import assert from 'node:assert/strict'
import { readdirSync, rmSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'
import { storage } from './s3.mjs'

let socket, boss, away, key
const at = '/api/platform/database/default/backups'
const state = async () => (await boss.as('GET', at)).json.socket
const done = async () => {
  for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
    const now = await state()
    if (!now.running) {
      assert.equal(now.job.state, 'done', now.job.error)
      return now
    }
  }
  throw new Error('it never ended')
}
const backup = async () => {
  // Names have seconds in them
  await new Promise((r) => setTimeout(r, 1100))
  assert.equal((await boss.as('POST', at)).status, 202)
  return done()
}
const details = (change = {}) => ({ endpoint: away.url, region: away.region, bucket: away.bucket, prefix: 'my/socket', accessKeyId: away.id, secretAccessKey: away.secret, ...change })
const save = (change) => boss.as('PUT', `${at}/offsite`, { body: details(change) })
const file = (name) => socket.send('GET', `/storage/v1/object/pictures/${name}`, { headers: socket.service })
const put = async (name, body) => assert.equal((await socket.send('POST', `/storage/v1/object/pictures/${name}`, { headers: { ...socket.service, 'content-type': 'text/plain' }, body, raw: true })).status, 200)
const large = 'the large one, '.repeat(1_300_000)

before(async () => {
  ;[socket, away] = [await start(), await storage()]
  boss = await socket.signIn()
  assert.equal((await socket.sql("create table public.notes (id int primary key, body text); insert into public.notes values (1, 'SECRET-NOTE');")).status, 200)
  await socket.send('POST', '/storage/v1/bucket', { headers: socket.service, body: { id: 'pictures', name: 'pictures' } })
  await put('a.txt', 'SECRET-FILE')
  await put('large.txt', large)
})
after(() => (socket.stop(), away.close()))

describe('the storage', () => {
  test('is tried before it is kept, and says what is wrong', async () => {
    for (const [change, why] of [
      [{ accessKeyId: 'other' }, /does not know the access key/], [{ secretAccessKey: 'other' }, /secret key does not fit/], [{ bucket: 'none' }, /no bucket called .*none/], [{ region: 'us-east-1' }, /region or the address/],
      [{ endpoint: 'http://10.0.0.1' }, /not on the internet/], [{ endpoint: 'http://example.com' }, /https/], [{ endpoint: 'file:///etc' }, /not valid/], [{ prefix: '../x' }, /folder may have/], [{ secretAccessKey: '' }, /missing/], [{ backupKey: 'sbk1_short' }, /not a backup key/],
    ]) {
      const { status, json, text } = await save(change)
      assert.ok(status >= 400, text)
      assert.match(json.message, why)
    }
    assert.equal((await state()).offsite.configured, false)
    const { json, text } = await save()
    assert.match(json.newKey ?? text, /^sbk1_[\w-]{43}$/)
    key = json.newKey
    const { offsite } = await state()
    assert.deepEqual([offsite.enabled, offsite.bucket, offsite.prefix, offsite.accessKeyId], [true, 'away', 'my/socket', away.id])
    assert.ok(!JSON.stringify(offsite).includes(away.secret))
    assert.equal((await boss.as('GET', `${at}/offsite?reveal=key`)).json.backupKey, key)
    assert.equal(away.files.size, 0, 'the test file is gone')
  })

  test('is for administrators', async () => {
    const org = '/api/platform/organizations/default/members'
    const { json } = await boss.as('POST', `${org}/invitations`, { body: { email: 'dev@example.com', role_id: 3 } })
    await socket.send('POST', `${org}/invitations/${json.token}`, { body: { username: 'dev', password: 'a-long-password' } })
    const dev = await socket.signIn('dev', 'a-long-password')
    for (const [method, path] of [['GET', '/offsite?reveal=key'], ['PUT', '/offsite'], ['DELETE', '/offsite'], ['POST', '/offsite']]) assert.equal((await dev.as(method, `${at}${path}`)).status, 403)
  })
})

describe('a backup', () => {
  test('goes there sealed, and a file that is there already does not go again', async () => {
    const now = await backup()
    assert.deepEqual(now.backups.map((one) => [one.local, one.offsite, one.offsiteError]), [[true, true, null]])
    const names = [...away.files.keys()]
    assert.equal(names.filter((one) => one.includes('/files/')).length, 2)
    assert.ok(names.every((one) => one.startsWith(`my/socket/${now.offsite.keyId}/`)), names.join())
    for (const { body } of away.files.values()) for (const word of ['SECRET', 'the large one', 'notes', 'pictures', away.secret]) assert.ok(!body.includes(word), word)
    await put('b.txt', 'one more')
    away.seen.length = 0
    await backup()
    assert.equal(away.seen.filter((line) => /^PUT .*\/files\//.test(line)).length, 1, away.seen.join('\n'))
  })

  test('that could not go there says so, and goes later', async () => {
    away.fail((method, name) => method === 'PUT' && name.includes('/data/'))
    let now = await backup()
    assert.match(now.backups[0].offsiteError, /may not do this/)
    assert.deepEqual([now.backups[0].local, now.backups[0].offsite, now.lastError], [true, false, null])
    away.fail(null)
    // An hour or so later, which the cron finds
    const path = join(socket.data, 'projects', 'default', 'backups', now.backups[0].name.replace('.zip', '.offsite.json'))
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path)), at: 1 }))
    for (const until = Date.now() + 30_000; Date.now() < until && !now.backups[0].offsite; await new Promise((r) => setTimeout(r, 500))) {
      await socket.send('GET', `/cron/${socket.config().cron_token}`)
      now = await state()
    }
    assert.deepEqual([now.backups[0].offsite, now.backups[0].offsiteError], [true, null])
  })

  test('that this host has lost comes back from there and is restored', async () => {
    const [{ name }] = (await state()).backups
    await socket.sql('delete from public.notes; insert into public.notes values (2, null)')
    await socket.send('POST', '/storage/v1/bucket/pictures/empty', { headers: socket.service })
    const folder = join(socket.data, 'projects', 'default', 'backups')
    for (const one of readdirSync(folder)) if (/^socket-/.test(one)) rmSync(join(folder, one), { recursive: true })
    const lost = (await state()).backups
    // The cron has made one, too
    assert.ok(lost.length >= 3 && lost.every((one) => !one.local && one.offsite))
    assert.ok((await file('a.txt')).status >= 400)
    assert.equal((await boss.as('POST', `${at}/restore`, { body: { name, target: 'in-place', confirm: 'default' } })).status, 202)
    const now = await done()
    assert.equal(now.backups.find((one) => one.name === name).local, true)
    assert.equal((await file('a.txt')).text, 'SECRET-FILE')
    assert.equal((await file('large.txt')).text, large)
    assert.deepEqual((await socket.send('GET', '/rest/v1/notes', { headers: socket.service })).json, [{ id: 1, body: 'SECRET-NOTE' }])
  })

  test('that somebody changed there is refused', async () => {
    const [{ name }] = (await state()).backups
    const folder = join(socket.data, 'projects', 'default', 'backups')
    for (const one of readdirSync(folder)) if (/^socket-/.test(one)) rmSync(join(folder, one), { recursive: true })
    const data = [...away.files.keys()].filter((one) => one.includes('/data/')).sort()
    const right = away.files.get(data.at(-1))
    for (const body of [Buffer.concat([right.body.subarray(0, 500), Buffer.from([right.body[500] ^ 1]), right.body.subarray(501)]), right.body.subarray(0, -30), away.files.get(data[0]).body]) {
      away.files.set(data.at(-1), { ...right, body })
      await boss.as('POST', `${at}/restore`, { body: { name, target: 'in-place', confirm: 'default' } })
      let now
      do now = await state()
      while (now.running)
      assert.equal(now.job.state, 'failed')
      assert.match(now.job.error, /damaged/)
      assert.equal(now.backups[0].local, false)
    }
    away.files.set(data.at(-1), right)
    assert.equal((await socket.send('GET', '/rest/v1/notes', { headers: socket.service })).json.length, 1, 'nothing was touched')
  })

  test('that is deleted is deleted there, and its files when nothing needs them', async () => {
    const [{ name }] = (await state()).backups
    assert.equal((await boss.as('DELETE', `${at}/${name}`)).status, 200)
    assert.ok(![...away.files.keys()].some((one) => one.endsWith(name.replace('.zip', ''))))
    // Only the first backup is left. "b.txt" came after it.
    for (const one of (await state()).backups.slice(0, -1)) assert.equal((await boss.as('DELETE', `${at}/${one.name}`)).status, 200)
    await socket.send('DELETE', '/storage/v1/object/pictures/b.txt', { headers: socket.service })
    const files = () => [...away.files].filter(([one]) => one.includes('/files/'))
    assert.equal(files().length, 3)
    for (const [, one] of files()) one.at = new Date(Date.now() - 3 * 86_400_000)
    await backup()
    assert.equal(files().length, 2)
  })
})

test('another server with the backup key finds the backups, and without it nothing', async () => {
  const { offsite } = await state()
  assert.equal((await boss.as('DELETE', `${at}/offsite`)).json.enabled, false)
  assert.equal((await state()).backups.some((one) => one.offsite), false)
  // As a new installation would: the details are entered, with the old key
  const folder = join(socket.data, 'projects', 'default', 'backups')
  rmSync(folder, { recursive: true })
  assert.equal((await save({ backupKey: `sbk1_${'A'.repeat(43)}` })).status, 200)
  assert.deepEqual((await state()).backups, [])
  const { json } = await save({ backupKey: key })
  assert.deepEqual([json.newKey, json.keyId], [null, offsite.keyId])
  assert.equal((await state()).backups.length, 2)
})
