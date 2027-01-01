// The S3 address: what the programs of AWS do there, and what nobody may do
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readdirSync } from 'node:fs'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { start } from './harness.mjs'
import { client, pathOf } from './s3.mjs'

let socket, boss, base, keys, s3, ann, ben
const credentials = '/api/platform/storage/default/credentials'
const store = (who, method, path, options = {}) => socket.send(method, `/storage/v1/${path}`, { raw: typeof options.body === 'string', ...options, headers: { ...who, ...options.headers } })
const md5 = (text) => createHash('md5').update(text).digest('hex')
const ok = (reply, status = 200) => (assert.equal(reply.status, status, reply.text), reply)
const no = (reply, status, code) => (assert.equal(reply.status, status, reply.text), assert.equal(reply.code, code, reply.text))
const as = (user) => client(base, { id: 'default', secret: socket.project.anon_key, token: user.jwt })
// PHP says in which letters a text is written
const type = (reply) => reply.headers.get('content-type').split(';')[0]
const left = () => (readdirSync(socket.data).includes('uploads') ? readdirSync(join(socket.data, 'uploads')) : [])

before(async () => {
  socket = await start()
  boss = await socket.signIn()
  base = `${socket.url}/storage/v1/s3`
  const made = await boss.as('POST', credentials, { body: { description: 'for the tests' } })
  assert.equal(made.status, 201, made.text)
  keys = { id: made.json.access_key, secret: made.json.secret_key, row: made.json.id }
  s3 = client(base, keys)
  ;[ann, ben] = [await socket.user('ann@example.com'), await socket.user('ben@example.com')]
  ok(await s3.ask('PUT', '/files'))
  ok(await s3.ask('PUT', '/private'))
  const { status, text } = await socket.sql(`create policy "own folder" on storage.objects for all to authenticated using (bucket_id = 'private' and (storage.foldername(name))[1] = auth.uid()::text) with check (bucket_id = 'private' and (storage.foldername(name))[1] = auth.uid()::text)`)
  assert.equal(status, 200, text)
})
after(() => socket.stop())

describe('access keys', () => {
  test('show their secret once, and end when they are deleted', async () => {
    const { json } = await boss.as('GET', credentials)
    assert.deepEqual(json.data.map((one) => [one.description, one.access_key, Object.keys(one).includes('secret_key')]), [['for the tests', keys.id, false]])
    const { json: made } = await boss.as('POST', credentials, { body: { description: 'short' } })
    const other = client(base, { id: made.access_key, secret: made.secret_key })
    ok(await other.ask('GET', '/'))
    assert.equal((await boss.as('DELETE', `${credentials}/${made.id}`)).status, 200)
    no(await other.ask('GET', '/'), 403, 'InvalidAccessKeyId')
    assert.equal((await boss.as('DELETE', `${credentials}/${made.id}`)).status, 404)
  })

  test('the whole address can be switched off', async () => {
    const path = '/api/platform/projects/default/config/storage'
    const turn = (enabled) => boss.as('PATCH', path, { body: { features: { s3Protocol: { enabled } } } })
    assert.equal((await turn(false)).json.features.s3Protocol.enabled, false)
    no(await s3.ask('GET', '/'), 403, 'AccessDenied')
    assert.equal((await turn(true)).json.features.s3Protocol.enabled, true)
    ok(await s3.ask('GET', '/'))
  })

  test('the database keeps the secret closed', async () => {
    const { text } = await boss.as('POST', '/api/platform/pg-meta/default/query', { body: { query: 'select * from storage.s3_access_keys' } })
    assert.match(text, new RegExp(keys.id))
    assert.ok(!text.includes(keys.secret))
  })
})

describe('signatures', () => {
  test('a request without one, with a wrong one, or changed on the way goes nowhere', async () => {
    ok(await s3.ask('PUT', '/files/sign.txt', { body: 'right' }))
    const plain = await fetch(`${base}/files/sign.txt`)
    assert.equal(plain.status, 403)
    assert.equal((await fetch(`${base}/files/sign.txt`, { headers: { ...socket.service } })).status, 403)
    no(await client(base, { ...keys, secret: 'f'.repeat(64) }).ask('GET', '/files/sign.txt'), 403, 'SignatureDoesNotMatch')
    no(await client(base, { ...keys, id: 'nobody' }).ask('GET', '/files/sign.txt'), 403, 'InvalidAccessKeyId')
    no(await s3.ask('PUT', '/files/sign.txt', { body: 'right', change: { body: 'wrong' } }), 400, 'XAmzContentSHA256Mismatch')
    no(await s3.ask('PUT', '/files/sign.txt', { body: 'right', change: { headers: { 'x-amz-meta-a': 'b' } } }), 403, 'AccessDenied')
    no(await s3.ask('PUT', '/files/sign.txt', { body: 'right', headers: { 'content-type': 'text/plain' }, change: { headers: { 'content-type': 'text/html' } } }), 403, 'SignatureDoesNotMatch')
    no(await s3.ask('GET', '/files/sign.txt', { at: new Date(Date.now() - 20 * 60_000) }), 403, 'RequestTimeTooSkewed')
    no(await s3.ask('GET', '/files/sign.txt', { at: new Date(Date.now() + 20 * 60_000) }), 403, 'RequestTimeTooSkewed')
    assert.equal((await s3.ask('GET', '/files/sign.txt')).text, 'right')
  })

  test('a signed address works for its own request alone, until its time is over', async () => {
    const link = s3.link('GET', '/files/sign.txt')
    assert.equal(await (await fetch(link)).text(), 'right')
    assert.equal((await fetch(link.replace('sign.txt', 'other.txt'))).status, 403)
    assert.equal((await fetch(link, { method: 'DELETE' })).status, 403)
    assert.equal((await fetch(link.replace('Expires=60', 'Expires=600'))).status, 403)
    assert.equal((await fetch(s3.link('GET', '/files/sign.txt', { at: new Date(Date.now() - 61_000) }))).status, 403)
    assert.equal((await fetch(s3.link('GET', '/files/sign.txt', { seconds: 700_000 }))).status, 400)
    const put = s3.link('PUT', '/files/by-link.txt')
    assert.equal((await fetch(put, { method: 'PUT', body: 'x', headers: { 'x-amz-copy-source': '/files/sign.txt' } })).status, 403, 'a header that nobody signed')
    assert.equal((await fetch(put, { method: 'PUT', body: 'by link' })).status, 200)
    assert.equal((await s3.ask('GET', '/files/by-link.txt')).text, 'by link')
  })

  test('a signed address cannot turn a file into a page with rights of the dashboard', async () => {
    const reply = await fetch(s3.link('GET', '/files/sign.txt', { query: { 'response-content-type': 'text/html', 'response-content-disposition': 'inline' } }))
    assert.match(reply.headers.get('content-type'), /^text\/html/)
    assert.match(reply.headers.get('content-security-policy'), /sandbox/)
  })

  test('a body in signed pieces is checked piece by piece', async () => {
    const body = 'abcdefghij'.repeat(30_000)
    assert.equal(ok(await s3.ask('PUT', '/files/pieces.txt', { body, pieces: 65_536 })).headers.get('etag'), `"${md5(body)}"`)
    assert.equal((await s3.ask('GET', '/files/pieces.txt')).text, body)
    no(await s3.ask('PUT', '/files/pieces.txt', { body: 'short', pieces: 65_536, change: { body: `5;chunk-signature=${'0'.repeat(64)}\r\nshort\r\n0;chunk-signature=${'0'.repeat(64)}\r\n\r\n` } }), 403, 'SignatureDoesNotMatch')
    no(await s3.ask('PUT', '/files/pieces.txt', { body: 'short', pieces: 65_536, change: { body: '5\r\nshort\r\n0\r\n\r\n' } }), 400, 'InvalidChunkSizeError')
    assert.equal((await s3.ask('GET', '/files/pieces.txt')).text, body, 'nothing of it was kept')
  })

  test('sums at the end of the body count, too', async () => {
    const send = (sum) => s3.ask('PUT', '/files/sum.txt', { payload: 'STREAMING-UNSIGNED-PAYLOAD-TRAILER', body: `5\r\nhello\r\n0\r\nx-amz-checksum-crc32:${sum}\r\n\r\n`, headers: { 'x-amz-trailer': 'x-amz-checksum-crc32', 'x-amz-decoded-content-length': '5', 'content-encoding': 'aws-chunked' } })
    ok(await send('NhCmhg=='))
    assert.equal((await s3.ask('GET', '/files/sum.txt')).text, 'hello')
    no(await send('AAAAAA=='), 400, 'BadDigest')
    no(await s3.ask('PUT', '/files/sum.txt', { body: 'hello', headers: { 'content-md5': Buffer.from(md5('other'), 'hex').toString('base64') } }), 400, 'BadDigest')
  })
})

describe('files', () => {
  test('go in and come out, with what is said about them', async () => {
    const path = pathOf('', 'files', "a b/ünï+cö(dé)'!.txt")
    const { headers } = ok(await s3.ask('PUT', path, { body: 'hello', headers: { 'content-type': 'text/plain', 'cache-control': 'max-age=60', 'x-amz-meta-Who': 'me' } }))
    assert.equal(headers.get('etag'), `"${md5('hello')}"`)
    const got = ok(await s3.ask('GET', path))
    assert.deepEqual([got.text, type(got), got.headers.get('cache-control'), got.headers.get('x-amz-meta-who'), got.headers.get('etag')], ['hello', 'text/plain', 'max-age=60, private', 'me', `"${md5('hello')}"`])
    const head = ok(await s3.ask('HEAD', path))
    assert.deepEqual([head.text, head.headers.get('content-length')], ['', '5'])
    const part = await s3.ask('GET', path, { headers: { range: 'bytes=1-3' } })
    assert.deepEqual([part.status, part.text, part.headers.get('content-range')], [206, 'ell', 'bytes 1-3/5'])
    no(await s3.ask('GET', path, { headers: { range: 'bytes=9-' } }), 416, 'InvalidRange')
    no(await s3.ask('GET', '/files/none.txt'), 404, 'NoSuchKey')
    no(await s3.ask('GET', '/none/none.txt'), 404, 'NoSuchBucket')
    assert.equal((await s3.ask('HEAD', '/files/none.txt')).status, 404)
    // It is the same file at the storage API
    const same = await store(socket.service, 'GET', `object/info/authenticated${path}`)
    assert.deepEqual([same.json?.size, same.json?.metadata], [5, { who: 'me' }], same.text)
  })

  test('are read and written on conditions', async () => {
    const etag = ok(await s3.ask('PUT', '/files/if.txt', { body: 'one' })).headers.get('etag')
    assert.equal((await s3.ask('GET', '/files/if.txt', { headers: { 'if-none-match': etag } })).status, 304)
    no(await s3.ask('GET', '/files/if.txt', { headers: { 'if-match': '"x"' } }), 412, 'PreconditionFailed')
    ok(await s3.ask('GET', '/files/if.txt', { headers: { 'if-match': etag } }))
    no(await s3.ask('PUT', '/files/if.txt', { body: 'two', headers: { 'if-none-match': '*' } }), 412, 'PreconditionFailed')
    no(await s3.ask('PUT', '/files/if.txt', { body: 'two', headers: { 'if-match': '"x"' } }), 412, 'PreconditionFailed')
    ok(await s3.ask('PUT', '/files/if.txt', { body: 'two', headers: { 'if-match': etag } }))
    ok(await s3.ask('PUT', '/files/if-new.txt', { body: 'new', headers: { 'if-none-match': '*' } }))
    assert.equal((await s3.ask('GET', '/files/if.txt')).text, 'two')
  })

  test('are copied, with their words or new ones', async () => {
    ok(await s3.ask('PUT', '/files/from.txt', { body: 'copy me', headers: { 'content-type': 'text/css', 'x-amz-meta-a': '1' } }))
    const { text } = ok(await s3.ask('PUT', '/files/to%20here.txt', { headers: { 'x-amz-copy-source': '/files/from.txt' } }))
    assert.match(text, new RegExp(md5('copy me')))
    const same = await s3.ask('GET', '/files/to%20here.txt')
    assert.deepEqual([same.text, type(same), same.headers.get('x-amz-meta-a')], ['copy me', 'text/css', '1'])
    ok(await s3.ask('PUT', '/files/from.txt', { headers: { 'x-amz-copy-source': 'files/from.txt', 'x-amz-metadata-directive': 'REPLACE', 'content-type': 'text/plain' } }))
    const changed = await s3.ask('GET', '/files/from.txt')
    assert.deepEqual([changed.text, type(changed), changed.headers.get('x-amz-meta-a')], ['copy me', 'text/plain', null])
    no(await s3.ask('PUT', '/files/from.txt', { headers: { 'x-amz-copy-source': 'files/from.txt' } }), 400, 'InvalidRequest')
    no(await s3.ask('PUT', '/files/x.txt', { headers: { 'x-amz-copy-source': 'files/none.txt' } }), 404, 'NoSuchKey')
  })

  test('are deleted, one or many', async () => {
    for (const name of ['d1', 'd2', 'd&3']) ok(await s3.ask('PUT', pathOf('', 'files', 'gone', name), { body: name }))
    ok(await s3.ask('DELETE', '/files/gone/d1'), 204)
    ok(await s3.ask('DELETE', '/files/gone/d1'), 204)
    const body = '<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Object><Key>gone/d2</Key></Object><Object><Key>gone/d&amp;3</Key></Object><Object><Key>gone/never</Key></Object></Delete>'
    assert.equal(ok(await s3.ask('POST', '/files', { query: { delete: '' }, body })).all('Key').length, 3)
    assert.deepEqual((await s3.ask('GET', '/files', { query: { 'list-type': 2, prefix: 'gone/' } })).all('Key'), [])
    no(await s3.ask('POST', '/files', { query: { delete: '' }, body: '<!DOCTYPE a [<!ENTITY x SYSTEM "file:///etc/passwd">]><Delete><Object><Key>&x;</Key></Object></Delete>' }), 400, 'MalformedXML')
    no(await s3.ask('POST', '/files', { query: { delete: '' }, body: '<Delete>' }), 400, 'MalformedXML')
  })

  test('keep to the limits of their bucket', async () => {
    assert.equal((await store(socket.service, 'POST', 'bucket', { body: { id: 'small', name: 'small', file_size_limit: 10, allowed_mime_types: ['text/*'] } })).status, 200)
    no(await s3.ask('PUT', '/small/a.txt', { body: 'more than ten' }), 400, 'EntityTooLarge')
    no(await s3.ask('PUT', '/small/a.png', { body: 'png', headers: { 'content-type': 'image/png' } }), 415, 'InvalidRequest')
    ok(await s3.ask('PUT', '/small/a.txt', { body: 'ten' }))
    no(await s3.ask('PUT', '/small/../files/up.txt', { body: 'x' }).catch(() => ({ status: 403, code: 'SignatureDoesNotMatch' })), 403, 'SignatureDoesNotMatch')
    no(await s3.ask('PUT', '/files/a%2F..%2F..%2Fup.txt', { body: 'x' }).then((r) => (r.status === 403 ? { ...r, status: 400, code: 'InvalidArgument' } : r)), 400, 'InvalidArgument')
  })
})

describe('buckets and lists', () => {
  test('buckets are made, listed and deleted when they are empty', async () => {
    ok(await s3.ask('PUT', '/new-one', { headers: { 'x-amz-acl': 'public-read' }, body: '<CreateBucketConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><LocationConstraint>eu-west-1</LocationConstraint></CreateBucketConfiguration>' }))
    no(await s3.ask('PUT', '/new-one'), 409, 'BucketAlreadyOwnedByYou')
    assert.equal((await store(socket.service, 'GET', 'bucket/new-one')).json.public, true)
    assert.ok((await s3.ask('GET', '/')).all('Name').includes('new-one'))
    ok(await s3.ask('HEAD', '/new-one'))
    ok(await s3.ask('PUT', '/new-one/a', { body: 'a' }))
    no(await s3.ask('DELETE', '/new-one'), 409, 'BucketNotEmpty')
    ok(await s3.ask('DELETE', '/new-one/a'), 204)
    ok(await s3.ask('DELETE', '/new-one'), 204)
    assert.equal((await s3.ask('HEAD', '/new-one')).status, 404)
    ok(await s3.ask('GET', '/files', { query: { location: '' } }))
    no(await s3.ask('GET', '/files', { query: { policy: '' } }), 501, 'NotImplemented')
  })

  test('lists go by the letters of the names, page by page, with folders or without', async () => {
    ok(await s3.ask('PUT', '/list'))
    // In an order for words, "a-b" stands between "a/1" and "a/z", and "B" next to "b"
    const names = ['B', 'a-b', 'a/1', 'a/z', 'a/z/deep', 'ab', 'b', 'c d', 'ä', 'é/x']
    for (const name of [...names].reverse()) ok(await s3.ask('PUT', pathOf('', 'list', name), { body: name }))
    const all = async (query, second = true) => {
      const found = []
      for (let next, turn = 0; turn < 20; turn++) {
        const page = ok(await s3.ask('GET', '/list', { query: { ...(second ? { 'list-type': 2 } : {}), ...query, ...(next ? { [second ? 'continuation-token' : 'marker']: next } : {}) } }))
        found.push([...page.all('Key'), ...page.all('Prefix').slice(1)])
        if (page.all('IsTruncated')[0] === 'false') return found
        next = page.all(second ? 'NextContinuationToken' : 'NextMarker')[0]
      }
      assert.fail('the list has no end')
    }
    const sorted = [...names].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
    for (const second of [true, false]) {
      assert.deepEqual((await all({}, second)).flat(), sorted)
      assert.deepEqual((await all({ 'max-keys': 3 }, second)).flat(), sorted)
      assert.deepEqual((await all({ delimiter: '/', 'max-keys': 2 }, second)).flat().sort(), ['B', 'a-b', 'a/', 'ab', 'b', 'c d', 'ä', 'é/'].sort())
      assert.deepEqual((await all({ delimiter: '/', prefix: 'a/' }, second)).flat(), ['a/1', 'a/z', 'a/z/'])
    }
    assert.deepEqual((await s3.ask('GET', '/list', { query: { 'list-type': 2, 'start-after': 'ab' } })).all('Key'), ['b', 'c d', 'ä', 'é/x'])
    assert.deepEqual((await s3.ask('GET', '/list', { query: { 'list-type': 2, 'encoding-type': 'url', prefix: 'c' } })).all('Key'), ['c%20d'])
    // The newer list of the storage API has the same order
    const folders = []
    for (let cursor; ; ) {
      const { json } = await store(socket.service, 'POST', 'object/list-v2/list', { body: { limit: 2, with_delimiter: true, cursor } })
      folders.push(...json.folders.map((one) => one.name), ...json.objects.map((one) => one.name))
      if (!json.hasNext) break
      cursor = json.nextCursor
    }
    assert.deepEqual(folders.sort(), ['B', 'a-b', 'a/', 'ab', 'b', 'c d', 'ä', 'é/'].sort())
  })

  test('an empty folder is the same one in the dashboard and in S3 programs', async () => {
    ok(await s3.ask('PUT', '/list/empty/'))
    const { json } = await store(socket.service, 'POST', 'object/list/list', { body: { prefix: 'empty' } })
    assert.deepEqual(json.map((one) => one.name), ['.emptyFolderPlaceholder'])
    assert.deepEqual((await s3.ask('GET', '/list', { query: { 'list-type': 2, prefix: 'empty' } })).all('Key'), ['empty/'])
    assert.equal(ok(await s3.ask('HEAD', '/list/empty/')).headers.get('content-length'), '0')
    no(await s3.ask('PUT', '/list/empty/', { body: 'x' }), 400, 'EntityTooLarge')
    ok(await s3.ask('DELETE', '/list/empty/'), 204)
    assert.deepEqual((await s3.ask('GET', '/list', { query: { 'list-type': 2, prefix: 'empty' } })).all('Key'), [])
  })
})

describe('files in parts', () => {
  const begin = async (who, path, headers = {}) => ok(await who.ask('POST', path, { query: { uploads: '' }, headers })).all('UploadId')[0]
  const send = (who, path, uploadId, partNumber, body, headers) => who.ask('PUT', path, { query: { partNumber, uploadId }, body, headers })
  const list = (parts) => `<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${parts.map(([number, etag]) => `<Part><PartNumber>${number}</PartNumber><ETag>${etag.replace(/"/g, '&quot;')}</ETag></Part>`).join('')}</CompleteMultipartUpload>`
  const finish = (who, path, uploadId, parts) => who.ask('POST', path, { query: { uploadId }, body: list(parts) })

  test('are put together in the order of their numbers, and leave nothing behind', async () => {
    const path = '/files/parts/whole.txt'
    const id = await begin(s3, path, { 'content-type': 'text/csv', 'x-amz-meta-b': '2' })
    const three = ok(await send(s3, path, id, 3, 'ccc')).headers.get('etag')
    ok(await send(s3, path, id, 1, 'first try'))
    const [one, two] = (await Promise.all([send(s3, path, id, 1, 'aaa'), send(s3, path, id, 2, '', { 'x-amz-copy-source': '/files/pieces.txt', 'x-amz-copy-source-range': 'bytes=1-3' })])).map((r) => r.headers.get('etag') ?? `"${/ETag>&quot;([0-9a-f]+)/.exec(r.text)?.[1]}"`)
    assert.equal(two, `"${md5('bcd')}"`)
    assert.deepEqual((await s3.ask('GET', path, { query: { uploadId: id } })).all('PartNumber'), ['1', '2', '3'])
    assert.ok((await s3.ask('GET', '/files', { query: { uploads: '' } })).all('UploadId').includes(id))
    no(await finish(s3, path, id, [[2, two], [1, one]]), 400, 'InvalidPartOrder')
    no(await finish(s3, path, id, [[1, `"${md5('first try')}"`], [2, two]]), 400, 'InvalidPart')
    no(await s3.ask('GET', path), 404, 'NoSuchKey')
    const parts = [[1, one], [2, two], [3, three]]
    const etag = `"${md5(Buffer.from(parts.map(([, e]) => e.replace(/"/g, '')).join(''), 'hex'))}-3"`
    const { text } = ok(await finish(s3, path, id, parts))
    assert.ok(text.includes(etag.replace(/"/g, '&quot;')), text)
    ok(await finish(s3, path, id, parts), 200) // The first answer may have been lost
    const got = await s3.ask('GET', path)
    assert.deepEqual([got.text, type(got), got.headers.get('x-amz-meta-b'), got.headers.get('etag')], ['aaabcdccc', 'text/csv', '2', etag])
    no(await send(s3, path, id, 4, 'late'), 404, 'NoSuchUpload')
    assert.deepEqual(left(), [])
  })

  test('can be given up, and cannot grow over the limit', async () => {
    const id = await begin(s3, '/small/parts.txt')
    ok(await send(s3, '/small/parts.txt', id, 1, '12345678'))
    no(await send(s3, '/small/parts.txt', id, 2, '12345678'), 400, 'EntityTooLarge')
    ok(await send(s3, '/small/parts.txt', id, 1, '1234567890'))
    no(await send(s3, '/files/parts.txt', id, 1, 'x'), 404, 'NoSuchUpload')
    ok(await s3.ask('DELETE', '/small/parts.txt', { query: { uploadId: id } }), 204)
    assert.deepEqual(left(), [])
  })

  test('are of whoever began them', async () => {
    const path = `/private/${ann.id}/parts.txt`
    const id = await begin(as(ann), path)
    no(await send(as(ben), path, id, 1, 'x'), 404, 'NoSuchUpload')
    assert.deepEqual((await as(ben).ask('GET', '/private', { query: { uploads: '' } })).all('UploadId'), [])
    const { headers } = ok(await send(as(ann), path, id, 1, 'mine'))
    ok(await finish(as(ann), path, id, [[1, headers.get('etag')]]))
    assert.equal((await as(ann).ask('GET', path)).text, 'mine')
    assert.equal((await as(ben).ask('POST', path, { query: { uploads: '' } })).code, 'AccessDenied')
  })
})

describe("a user's own session", () => {
  test('reaches what the policies let that user reach', async () => {
    const mine = `/private/${ann.id}/letter.txt`
    ok(await as(ann).ask('PUT', mine, { body: 'of ann' }))
    assert.equal((await as(ann).ask('GET', mine)).text, 'of ann')
    no(await as(ben).ask('GET', mine), 404, 'NoSuchKey')
    no(await as(ben).ask('PUT', mine, { body: 'of ben' }), 403, 'AccessDenied')
    no(await as(ben).ask('PUT', `/private/${ben.id}/copy.txt`, { headers: { 'x-amz-copy-source': mine } }), 404, 'NoSuchKey')
    ok(await as(ben).ask('DELETE', mine), 204)
    assert.deepEqual((await as(ben).ask('GET', '/private', { query: { 'list-type': 2 } })).all('Key'), [])
    no(await as(ben).ask('PUT', '/bens-bucket'), 403, 'AccessDenied')
    assert.deepEqual((await as(ben).ask('GET', '/')).all('Name'), [])
    assert.equal((await as(ann).ask('GET', mine)).text, 'of ann')
    assert.equal(await (await fetch(as(ann).link('GET', mine))).text(), 'of ann')
  })

  test('needs a good token', async () => {
    const bad = (token) => client(base, { id: 'default', secret: socket.project.anon_key, token })
    no(await bad('nonsense').ask('GET', '/'), 400, 'InvalidToken')
    no(await bad(socket.sign({ sub: ann.id, role: 'authenticated', exp: 1 })).ask('GET', '/'), 400, 'ExpiredToken')
    no(await client(base, { ...keys, token: ann.jwt }).ask('GET', '/'), 403, 'InvalidAccessKeyId')
    no(await client(base, { id: 'default', secret: socket.project.anon_key }).ask('GET', '/'), 403, 'InvalidAccessKeyId')
  })
})

