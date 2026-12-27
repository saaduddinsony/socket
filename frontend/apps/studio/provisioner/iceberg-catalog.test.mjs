import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { http as mock, passthrough } from 'msw'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  applyUpdates,
  assignFreshIds,
  checkRequirements,
  createCatalog,
  createServer,
  idText,
  metadataPath,
  newLocation,
  newTableMetadata,
  parseJson,
  startInStorage,
  tableFolder,
  withPreviousFile,
} from './iceberg-catalog.mjs'
import { mswServer } from '../tests/lib/msw'

const BIG = '9010842787959093068'
const location = newLocation()
const uuid = '11111111-2222-4333-8444-555555555555'
const schema = {
  type: 'struct',
  fields: [
    { id: 10, name: 'id', type: 'long', required: true },
    {
      id: 11,
      name: 'tags',
      type: {
        type: 'list',
        'element-id': 12,
        element: 'string',
        'element-required': false,
      },
      required: false,
    },
    { id: 13, name: 'at', type: 'timestamptz', required: false },
  ],
  'identifier-field-ids': [10],
}
const table = (extra = {}) => newTableMetadata({ schema, ...extra }, { location, uuid, now: 1000 })
const snapshot = (id, sequence, parent) =>
  parseJson(
    `{"snapshot-id":${id},${parent ? `"parent-snapshot-id":${parent},` : ''}"sequence-number":${sequence},"timestamp-ms":${1000 + sequence},"manifest-list":"${location}/metadata/snap-${id}.avro","summary":{"operation":"append"},"schema-id":0}`
  )
const append = (id, sequence, parent) => [
  { action: 'add-snapshot', snapshot: snapshot(id, sequence, parent) },
  {
    action: 'set-snapshot-ref',
    'ref-name': 'main',
    type: 'branch',
    'snapshot-id': snapshot(id, sequence)['snapshot-id'],
  },
]
const apply = (metadata, updates) => applyUpdates(metadata, updates, { now: 2000 })

describe('64-bit numbers', () => {
  it('come out as they went in', () => {
    const text = `{"a":${BIG},"b":12,"c":-1,"d":1.5}`
    expect(JSON.stringify(parseJson(text))).toBe(text)
    expect(idText(parseJson(text).a)).toBe(BIG)
    expect(idText(parseJson(text).b)).toBe('12')
  })
})

describe('a new table', () => {
  it('gets fresh column IDs, one level at a time', () => {
    const { schema: fresh, lastColumnId } = assignFreshIds(schema)
    expect(fresh.fields.map((field) => field.id)).toEqual([1, 2, 3])
    expect(fresh.fields[1].type['element-id']).toBe(4)
    expect(fresh['identifier-field-ids']).toEqual([1])
    expect(lastColumnId).toBe(4)
  })

  it('points partitions and sort order at the fresh IDs', () => {
    const metadata = table({
      'partition-spec': {
        fields: [{ 'source-id': 13, name: 'day', transform: 'day' }],
      },
      'write-order': {
        fields: [
          {
            'source-id': 10,
            transform: 'identity',
            direction: 'asc',
            'null-order': 'nulls-first',
          },
        ],
      },
    })
    expect(metadata['partition-specs'][0].fields).toEqual([
      { 'source-id': 3, 'field-id': 1000, name: 'day', transform: 'day' },
    ])
    expect(metadata['last-partition-id']).toBe(1000)
    expect(metadata['default-sort-order-id']).toBe(1)
    expect(metadata['sort-orders'][0].fields[0]['source-id']).toBe(1)
  })

  it('refuses what it cannot keep a promise on', () => {
    expect(() => table({ properties: { 'format-version': '3' } })).toThrow(/version 2/)
    expect(() => table({ 'partition-spec': { fields: [{ 'source-id': 99 }] } })).toThrow(/99/)
    const twice = {
      type: 'struct',
      fields: [schema.fields[0], schema.fields[0]],
    }
    expect(() => assignFreshIds(twice)).toThrow(/twice/)
  })
})

describe('commits', () => {
  it('moves main and keeps the history', () => {
    const base = table()
    const first = apply(base, append(BIG, 1))
    expect(idText(first['current-snapshot-id'])).toBe(BIG)
    const second = apply(first, append('7', 2, BIG))
    expect(second['snapshot-log'].map((entry) => idText(entry['snapshot-id']))).toEqual([BIG, '7'])
    expect(second['last-sequence-number']).toBe(2)
    // The table it started from is not touched
    expect(base.snapshots).toEqual([])
  })

  it('counts only the last step of a commit with several as history', () => {
    const metadata = apply(table(), [...append('5', 1), ...append('6', 2, '5')])
    expect(metadata['snapshot-log'].map((entry) => idText(entry['snapshot-id']))).toEqual(['6'])
    expect(metadata.snapshots).toHaveLength(2)
  })

  it('refuses a snapshot that exists or is older than the last', () => {
    const metadata = apply(table(), append('5', 3))
    expect(() => apply(metadata, append('5', 4, '5'))).toThrow(/exists/)
    expect(() => apply(metadata, append('6', 3, '5'))).toThrow(/older/)
  })

  it('changes columns, reusing a schema it knows', () => {
    const fields = [
      ...table().schemas[0].fields,
      { id: 5, name: 'x', type: 'int', required: false },
    ]
    const add = [
      {
        action: 'add-schema',
        schema: { type: 'struct', fields },
        'last-column-id': 5,
      },
      { action: 'set-current-schema', 'schema-id': -1 },
    ]
    const changed = apply(table(), add)
    expect([changed['current-schema-id'], changed['last-column-id']]).toEqual([1, 5])
    expect(apply(changed, add).schemas).toHaveLength(2)
    expect(() => apply(changed, [{ action: 'remove-schemas', 'schema-ids': [1] }])).toThrow()
    expect(apply(changed, [{ action: 'remove-schemas', 'schema-ids': [0] }]).schemas).toHaveLength(
      1
    )
  })

  it('removes snapshots with the references and the history that need them', () => {
    let metadata = apply(table(), append('5', 1))
    metadata = apply(metadata, append('6', 2, '5'))
    metadata = apply(metadata, [
      {
        action: 'set-snapshot-ref',
        'ref-name': 'v1',
        type: 'tag',
        'snapshot-id': 5,
      },
      { action: 'remove-snapshots', 'snapshot-ids': [5] },
    ])
    expect(Object.keys(metadata.refs)).toEqual(['main'])
    expect(metadata.snapshots.map((item) => idText(item['snapshot-id']))).toEqual(['6'])
    expect(metadata['snapshot-log']).toHaveLength(1)
  })

  it('never lets a writer move the table or change what it is', () => {
    const elsewhere = 's3://files/other'
    expect(() => apply(table(), [{ action: 'set-location', location: elsewhere }])).toThrow()
    expect(apply(table(), [{ action: 'set-location', location: `${location}/` }]).location).toBe(
      location
    )
    expect(() => apply(table(), [{ action: 'assign-uuid', uuid: BIG }])).toThrow()
    expect(() =>
      apply(table(), [{ action: 'upgrade-format-version', 'format-version': 3 }])
    ).toThrow()
    expect(() => apply(table(), [{ action: 'made-up' }])).toThrow(/made-up/)
  })

  it('refuses a commit that was built on another state', () => {
    const metadata = apply(table(), append(BIG, 1))
    const at = (id) => ({
      type: 'assert-ref-snapshot-id',
      ref: 'main',
      'snapshot-id': id,
    })
    const { a } = parseJson(`{"a":${BIG}}`)
    expect(() => checkRequirements(metadata, [at(a)])).not.toThrow()
    // One off, which a plain JavaScript number would not notice
    const { b } = parseJson('{"b":9010842787959093069}')
    for (const wrong of [b, null, 5]) {
      expect(() => checkRequirements(metadata, [at(wrong)])).toThrow(/someone else/)
    }
    expect(() => checkRequirements(metadata, [{ type: 'assert-create' }])).toThrow(/exists/)
    expect(() => checkRequirements(metadata, [{ type: 'assert-table-uuid', uuid }])).not.toThrow()
    expect(() => checkRequirements(metadata, [{ type: 'unknown' }])).toThrow(/unknown/i)
  })

  it('keeps a limited list of earlier files', () => {
    const base = apply(table(), [
      {
        action: 'set-properties',
        updates: { 'write.metadata.previous-versions-max': '2' },
      },
    ])
    let metadata = base
    for (const file of ['a', 'b', 'c']) metadata = withPreviousFile(metadata, metadata, file, 1)
    expect(metadata['metadata-log'].map((entry) => entry['metadata-file'])).toEqual(['b', 'c'])
    expect(metadata['last-updated-ms']).toBe(1000)
  })
})

describe('files', () => {
  it('stay inside the folder of their table', () => {
    expect(tableFolder('/data', location)).toBe(`/data/${location.slice('s3://'.length)}`)
    for (const bad of [
      null,
      's3://warehouse--table-s3/../stub',
      `${location}/..`,
      's3://stub/files',
      `s3://warehouse--table-s3/${uuid}`,
    ]) {
      expect(() => tableFolder('/data', bad)).toThrow()
    }
    const good = `${location}/metadata/00001-${uuid}.metadata.json`
    expect(metadataPath('/data', location, good)).toContain('/metadata/00001-')
    expect(() => metadataPath('/data', newLocation(), good)).toThrow()
    expect(() => metadataPath('/data', location, `${location}/metadata/../../x`)).toThrow()
  })
})

describe('a commit against the database', () => {
  let root
  beforeEach(async () => (root = await fs.mkdtemp(path.join(os.tmpdir(), 'catalog-'))))
  afterEach(() => fs.rm(root, { recursive: true, force: true }))
  const files = async () =>
    (await fs.readdir(root, { recursive: true })).filter((name) => name.endsWith('.json'))

  // One row, as the real table would hold it
  const oneRow = (row, { lose = false, broken = false } = {}) => ({
    async query(sql, values) {
      if (sql.startsWith('select 1')) return { rows: [{}], rowCount: 1 }
      if (sql.startsWith('select')) return { rows: row.location ? [{ ...row }] : [], rowCount: 1 }
      if (sql.startsWith('insert')) {
        Object.assign(row, {
          location: values[3],
          table_uuid: values[4],
          metadata_location: values[5],
        })
        return { rows: [], rowCount: 1 }
      }
      if (sql.startsWith('update')) {
        if (broken) throw new Error('connection lost')
        if (lose || values[5] !== row.metadata_location) return { rows: [], rowCount: 0 }
        row.metadata_location = values[3]
        return { rows: [], rowCount: 1 }
      }
      throw new Error(sql)
    },
  })
  const commit = (catalog) =>
    catalog.commit('w', 'n', 't', {
      requirements: [],
      updates: append(BIG, 1),
    })

  it('writes a new file and leaves the old one', async () => {
    const row = {}
    const catalog = createCatalog({ db: oneRow(row), root })
    await catalog.createTable('w', 'n', { name: 't', schema })
    const first = row.metadata_location
    const answer = await commit(catalog)
    expect(answer['metadata-location']).toBe(row.metadata_location)
    expect(answer.metadata['metadata-log'][0]['metadata-file']).toBe(first)
    expect(await files()).toHaveLength(2)
    const loaded = await catalog.loadTable('w', 'n', 't')
    expect(idText(loaded.metadata['current-snapshot-id'])).toBe(BIG)
  })

  it('removes its file when another writer was first, and keeps it when it cannot know', async () => {
    const row = {}
    await createCatalog({ db: oneRow(row), root }).createTable('w', 'n', {
      name: 't',
      schema,
    })
    await expect(
      commit(createCatalog({ db: oneRow(row, { lose: true }), root }))
    ).rejects.toMatchObject({ status: 409, type: 'CommitFailedException' })
    expect(await files()).toHaveLength(1)
    await expect(
      commit(createCatalog({ db: oneRow(row, { broken: true }), root }))
    ).rejects.toMatchObject({
      status: 500,
      type: 'CommitStateUnknownException',
    })
    expect(await files()).toHaveLength(2)
  })

  it('shows a staged table to nobody until it is committed', async () => {
    const row = {}
    const catalog = createCatalog({ db: oneRow(row), root })
    const staged = await catalog.createTable('w', 'n', {
      name: 't',
      schema,
      'stage-create': true,
    })
    expect(staged['metadata-location']).toBeUndefined()
    expect(await files()).toHaveLength(0)
    await expect(catalog.loadTable('w', 'n', 't')).rejects.toMatchObject({
      status: 404,
    })
    await expect(commit(catalog)).rejects.toMatchObject({ status: 404 })
  })
})

describe('the server', () => {
  it('answers nobody without its secret', async () => {
    const catalog = {
      prepare: async () => {},
      listNamespaces: async () => ({ namespaces: [] }),
    }
    const server = createServer({ catalog, token: 'secret-of-this-run' })
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const url = `http://127.0.0.1:${server.address().port}/v1/socket/namespaces`
    mswServer.use(mock.get(url, () => passthrough()))
    const get = async (Authorization) => {
      const response = await fetch(url, { headers: Authorization ? { Authorization } : {} })
      return [response.status, await response.json()]
    }
    try {
      expect((await get())[0]).toBe(401)
      expect((await get('Bearer wrong'))[0]).toBe(401)
      expect(await get('Bearer secret-of-this-run')).toEqual([200, { namespaces: [] }])
    } finally {
      server.close()
    }
  })

  it('stays off, and says so to Storage, where files are not kept on this server', async () => {
    const env = { ICEBERG_ENABLED: 'true', STORAGE_BACKEND: 's3' }
    expect(await startInStorage(env)).toBeNull()
    expect(env.ICEBERG_ENABLED).toBe('false')
    expect(await startInStorage({})).toBeNull()
  })
})
