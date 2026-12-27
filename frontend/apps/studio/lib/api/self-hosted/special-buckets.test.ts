import { createMocks } from 'node-mocks-http'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  bucketRoute,
  BUCKETS_UNAVAILABLE,
  createAnalyticsBucket,
  createVectorIndex,
  deleteAnalyticsBucket,
  deleteVectorBucket,
  describeType,
  getTable,
  listVectorBuckets,
  listVectorIndexes,
  param,
  summarizeTable,
} from './special-buckets'

type Answer = { status?: number; body?: unknown }

/** Stands in for Storage. Answers by method and address, and notes what it was asked. */
function storage(answers: Record<string, Answer | ((body: any) => Answer)>) {
  const calls: { call: string; body: any; headers: Record<string, string> }[] = []
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    const call = `${init.method} ${url.replace('http://kong:8000/storage/v1', '')}`
    const body = init.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ call, body, headers: init.headers as Record<string, string> })
    const found = answers[call]
    if (!found) throw new Error(`Unexpected call: ${call}`)
    const answer = typeof found === 'function' ? found(body) : found
    return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), {
      status: answer.status ?? 200,
    })
  })
  return calls
}

beforeEach(() => {
  vi.stubEnv('SUPABASE_URL', 'http://kong:8000')
  vi.stubEnv('SUPABASE_SERVICE_KEY', 'service-key')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})

describe('vector buckets', () => {
  it('reads every page of the list, with the service key', async () => {
    const calls = storage({
      'POST /vector/ListVectorBuckets': (body) =>
        body.nextToken
          ? { body: { vectorBuckets: [{ vectorBucketName: 'b' }] } }
          : { body: { vectorBuckets: [{ vectorBucketName: 'a' }], nextToken: 'more' } },
    })
    const { vectorBuckets } = await listVectorBuckets()
    expect(vectorBuckets.map((bucket) => bucket.vectorBucketName)).toEqual(['a', 'b'])
    expect(calls[0].headers).toMatchObject({
      Authorization: 'Bearer service-key',
      apikey: 'service-key',
    })
  })

  it('adds the dimension and the metric, which the list of tables leaves out', async () => {
    storage({
      'POST /vector/ListIndexes': { body: { indexes: [{ indexName: 'docs' }] } },
      'POST /vector/GetIndex': (body) => ({
        body: { index: { ...body, dimension: 384, distanceMetric: 'cosine' } },
      }),
    })
    expect((await listVectorIndexes('emb')).indexes).toEqual([
      { indexName: 'docs', vectorBucketName: 'emb', dimension: 384, distanceMetric: 'cosine' },
    ])
  })

  it('names metadata keys only when there are some', async () => {
    const calls = storage({ 'POST /vector/CreateIndex': {} })
    const input = { indexName: 'docs', dimension: 3, distanceMetric: 'cosine' }
    await createVectorIndex('emb', { ...input, metadataKeys: [] })
    await createVectorIndex('emb', { ...input, metadataKeys: ['body'] })
    expect(calls[0].body).not.toHaveProperty('metadataConfiguration')
    expect(calls[1].body.metadataConfiguration).toEqual({ nonFilterableMetadataKeys: ['body'] })
  })

  it('deletes the tables of a bucket before the bucket', async () => {
    const calls = storage({
      'POST /vector/ListIndexes': { body: { indexes: [{ indexName: 'a' }, { indexName: 'b' }] } },
      'POST /vector/DeleteIndex': {},
      'POST /vector/DeleteVectorBucket': {},
    })
    await deleteVectorBucket('emb')
    expect(calls.map(({ call, body }) => [call.split('/').pop(), body.indexName])).toEqual([
      ['ListIndexes', undefined],
      ['DeleteIndex', 'a'],
      ['DeleteIndex', 'b'],
      ['DeleteVectorBucket', undefined],
    ])
  })
})

describe('analytics buckets', () => {
  it('deletes tables with their files, then namespaces, then the bucket', async () => {
    const calls = storage({
      'GET /iceberg/v1/lake/namespaces': { body: { namespaces: [['app']] } },
      'GET /iceberg/v1/lake/namespaces/app/tables': {
        body: { identifiers: [{ namespace: ['app'], name: 'events' }] },
      },
      'DELETE /iceberg/v1/lake/namespaces/app/tables/events?purgeRequested=true': { status: 204 },
      'DELETE /iceberg/v1/lake/namespaces/app': { status: 204 },
      'DELETE /iceberg/bucket/lake': { body: { message: 'Successfully deleted' } },
    })
    await deleteAnalyticsBucket('lake')
    expect(calls.filter(({ call }) => call.startsWith('DELETE')).map(({ call }) => call)).toEqual([
      'DELETE /iceberg/v1/lake/namespaces/app/tables/events?purgeRequested=true',
      'DELETE /iceberg/v1/lake/namespaces/app',
      'DELETE /iceberg/bucket/lake',
    ])
  })

  it('keeps the bucket when a table in it could not be deleted', async () => {
    const calls = storage({
      'GET /iceberg/v1/lake/namespaces': { body: { namespaces: [['app']] } },
      'GET /iceberg/v1/lake/namespaces/app/tables': { body: { identifiers: [{ name: 't' }] } },
      'DELETE /iceberg/v1/lake/namespaces/app/tables/t?purgeRequested=true': {
        status: 500,
        body: { error: { message: 'No' } },
      },
    })
    await expect(deleteAnalyticsBucket('lake')).rejects.toThrow('No')
    expect(calls.at(-1)!.call).toContain('/tables/t')
  })

  it('writes names into the address so that they cannot change it', async () => {
    const calls = storage({
      'GET /iceberg/v1/..%2F..%2Fbucket/namespaces/a%2Fb/tables/c%3Fd': {
        body: { metadata: { 'last-updated-ms': 0 } },
      },
    })
    await getTable('../../bucket', 'a/b', 'c?d')
    expect(calls).toHaveLength(1)
  })

  it('writes column types as a person would', () => {
    expect(describeType('decimal(10, 2)')).toBe('decimal(10, 2)')
    expect(describeType({ type: 'list', element: 'string' })).toBe('list<string>')
    expect(
      describeType({
        type: 'struct',
        fields: [
          { name: 'a', type: 'int' },
          { name: 'b', type: { type: 'map', key: 'string', value: 'double' } },
        ],
      })
    ).toBe('struct<a: int, b: map<string, double>>')
  })

  const metadata = {
    'last-updated-ms': 1700000000000,
    'current-schema-id': 1,
    schemas: [
      { 'schema-id': 0, fields: [{ name: 'old', type: 'int' }] },
      { 'schema-id': 1, fields: [{ name: 'id', type: 'long', required: true }] },
    ],
    'default-spec-id': 0,
    'partition-specs': [{ 'spec-id': 0, fields: [{ name: 'id_bucket' }] }],
  }

  it('shows the current columns, and the size of the version that counts now', () => {
    const snapshot = (id: number, rows: string) => ({
      'snapshot-id': id,
      summary: { 'total-records': rows, 'total-files-size': '2048', 'total-data-files': '1' },
    })
    // Rolled back: the newest version is not the current one
    const table = summarizeTable('events', {
      ...metadata,
      'current-snapshot-id': 1,
      snapshots: [snapshot(1, '10'), snapshot(2, '99')],
    })
    expect(table).toEqual({
      name: 'events',
      columns: [{ name: 'id', type: 'long', required: true }],
      partitionedBy: ['id_bucket'],
      rows: 10,
      sizeBytes: 2048,
      files: 1,
      updatedAt: '2023-11-14T22:13:20.000Z',
      versions: 2,
    })
  })

  it('tells an empty table from one whose writer noted no totals', () => {
    const empty = summarizeTable('t', { ...metadata, 'current-snapshot-id': -1, snapshots: [] })
    expect(empty).toMatchObject({ rows: 0, sizeBytes: 0, versions: 0 })
    const unknown = summarizeTable('t', {
      ...metadata,
      'current-snapshot-id': 5,
      snapshots: [{ 'snapshot-id': 5, summary: { operation: 'append' } }],
    })
    expect(unknown).toMatchObject({ rows: null, sizeBytes: null, files: null, versions: 1 })
  })
})

describe('the routes', () => {
  const run = async (handler: ReturnType<typeof bucketRoute>, method: 'GET' | 'POST' | 'PUT') => {
    const { req, res } = createMocks({ method, query: { ref: 'default', id: 'lake' } })
    await handler(req as any, res as any)
    return { status: res._getStatusCode(), body: JSON.parse(res._getData()) }
  }

  it('says that Storage is too old when it does not know the address', async () => {
    storage({
      'POST /iceberg/bucket': {
        status: 404,
        body: { message: 'Route POST:/iceberg/bucket not found', error: 'Not Found' },
      },
    })
    const { status, body } = await run(
      bucketRoute({ POST: () => createAnalyticsBucket('lake') }),
      'POST'
    )
    expect(status).toBe(501)
    expect(body.message).toBe(BUCKETS_UNAVAILABLE)
  })

  it('passes on what Storage says, and never as a sign-in problem', async () => {
    storage({
      'POST /iceberg/bucket': { status: 409, body: { message: 'It exists already' } },
      'POST /vector/ListVectorBuckets': { status: 403, body: { message: 'Forbidden' } },
    })
    const taken = await run(bucketRoute({ POST: () => createAnalyticsBucket('lake') }), 'POST')
    expect(taken).toMatchObject({ status: 409, body: { message: 'It exists already' } })
    const refused = await run(bucketRoute({ GET: () => listVectorBuckets() }), 'GET')
    expect(refused.status).toBe(502)
  })

  it('says so when Storage does not answer', async () => {
    vi.stubGlobal('fetch', async () => {
      throw new TypeError('fetch failed')
    })
    const { status, body } = await run(bucketRoute({ GET: () => listVectorBuckets() }), 'GET')
    expect(status).toBe(502)
    expect(body.message).toMatch(/does not answer/)
  })

  it('refuses other methods and missing names', async () => {
    const handler = bucketRoute({ GET: async (req) => param(req, 'namespace') })
    expect((await run(handler, 'PUT')).status).toBe(405)
    expect((await run(handler, 'GET')).status).toBe(400)
  })
})
