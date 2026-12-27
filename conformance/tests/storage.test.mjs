import { afterAll, beforeAll, describe, expect, test } from 'vitest'

import { requires } from '../src/capabilities.mjs'
import { anonClient, call, createUser, deleteUser, serviceClient } from '../src/clients.mjs'
import { serviceKey } from '../src/env.mjs'

const admin = serviceClient()
const anon = anonClient()
const text = (value) => new Blob([value], { type: 'text/plain' })

// The storage service reports some refusals as HTTP 400 with the real code in the body
const codes = (error) => [String(error?.status), String(error?.statusCode)]

/** True when the file is there. Does not rely on `exists`, which has a test of its own. */
async function present(bucket, path) {
  const folder = path.split('/').slice(0, -1).join('/')
  const name = path.split('/').pop()
  const { data, error } = await admin.storage.from(bucket).list(folder, { search: name })
  if (error) throw error
  return data.some((entry) => entry.name === name)
}

// The smallest PNG there is: one transparent pixel
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64'
)

describe('storage: buckets', () => {
  afterAll(async () => {
    await admin.storage.emptyBucket('conf-scratch')
    await admin.storage.deleteBucket('conf-scratch')
  })

  test('createBucket makes a bucket with its limits', async (context) => {
    await requires(context, 'storage')
    const { data, error } = await admin.storage.createBucket('conf-scratch', {
      public: false,
      fileSizeLimit: 1024,
      allowedMimeTypes: ['text/plain'],
    })
    expect(error).toBeNull()
    expect(data.name).toBe('conf-scratch')
  })

  test('getBucket and listBuckets describe it', async (context) => {
    await requires(context, 'storage')
    const one = await admin.storage.getBucket('conf-scratch')
    expect(one.error).toBeNull()
    expect(one.data).toMatchObject({
      id: 'conf-scratch',
      public: false,
      file_size_limit: 1024,
      allowed_mime_types: ['text/plain'],
    })
    const list = await admin.storage.listBuckets()
    expect(list.data.map((bucket) => bucket.id)).toEqual(
      expect.arrayContaining(['conf-public', 'conf-private', 'conf-scratch'])
    )
  })

  test('a bucket refuses a file over its size limit', async (context) => {
    await requires(context, 'storage')
    const { error } = await admin.storage
      .from('conf-scratch')
      .upload('big.txt', text('x'.repeat(2048)))
    expect(error).not.toBeNull()
    expect(codes(error)).toContain('413')
  })

  test('a bucket refuses a file type it does not allow', async (context) => {
    await requires(context, 'storage')
    const { error } = await admin.storage
      .from('conf-scratch')
      .upload('pixel.png', PNG, { contentType: 'image/png' })
    expect(error).not.toBeNull()
    expect(codes(error)).toContain('415')
    expect(await present('conf-scratch', 'pixel.png')).toBe(false)
  })

  test('updateBucket changes its settings', async (context) => {
    await requires(context, 'storage')
    const { error } = await admin.storage.updateBucket('conf-scratch', { public: true })
    expect(error).toBeNull()
    const { data } = await admin.storage.getBucket('conf-scratch')
    expect(data.public).toBe(true)
  })

  test('a bucket with files cannot be deleted until it is emptied', async (context) => {
    await requires(context, 'storage')
    await admin.storage.from('conf-scratch').upload('keep.txt', text('keep'))
    const refused = await admin.storage.deleteBucket('conf-scratch')
    expect(refused.error).not.toBeNull()
    expect((await admin.storage.emptyBucket('conf-scratch')).error).toBeNull()
    expect((await admin.storage.deleteBucket('conf-scratch')).error).toBeNull()
    const gone = await admin.storage.getBucket('conf-scratch')
    expect(gone.data).toBeNull()
  })

  test('the anon key cannot create a bucket', async (context) => {
    await requires(context, 'storage')
    const { data, error } = await anon.storage.createBucket('conf-intruder')
    expect(data).toBeNull()
    expect(error).not.toBeNull()
    const check = await admin.storage.getBucket('conf-intruder')
    expect(check.data).toBeNull()
  })
})

describe('storage: files', () => {
  const bucket = admin.storage.from('conf-public')

  test('upload stores a file and download returns the same bytes', async (context) => {
    await requires(context, 'storage')
    const up = await bucket.upload('docs/hello.txt', text('hello socket'))
    expect(up.error).toBeNull()
    expect(up.data.path).toBe('docs/hello.txt')
    const down = await bucket.download('docs/hello.txt')
    expect(down.error).toBeNull()
    expect(await down.data.text()).toBe('hello socket')
    expect(down.data.type).toContain('text/plain')
  })

  test('uploading over a file is refused unless upsert is set', async (context) => {
    await requires(context, 'storage')
    const refused = await bucket.upload('docs/hello.txt', text('again'))
    expect(codes(refused.error)).toContain('409')
    const replaced = await bucket.upload('docs/hello.txt', text('hello again'), { upsert: true })
    expect(replaced.error).toBeNull()
    expect(await (await bucket.download('docs/hello.txt')).data.text()).toBe('hello again')
  })

  test('update replaces the contents of a file', async (context) => {
    await requires(context, 'storage')
    const { error } = await bucket.update('docs/hello.txt', text('third version'))
    expect(error).toBeNull()
    expect(await (await bucket.download('docs/hello.txt')).data.text()).toBe('third version')
  })

  test('binary files come back byte for byte', async (context) => {
    await requires(context, 'storage')
    const up = await bucket.upload('images/pixel.png', PNG, { contentType: 'image/png' })
    expect(up.error).toBeNull()
    const down = await bucket.download('images/pixel.png')
    expect(Buffer.from(await down.data.arrayBuffer()).equals(PNG)).toBe(true)
    expect(down.data.type).toBe('image/png')
  })

  test('list shows the files and folders of a folder', async (context) => {
    await requires(context, 'storage')
    await bucket.upload('docs/second.txt', text('2'))
    const root = await bucket.list('', { sortBy: { column: 'name', order: 'asc' } })
    expect(root.error).toBeNull()
    expect(root.data.map((entry) => entry.name)).toEqual(['docs', 'images'])
    expect(root.data[0].id).toBeNull()
    const docs = await bucket.list('docs', { sortBy: { column: 'name', order: 'asc' } })
    expect(docs.data.map((entry) => entry.name)).toEqual(['hello.txt', 'second.txt'])
    expect(docs.data[0].metadata).toMatchObject({ size: 13, mimetype: 'text/plain' })
  })

  test('list takes a limit, an offset and a search', async (context) => {
    await requires(context, 'storage')
    const page = await bucket.list('docs', { limit: 1, offset: 1, sortBy: { column: 'name', order: 'asc' } })
    expect(page.data.map((entry) => entry.name)).toEqual(['second.txt'])
    const found = await bucket.list('docs', { search: 'hello' })
    expect(found.data.map((entry) => entry.name)).toEqual(['hello.txt'])
  })

  test('info describes one file', async (context) => {
    await requires(context, 'storage')
    const info = await bucket.info('docs/hello.txt')
    expect(info.error).toBeNull()
    expect(info.data).toMatchObject({ name: 'docs/hello.txt', size: 13, contentType: 'text/plain' })
  })

  test('exists answers true for a file and false for a missing one', async (context) => {
    await requires(context, 'storage')
    expect((await bucket.exists('docs/hello.txt')).data).toBe(true)
    // supabase-js needs a 404 here. Any other status makes `exists` throw.
    expect((await bucket.exists('docs/nothing.txt')).data).toBe(false)
  })

  test('copy and move work inside a bucket', async (context) => {
    await requires(context, 'storage')
    const copy = await bucket.copy('docs/second.txt', 'docs/copy.txt')
    expect(copy.error).toBeNull()
    const move = await bucket.move('docs/copy.txt', 'archive/moved.txt')
    expect(move.error).toBeNull()
    expect(await present('conf-public', 'docs/copy.txt')).toBe(false)
    expect(await (await bucket.download('archive/moved.txt')).data.text()).toBe('2')
  })

  test('remove deletes files and returns them', async (context) => {
    await requires(context, 'storage')
    const { data, error } = await bucket.remove(['archive/moved.txt', 'docs/second.txt'])
    expect(error).toBeNull()
    expect(data.map((file) => file.name).sort()).toEqual(['archive/moved.txt', 'docs/second.txt'])
    expect(await present('conf-public', 'docs/second.txt')).toBe(false)
  })

  test('downloading a missing file answers not found', async (context) => {
    await requires(context, 'storage')
    const { data, error } = await bucket.download('docs/nothing.txt')
    expect(data).toBeNull()
    expect(error).not.toBeNull()
  })
})

describe('storage: who can read a file', () => {
  let alice
  let bob
  beforeAll(async () => {
    alice = await createUser('files-alice')
    bob = await createUser('files-bob')
  })
  afterAll(async () => {
    await admin.storage.emptyBucket('conf-private')
    await deleteUser(alice?.id)
    await deleteUser(bob?.id)
  })

  test('a file in a public bucket opens with no key at all', async (context) => {
    await requires(context, 'storage')
    const { data } = anon.storage.from('conf-public').getPublicUrl('docs/hello.txt')
    const response = await fetch(data.publicUrl)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('third version')
  })

  test('a signed-in user writes into their own folder', async (context) => {
    await requires(context, 'storage', 'storage.policies')
    const { error } = await alice.client.storage
      .from('conf-private')
      .upload(`${alice.id}/secret.txt`, text('for alice only'))
    expect(error).toBeNull()
  })

  test('a signed-in user cannot write into someone else’s folder', async (context) => {
    await requires(context, 'storage', 'storage.policies')
    const { error } = await bob.client.storage
      .from('conf-private')
      .upload(`${alice.id}/planted.txt`, text('from bob'))
    expect(error).not.toBeNull()
    expect(await present('conf-private', `${alice.id}/planted.txt`)).toBe(false)
  })

  test('a signed-in user reads their own file and nobody else does', async (context) => {
    await requires(context, 'storage', 'storage.policies')
    const mine = await alice.client.storage.from('conf-private').download(`${alice.id}/secret.txt`)
    expect(await mine.data.text()).toBe('for alice only')
    const theirs = await bob.client.storage.from('conf-private').download(`${alice.id}/secret.txt`)
    expect(theirs.data).toBeNull()
    const visitor = await anon.storage.from('conf-private').download(`${alice.id}/secret.txt`)
    expect(visitor.data).toBeNull()
  })

  test('a file in a private bucket has no public address', async (context) => {
    await requires(context, 'storage')
    const { data } = anon.storage.from('conf-private').getPublicUrl(`${alice.id}/secret.txt`)
    const response = await fetch(data.publicUrl)
    expect(response.status).toBe(400)
  })

  test('list shows a user only their own files', async (context) => {
    await requires(context, 'storage', 'storage.policies')
    const mine = await alice.client.storage.from('conf-private').list(alice.id)
    expect(mine.data.map((entry) => entry.name)).toEqual(['secret.txt'])
    const theirs = await bob.client.storage.from('conf-private').list(alice.id)
    expect(theirs.data).toEqual([])
  })

  test('a signed address opens a private file with no key', async (context) => {
    await requires(context, 'storage', 'storage.signed_urls')
    const { data, error } = await alice.client.storage
      .from('conf-private')
      .createSignedUrl(`${alice.id}/secret.txt`, 60)
    expect(error).toBeNull()
    expect(data.signedUrl).toContain('token=')
    const response = await fetch(data.signedUrl)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('for alice only')
  })

  test('a signed address stops working when its token is changed', async (context) => {
    await requires(context, 'storage', 'storage.signed_urls')
    const { data } = await admin.storage
      .from('conf-private')
      .createSignedUrl(`${alice.id}/secret.txt`, 60)
    const response = await fetch(`${data.signedUrl.slice(0, -6)}AAAAAA`)
    expect(response.status).toBe(400)
  })

  test('a signed address stops working when its time is up', async (context) => {
    await requires(context, 'storage', 'storage.signed_urls')
    const { data } = await admin.storage
      .from('conf-private')
      .createSignedUrl(`${alice.id}/secret.txt`, 1)
    await new Promise((resolve) => setTimeout(resolve, 2500))
    const response = await fetch(data.signedUrl)
    expect(response.status).toBe(400)
  })

  test('a user cannot sign an address for someone else’s file', async (context) => {
    await requires(context, 'storage', 'storage.signed_urls', 'storage.policies')
    const { data, error } = await bob.client.storage
      .from('conf-private')
      .createSignedUrl(`${alice.id}/secret.txt`, 60)
    expect(data).toBeNull()
    expect(error).not.toBeNull()
  })

  test('createSignedUrls signs several files at once', async (context) => {
    await requires(context, 'storage', 'storage.signed_urls')
    const { data, error } = await admin.storage
      .from('conf-private')
      .createSignedUrls([`${alice.id}/secret.txt`], 60)
    expect(error).toBeNull()
    expect(data).toHaveLength(1)
    expect((await fetch(data[0].signedUrl)).status).toBe(200)
  })

  test('a signed upload address lets someone with no key upload one file', async (context) => {
    await requires(context, 'storage', 'storage.signed_urls')
    const path = `${alice.id}/dropped.txt`
    const signed = await admin.storage.from('conf-private').createSignedUploadUrl(path)
    expect(signed.error).toBeNull()
    const upload = await anon.storage
      .from('conf-private')
      .uploadToSignedUrl(path, signed.data.token, text('dropped in'))
    expect(upload.error).toBeNull()
    const check = await admin.storage.from('conf-private').download(path)
    expect(await check.data.text()).toBe('dropped in')
  })
})

describe('storage: old versions of files', () => {
  const bucket = 'conf-versions'
  const service = { key: serviceKey }

  /** Skips on an install whose Storage was started without versions. */
  async function needsVersions(context) {
    await requires(context, 'storage')
    const { status } = await call(`/storage/v1/bucket/${bucket}`, {
      ...service,
      method: 'PUT',
      body: { versioning_status: 'ENABLED' },
    })
    if (status === 409) context.skip('Old versions of files are not available on this install')
    expect(status).toBe(200)
  }

  const versions = async (path) => {
    const { json } = await call(`/storage/v1/object/list-v2/${bucket}`, {
      ...service,
      method: 'POST',
      body: { prefix: path, exactMatch: true, noncurrentVersions: 'include', deleteMarkers: 'include' },
    })
    return json.objects
  }
  const write = (path, value) =>
    admin.storage.from(bucket).upload(path, text(value), { upsert: true })
  const read = async (path) => {
    const { data } = await admin.storage.from(bucket).download(path)
    return data?.text()
  }

  beforeAll(() => admin.storage.createBucket(bucket, { public: false }))
  afterAll(async () => {
    await admin.storage.emptyBucket(bucket)
    await admin.storage.deleteBucket(bucket)
  })

  test('a replaced file keeps its old copy, which can be made current again', async (context) => {
    await needsVersions(context)
    await write('note.txt', 'first')
    await write('note.txt', 'second')
    const [current, old] = await versions('note.txt')
    expect(current.archived_at).toBeNull()
    expect(old.archived_at).not.toBeNull()

    const copied = await call('/storage/v1/object/copy', {
      ...service,
      method: 'POST',
      headers: { 'x-upsert': 'true' },
      body: {
        bucketId: bucket,
        sourceKey: 'note.txt',
        sourceVersionId: old.version,
        destinationKey: 'note.txt',
      },
    })
    expect(copied.status).toBe(200)
    expect(await read('note.txt')).toBe('first')
    expect(await versions('note.txt')).toHaveLength(3)
  })

  test('a deleted file keeps its content as an old version', async (context) => {
    await needsVersions(context)
    await write('gone.txt', 'still here')
    await admin.storage.from(bucket).remove(['gone.txt'])
    expect(await read('gone.txt')).toBeUndefined()
    const [marker, old] = await versions('gone.txt')
    expect(marker.is_delete_marker).toBe(true)
    expect(old.is_delete_marker).toBe(false)
  })

  test('a visitor cannot switch versions off or set a clean-up rule', async (context) => {
    await needsVersions(context)
    const rule = {
      rules: [{ status: 'Enabled', filter: {}, noncurrentVersionExpiration: { noncurrentDays: 1 } }],
    }
    const paused = await call(`/storage/v1/bucket/${bucket}`, {
      method: 'PUT',
      body: { versioning_status: 'SUSPENDED' },
    })
    const saved = await call(`/storage/v1/bucket/${bucket}/lifecycle`, { method: 'PUT', body: rule })
    expect(paused.status).toBeGreaterThanOrEqual(400)
    expect(saved.status).toBeGreaterThanOrEqual(400)
    const { json } = await call(`/storage/v1/bucket/${bucket}`, service)
    expect(json.versioning_status).toBe('ENABLED')
  })
})

describe('storage: images', () => {
  test('an image is resized on request', async (context) => {
    await requires(context, 'storage', 'storage.image_transform')
    const { data, error } = await admin.storage
      .from('conf-public')
      .download('images/pixel.png', { transform: { width: 8, height: 8, resize: 'fill' } })
    expect(error).toBeNull()
    expect(data.type).toMatch(/^image\//)
    expect(data.size).toBeGreaterThan(0)
  })
})

describe('storage: vector buckets', () => {
  const bucket = 'conf-vectors'
  const cleanUp = async () => {
    await admin.storage.vectors.from(bucket).deleteIndex('docs')
    await admin.storage.vectors.deleteBucket(bucket)
  }
  beforeAll(cleanUp)
  afterAll(cleanUp)

  test('vectors go in, and the closest ones come back first', async (context) => {
    await requires(context, 'storage.vector_buckets')
    expect((await admin.storage.vectors.createBucket(bucket)).error).toBeNull()
    const created = await admin.storage.vectors.from(bucket).createIndex({
      indexName: 'docs',
      dataType: 'float32',
      dimension: 3,
      distanceMetric: 'cosine',
    })
    expect(created.error).toBeNull()

    const index = admin.storage.vectors.from(bucket).index('docs')
    const put = await index.putVectors({
      vectors: [
        { key: 'far', data: { float32: [0, 1, 0] }, metadata: { kind: 'b' } },
        { key: 'near', data: { float32: [1, 0, 0] }, metadata: { kind: 'a' } },
      ],
    })
    expect(put.error).toBeNull()

    const search = { queryVector: { float32: [0.9, 0.1, 0] }, topK: 2 }
    const all = await index.queryVectors({ ...search, returnDistance: true, returnMetadata: true })
    expect(all.error).toBeNull()
    expect(all.data.vectors.map((vector) => vector.key)).toEqual(['near', 'far'])
    expect(all.data.vectors[0].metadata).toEqual({ kind: 'a' })
    expect(all.data.vectors[0].distance).toBeLessThan(all.data.vectors[1].distance)

    const some = await index.queryVectors({ ...search, filter: { kind: 'b' } })
    expect(some.data.vectors.map((vector) => vector.key)).toEqual(['far'])
  })

  test('the public key cannot see them', async (context) => {
    await requires(context, 'storage.vector_buckets')
    const { data, error } = await anon.storage.vectors.listBuckets()
    expect(data).toBeNull()
    expect(error).not.toBeNull()
  })
})

describe('storage: analytics buckets', () => {
  const bucket = 'conf-lake'
  const catalog = () => admin.storage.analytics.from(bucket)
  const table = { namespace: ['app'], name: 'events' }
  const cleanUp = async () => {
    await catalog().dropTable(table, { purge: true })
    await catalog().dropNamespace({ namespace: ['app'] })
    await admin.storage.analytics.deleteBucket(bucket)
  }
  beforeAll(cleanUp)
  afterAll(cleanUp)

  test('a table keeps its columns', async (context) => {
    await requires(context, 'storage.analytics_buckets')
    expect((await admin.storage.analytics.createBucket(bucket)).error).toBeNull()
    expect((await catalog().createNamespace({ namespace: ['app'] })).error).toBeNull()
    const created = await catalog().createTable(
      { namespace: ['app'] },
      {
        name: 'events',
        schema: {
          'type': 'struct',
          'schema-id': 0,
          'fields': [
            { id: 1, name: 'id', type: 'long', required: true },
            { id: 2, name: 'name', type: 'string', required: false },
          ],
        },
      }
    )
    expect(created.error).toBeNull()

    const loaded = await catalog().loadTable(table)
    expect(loaded.error).toBeNull()
    const metadata = loaded.data.metadata ?? loaded.data
    const fields = metadata.schemas[0].fields
    expect(fields.map((field) => [field.name, field.type])).toEqual([
      ['id', 'long'],
      ['name', 'string'],
    ])
    const list = await catalog().listTables({ namespace: ['app'] })
    expect(list.data).toEqual([table])
  })

  test('the public key cannot see them', async (context) => {
    await requires(context, 'storage.analytics_buckets')
    const { data, error } = await anon.storage.analytics.listBuckets()
    expect(data).toBeNull()
    expect(error).not.toBeNull()
  })
})
