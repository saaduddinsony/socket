import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'

let socket, ann, ben
const store = (who, method, path, options = {}) => socket.send(method, `/storage/v1/${path}`, { raw: typeof options.body === 'string', ...options, headers: { ...who, ...options.headers } })
const put = (who, path, body, type = 'text/plain') => store(who, 'POST', `object/${path}`, { body, headers: { 'content-type': type } })

before(async () => {
  socket = await start()
  ;[ann, ben] = [await socket.user('ann@example.com'), await socket.user('ben@example.com')]
  for (const [id, open] of [['private', false], ['public', true]]) await store(socket.service, 'POST', 'bucket', { body: { id, name: id, public: open } })
  const made = await socket.sql(`create policy "own folder" on storage.objects for all to authenticated using (bucket_id = 'private' and (storage.foldername(name))[1] = auth.uid()::text) with check (bucket_id = 'private' and (storage.foldername(name))[1] = auth.uid()::text)`)
  assert.equal(made.status, 200, made.text)
  assert.equal((await put(ben.headers, `private/${ben.id}/letter.txt`, 'of ben')).status, 200)
  assert.equal((await put(socket.service, 'public/page.html', '<script>alert(1)</script>', 'text/html')).status, 200)
})
after(() => socket.stop())

describe('files of somebody else', () => {
  test('cannot be read, listed, replaced, moved, copied, signed or deleted', async () => {
    const path = `private/${ben.id}/letter.txt`
    for (const who of [socket.anon, ann.headers]) {
      assert.ok((await store(who, 'GET', `object/authenticated/${path}`)).status >= 400)
      assert.ok((await store(who, 'GET', `object/${path}`)).status >= 400)
      assert.ok((await store(who, 'GET', `object/public/${path}`)).status >= 400)
      assert.ok((await store(who, 'GET', `object/info/authenticated/${path}`)).status >= 400)
      assert.deepEqual((await store(who, 'POST', 'object/list/private', { body: { prefix: ben.id } })).json, [])
      assert.ok((await store(who, 'POST', `object/sign/${path}`, { body: { expiresIn: 60 } })).status >= 400)
      const many = await store(who, 'POST', 'object/sign/private', { body: { expiresIn: 60, paths: [`${ben.id}/letter.txt`] } })
      assert.ok(!many.json?.[0]?.signedURL, many.text)
      assert.ok((await store(who, 'PUT', `object/${path}`, { body: 'mine now', headers: { 'content-type': 'text/plain' } })).status >= 400)
      assert.ok((await store(who, 'POST', `object/${path}`, { body: 'mine now', headers: { 'content-type': 'text/plain', 'x-upsert': 'true' } })).status >= 400)
      for (const action of ['move', 'copy']) assert.ok((await store(who, 'POST', `object/${action}`, { body: { bucketId: 'private', sourceKey: `${ben.id}/letter.txt`, destinationKey: `${ann.id}/letter.txt` } })).status >= 400, action)
      const gone = await store(who, 'DELETE', 'object/private', { body: { prefixes: [`${ben.id}/letter.txt`] } })
      assert.ok(gone.status >= 400 || gone.json.length === 0)
      assert.ok((await store(who, 'POST', 'bucket', { body: { id: 'x', name: 'x' } })).status >= 400)
      assert.ok((await store(who, 'DELETE', 'bucket/private')).status >= 400)
    }
    assert.equal((await store(ben.headers, 'GET', `object/authenticated/${path}`)).text, 'of ben')
  })

  test('a signed link opens only its own file, and only as long as it holds', async () => {
    await put(ben.headers, `private/${ben.id}/other.txt`, 'the other one')
    const { json } = await store(ben.headers, 'POST', `object/sign/private/${ben.id}/letter.txt`, { body: { expiresIn: 60 } })
    const { json: short } = await store(ben.headers, 'POST', `object/sign/private/${ben.id}/letter.txt`, { body: { expiresIn: 1 } })
    const link = `/storage/v1${json.signedURL}`
    assert.equal((await socket.send('GET', link)).text, 'of ben')
    assert.ok((await socket.send('GET', link.replace('letter', 'other'))).status >= 400)
    assert.ok((await socket.send('GET', link.replace('/object/sign/', '/object/upload/sign/'))).status >= 400)
    assert.ok((await socket.send('PUT', link.replace('/object/sign/', '/object/upload/sign/'), { body: 'x', raw: true })).status >= 400, 'a link for reading does not write')
    assert.ok((await socket.send('GET', link.split('?')[0])).status >= 400)
    await new Promise((r) => setTimeout(r, 2100))
    assert.ok((await socket.send('GET', `/storage/v1${short.signedURL}`)).status >= 400, 'it is over')
    assert.ok((await socket.send('GET', `/storage/v1/object/sign/private/${ben.id}/letter.txt?token=${ben.jwt}`)).status >= 400, 'a session is no link')
  })
})

describe('names of files', () => {
  test('never lead out of the bucket or the folder of files', async () => {
    const names = ['../escape.txt', 'a/../../escape.txt', '..%2f..%2fescape.txt', '%2e%2e/%2e%2e/escape.txt', '....//escape.txt', '/etc/passwd', 'a//b.txt', 'a/./b.txt', '..\\..\\escape.txt', 'x%00.txt', '.htaccess', 'C:\\x.txt', `${'a'.repeat(3000)}.txt`]
    for (const name of names) {
      const sent = await socket.raw(`/storage/v1/object/public/${name}`, 'POST', { ...socket.service, 'content-type': 'text/plain', 'content-length': '0' })
      assert.ok(sent.status < 500, `${name}: ${sent.text}`)
      const read = await socket.raw(`/storage/v1/object/public/public/${name}`)
      assert.ok(read.status < 500, `${name}: ${read.text}`)
      assert.doesNotMatch(read.text, /root:|jwt_secret/)
    }
    for (const body of [{ prefix: '../' }, { prefix: '../../private' }, { prefix: '', search: "' or 1=1 --" }, { prefix: '%', search: '_' }]) {
      const { status, text } = await store(socket.anon, 'POST', 'object/list/private', { body })
      assert.ok(status < 500, text)
      assert.doesNotMatch(text, /letter/)
    }
    const folder = join(socket.data, 'projects', 'default')
    const seen = (place) => readdirSync(place, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? seen(join(place, entry.name)) : [join(place, entry.name)]))
    const files = seen(folder)
    assert.ok(files.length > 2)
    for (const file of files) assert.doesNotMatch(file.slice(folder.length), /escape|passwd|\.htaccess$|\.txt$/, 'the name on the disk is Socket’s own')
    for (const place of ['escape.txt', '../escape.txt']) assert.ok(!existsSync(join(socket.data, place)))
  })

  test('a list of files in another bucket is not reached through its name', async () => {
    for (const bucket of ['private/../public', '%2e%2e', "x' or '1'='1", '*', '']) assert.ok((await store(ann.headers, 'POST', `object/list/${encodeURIComponent(bucket)}`, { body: { prefix: '' } })).status < 500, bucket)
  })
})

describe('what is uploaded', () => {
  test('never runs: neither on the server nor as a page of this address', async () => {
    const code = '<?php echo "ran ".(6*7);'
    for (const [name, type] of [['shell.php', 'application/x-httpd-php'], ['shell.phtml', 'text/plain'], ['shell.php.jpg', 'image/jpeg'], ['.user.ini', 'text/plain']]) {
      await store(socket.service, 'POST', `object/public/${name}`, { body: code, headers: { 'content-type': type } })
      const { text } = await socket.send('GET', `/storage/v1/object/public/public/${name}`)
      assert.equal(text, code, name)
    }
    const { headers } = await socket.send('GET', '/storage/v1/object/public/public/page.html')
    assert.match(headers.get('content-security-policy') ?? '', /sandbox/)
    assert.equal(headers.get('x-content-type-options'), 'nosniff')
    await put(socket.service, 'public/x.svg', '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>', 'image/svg+xml')
    assert.match((await socket.send('GET', '/storage/v1/object/public/public/x.svg')).headers.get('content-security-policy') ?? '', /sandbox/)
  })

  test('its type and name do not add headers', async () => {
    await put(socket.service, 'public/plain.txt', 'x', 'text/plain')
    for (const name of ['a%0d%0aSet-Cookie:%20x=1', 'a%22;%20filename=%22b.exe', '../../x']) {
      const { headers } = await socket.raw(`/storage/v1/object/public/public/plain.txt?download=${name}`)
      assert.equal(headers['set-cookie'], undefined)
    }
  })

  test('limits of a bucket hold for the kind and the size', async () => {
    await store(socket.service, 'POST', 'bucket', { body: { id: 'small', name: 'small', public: false, file_size_limit: 10, allowed_mime_types: ['image/png'] } })
    assert.ok((await put(socket.service, 'small/a.png', 'x'.repeat(11), 'image/png')).status >= 400)
    assert.ok((await put(socket.service, 'small/a.txt', 'x', 'text/plain')).status >= 400)
    assert.equal((await put(socket.service, 'small/a.png', 'x', 'image/png')).status, 200)
  })

  test('a picture that is a trap is refused, not fatal', async () => {
    const huge = Buffer.concat([Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex'), Buffer.from('0000ea600000ea60', 'hex'), Buffer.from('0806000000', 'hex'), Buffer.from('00000000', 'hex')])
    await store(socket.service, 'POST', 'object/public/huge.png', { body: huge, raw: true, headers: { 'content-type': 'image/png' } })
    for (const query of ['width=100', 'width=100000&height=100000', 'width=-1', 'width=abc', 'width=10&quality=1000', 'width=10&format=../../x']) {
      const { status } = await socket.send('GET', `/storage/v1/render/image/public/public/huge.png?${query}`)
      assert.ok(status < 500 || status === 503, `${query}: ${status}`)
    }
  })
})
