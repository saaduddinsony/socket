// The Iceberg catalog behind analytics buckets.
//
// Storage serves analytics buckets to clients (names, limits, who may call) and keeps the
// data files, but it needs a catalog that remembers which metadata file of a table is the
// current one and applies commits to it. Supabase uses a cloud service for that. This is
// Socket's own: the part of the Apache Iceberg REST catalog API that Storage calls.
//
// It is loaded into the Storage process itself (`node --import`), so it needs no container
// of its own, and it answers on the loopback address only: nothing outside that one container
// can reach it, a project's SQL included. It holds no database connection while it is idle.
//
// - Table metadata files are written next to the data, in Storage's own volume.
// - Which file is the current one is a row in the project's database (schema
//   storage_catalog), so a commit is atomic and a database backup covers it.
// - Metadata files are never removed by a commit. Only dropping a table with purge, or
//   deleting its bucket, removes its folder.
//
// Written from the public specification: https://iceberg.apache.org/spec/ and
// https://github.com/apache/iceberg/blob/main/open-api/rest-catalog-open-api.yaml

import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import http from 'node:http'
import { createRequire } from 'node:module'
import path from 'node:path'

/** The folder in Storage's volume, and the bucket name clients see in table locations. */
export const DATA_BUCKET = 'warehouse--table-s3'
export const CATALOG_SCHEMA = 'storage_catalog'
const FORMAT_VERSION = 2
const MAX_BODY = 32 * 1024 * 1024

export class CatalogError extends Error {
  constructor(status, type, message) {
    super(message)
    this.status = status
    this.type = type
  }
}
const badRequest = (message) => new CatalogError(400, 'BadRequestException', message)
const conflict = (message) => new CatalogError(409, 'CommitFailedException', message)
const noTable = (name) =>
  new CatalogError(404, 'NoSuchTableException', `Table ${name} was not found`)

// ---------------------------------------------------------------------------------------
// JSON that keeps 64-bit numbers. Snapshot IDs are random 64-bit integers, larger than a
// JavaScript number holds exactly, so those stay in their original text.

export function parseJson(text) {
  return JSON.parse(text, (_key, value, context) =>
    typeof value === 'number' && Number.isInteger(value) && !Number.isSafeInteger(value)
      ? JSON.rawJSON(context.source)
      : value
  )
}

/** A number or a kept 64-bit number as text, for comparing and for use as a key. */
export const idText = (value) =>
  value === null || value === undefined
    ? null
    : JSON.isRawJSON(value)
      ? value.rawJSON
      : String(value)

const sameId = (a, b) => idText(a) === idText(b)
const NO_SNAPSHOT = -1

// ---------------------------------------------------------------------------------------
// Table metadata: pure functions

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value)

function mapTypeIds(type, next, ids) {
  if (typeof type === 'string') return type
  if (!isObject(type)) throw badRequest('A column has no valid type')
  const take = (old) => {
    const id = next()
    if (!Number.isInteger(old)) throw badRequest('A column has no ID')
    if (ids.has(old)) throw badRequest(`Column ID ${old} is used twice`)
    ids.set(old, id)
    return id
  }
  if (type.type === 'struct') {
    if (!Array.isArray(type.fields)) throw badRequest('A struct has no fields')
    // Every field of one level first, then what is inside them, as Iceberg's own catalogs do
    const fields = type.fields.map((field) => ({
      ...field,
      id: take(field.id),
    }))
    return {
      ...type,
      fields: fields.map((f) => ({
        ...f,
        type: mapTypeIds(f.type, next, ids),
      })),
    }
  }
  if (type.type === 'list') {
    const elementId = take(type['element-id'])
    return {
      ...type,
      'element-id': elementId,
      element: mapTypeIds(type.element, next, ids),
    }
  }
  if (type.type === 'map') {
    const keyId = take(type['key-id'])
    const valueId = take(type['value-id'])
    return {
      ...type,
      'key-id': keyId,
      'value-id': valueId,
      key: mapTypeIds(type.key, next, ids),
      value: mapTypeIds(type.value, next, ids),
    }
  }
  throw badRequest(`Unknown column type ${String(type.type)}`)
}

/** Gives every column of a new table a fresh ID, starting at 1. */
export function assignFreshIds(schema) {
  if (!isObject(schema) || schema.type !== 'struct') throw badRequest('The table has no schema')
  let last = 0
  const ids = new Map()
  const fresh = mapTypeIds(schema, () => ++last, ids)
  const names = new Set()
  for (const field of fresh.fields) {
    if (typeof field.name !== 'string' || !field.name) throw badRequest('A column has no name')
    if (names.has(field.name)) throw badRequest(`Column ${field.name} is listed twice`)
    names.add(field.name)
  }
  const identifiers = (schema['identifier-field-ids'] ?? []).map((id) => {
    if (!ids.has(id)) throw badRequest(`There is no column with ID ${id}`)
    return ids.get(id)
  })
  return {
    schema: {
      ...fresh,
      'schema-id': 0,
      ...(identifiers.length ? { 'identifier-field-ids': identifiers } : {}),
    },
    ids,
    lastColumnId: last,
  }
}

function columnIds(type, found = new Set()) {
  if (!isObject(type)) return found
  for (const field of type.fields ?? []) {
    found.add(field.id)
    columnIds(field.type, found)
  }
  for (const key of ['element-id', 'key-id', 'value-id']) if (key in type) found.add(type[key])
  for (const key of ['element', 'key', 'value']) if (key in type) columnIds(type[key], found)
  return found
}

function assertProperties(properties) {
  if (!isObject(properties) || Object.values(properties).some((v) => typeof v !== 'string')) {
    throw badRequest('Table properties must be text')
  }
  const { 'format-version': version, ...rest } = properties
  if (version !== undefined && Number(version) !== FORMAT_VERSION) {
    throw badRequest(`Only Iceberg table format version ${FORMAT_VERSION} is supported here`)
  }
  return rest
}

const emptyMetadata = (location, uuid) => ({
  'format-version': FORMAT_VERSION,
  'table-uuid': uuid,
  location,
  'last-sequence-number': 0,
  'last-updated-ms': 0,
  'last-column-id': 0,
  'current-schema-id': -1,
  schemas: [],
  'default-spec-id': -1,
  'partition-specs': [],
  'last-partition-id': 999,
  'default-sort-order-id': -1,
  'sort-orders': [],
  properties: {},
  'current-snapshot-id': NO_SNAPSHOT,
  refs: {},
  snapshots: [],
  statistics: [],
  'partition-statistics': [],
  'snapshot-log': [],
  'metadata-log': [],
})

/** The metadata of a new table, from a create request. */
export function newTableMetadata(request, { location, uuid, now }) {
  const { schema, ids, lastColumnId } = assignFreshIds(request.schema)
  const source = (field) => {
    if (!ids.has(field?.['source-id'])) {
      throw badRequest(`There is no column with ID ${field?.['source-id']}`)
    }
    return ids.get(field['source-id'])
  }
  const spec = request['partition-spec'] ?? request.spec
  let partitionId = 999
  const specFields = (spec?.fields ?? []).map((field) => ({
    ...field,
    'source-id': source(field),
    'field-id': ++partitionId,
  }))
  const orderFields = (request['write-order']?.fields ?? []).map((field) => ({
    ...field,
    'source-id': source(field),
  }))
  const orderId = orderFields.length ? 1 : 0
  return {
    ...emptyMetadata(location, uuid),
    'last-updated-ms': now,
    'last-column-id': lastColumnId,
    'current-schema-id': 0,
    schemas: [schema],
    'default-spec-id': 0,
    'partition-specs': [{ 'spec-id': 0, fields: specFields }],
    'last-partition-id': partitionId,
    'default-sort-order-id': orderId,
    'sort-orders': [{ 'order-id': orderId, fields: orderFields }],
    properties: assertProperties(request.properties ?? {}),
  }
}

/** Throws when the table is not in the state the writer built its commit on. */
export function checkRequirements(metadata, requirements = []) {
  const expect = (ok, message) => {
    if (!ok) throw conflict(`The table was changed by someone else: ${message}`)
  }
  for (const requirement of requirements) {
    switch (requirement?.type) {
      case 'assert-create':
        if (metadata) throw conflict('The table already exists')
        continue
      case 'assert-table-uuid':
        expect(
          metadata && String(requirement.uuid).toLowerCase() === metadata['table-uuid'],
          'it is another table with the same name'
        )
        continue
      case 'assert-ref-snapshot-id': {
        const ref = metadata?.refs?.[requirement.ref]
        const wanted = idText(requirement['snapshot-id'])
        expect(
          idText(ref?.['snapshot-id']) === wanted,
          `${requirement.ref} is not at the expected snapshot`
        )
        continue
      }
      case 'assert-last-assigned-field-id':
        expect(
          !metadata || metadata['last-column-id'] === requirement['last-assigned-field-id'],
          'its columns changed'
        )
        continue
      case 'assert-current-schema-id':
        expect(
          metadata?.['current-schema-id'] === requirement['current-schema-id'],
          'its columns changed'
        )
        continue
      case 'assert-last-assigned-partition-id':
        expect(
          !metadata || metadata['last-partition-id'] === requirement['last-assigned-partition-id'],
          'its partitions changed'
        )
        continue
      case 'assert-default-spec-id':
        expect(
          metadata?.['default-spec-id'] === requirement['default-spec-id'],
          'its partitions changed'
        )
        continue
      case 'assert-default-sort-order-id':
        expect(
          metadata?.['default-sort-order-id'] === requirement['default-sort-order-id'],
          'its sort order changed'
        )
        continue
      default:
        throw badRequest(`Unknown requirement ${String(requirement?.type)}`)
    }
  }
}

const nextId = (items, key, first) =>
  items.reduce((highest, item) => Math.max(highest, item[key] + 1), first)

const equal = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b))
function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys)
  if (!isObject(value) || JSON.isRawJSON(value)) return value
  return Object.fromEntries(
    Object.keys(value)
      .sort()
      .map((key) => [key, sortKeys(value[key])])
  )
}

/**
 * Applies a commit's updates to a table's metadata and returns the new metadata. The input
 * is not changed.
 * @param base The current metadata, or the empty metadata of a table being created
 */
export function applyUpdates(base, updates, { now }) {
  if (!Array.isArray(updates)) throw badRequest('updates must be a list')
  const meta = structuredCloneJson(base)
  let lastSchema = null
  let lastSpec = null
  let lastOrder = null
  const added = new Map()
  // What main pointed at along the way in this one commit. Only the last counts as history.
  const passing = new Set()

  const list = (value, name) => {
    if (!Array.isArray(value)) throw badRequest(`${name} must be a list`)
    return value
  }
  const chosen = (id, last, items, key, what) => {
    const wanted = id === -1 ? last : id
    if (wanted === null || !items.some((item) => item[key] === wanted)) {
      throw badRequest(`There is no ${what} with ID ${id}`)
    }
    return wanted
  }
  const snapshotById = (id) => meta.snapshots.find((item) => sameId(item['snapshot-id'], id))

  for (const update of updates) {
    switch (update?.action) {
      case 'assign-uuid':
        if (String(update.uuid).toLowerCase() !== meta['table-uuid']) {
          throw badRequest('The ID of a table cannot be changed')
        }
        break
      case 'upgrade-format-version':
        if (update['format-version'] !== FORMAT_VERSION) {
          throw badRequest(`Only Iceberg table format version ${FORMAT_VERSION} is supported here`)
        }
        break
      case 'add-schema': {
        const schema = update.schema
        if (!isObject(schema) || schema.type !== 'struct' || !Array.isArray(schema.fields)) {
          throw badRequest('add-schema has no schema')
        }
        const { 'schema-id': _id, ...content } = schema
        const known = meta.schemas.find(({ 'schema-id': _, ...other }) => equal(other, content))
        lastSchema = known ? known['schema-id'] : nextId(meta.schemas, 'schema-id', 0)
        if (!known) meta.schemas.push({ ...content, 'schema-id': lastSchema })
        meta['last-column-id'] = Math.max(
          meta['last-column-id'],
          Number(update['last-column-id'] ?? 0),
          ...columnIds(schema)
        )
        break
      }
      case 'set-current-schema':
        meta['current-schema-id'] = chosen(
          update['schema-id'],
          lastSchema,
          meta.schemas,
          'schema-id',
          'schema'
        )
        break
      case 'remove-schemas': {
        const ids = list(update['schema-ids'], 'schema-ids')
        if (ids.includes(meta['current-schema-id'])) {
          throw badRequest('The current schema cannot be removed')
        }
        meta.schemas = meta.schemas.filter((item) => !ids.includes(item['schema-id']))
        break
      }
      case 'add-spec': {
        const columns = new Set(meta.schemas.flatMap((schema) => [...columnIds(schema)]))
        let partitionId = meta['last-partition-id']
        const fields = list(update.spec?.fields, 'spec.fields').map((field) => {
          if (!columns.has(field['source-id'])) {
            throw badRequest(`There is no column with ID ${field['source-id']}`)
          }
          return { ...field, 'field-id': field['field-id'] ?? ++partitionId }
        })
        const known = meta['partition-specs'].find((spec) => equal(spec.fields, fields))
        lastSpec = known ? known['spec-id'] : nextId(meta['partition-specs'], 'spec-id', 0)
        if (!known) meta['partition-specs'].push({ 'spec-id': lastSpec, fields })
        meta['last-partition-id'] = Math.max(partitionId, ...fields.map((f) => f['field-id']))
        break
      }
      case 'set-default-spec':
        meta['default-spec-id'] = chosen(
          update['spec-id'],
          lastSpec,
          meta['partition-specs'],
          'spec-id',
          'partition spec'
        )
        break
      case 'remove-partition-specs': {
        const ids = list(update['spec-ids'], 'spec-ids')
        if (ids.includes(meta['default-spec-id'])) {
          throw badRequest('The current partition spec cannot be removed')
        }
        meta['partition-specs'] = meta['partition-specs'].filter(
          (item) => !ids.includes(item['spec-id'])
        )
        break
      }
      case 'add-sort-order': {
        const fields = list(update['sort-order']?.fields, 'sort-order.fields')
        const known = meta['sort-orders'].find((order) => equal(order.fields, fields))
        lastOrder = known
          ? known['order-id']
          : fields.length
            ? nextId(meta['sort-orders'], 'order-id', 1)
            : 0
        if (!known) meta['sort-orders'].push({ 'order-id': lastOrder, fields })
        break
      }
      case 'set-default-sort-order':
        meta['default-sort-order-id'] = chosen(
          update['sort-order-id'],
          lastOrder,
          meta['sort-orders'],
          'order-id',
          'sort order'
        )
        break
      case 'add-snapshot': {
        const snapshot = update.snapshot
        const id = idText(snapshot?.['snapshot-id'])
        if (!id || !/^\d+$/.test(id) || typeof snapshot['manifest-list'] !== 'string') {
          throw badRequest('add-snapshot has no valid snapshot')
        }
        if (snapshotById(id)) throw badRequest(`Snapshot ${id} already exists`)
        const sequence = snapshot['sequence-number']
        if (!Number.isSafeInteger(sequence) || !Number.isSafeInteger(snapshot['timestamp-ms'])) {
          throw badRequest('add-snapshot has no valid sequence number or time')
        }
        if (sequence <= meta['last-sequence-number'] && idText(snapshot['parent-snapshot-id'])) {
          throw badRequest('The snapshot is older than the last one of this table')
        }
        meta.snapshots.push(snapshot)
        meta['last-sequence-number'] = Math.max(meta['last-sequence-number'], sequence)
        added.set(id, snapshot['timestamp-ms'])
        break
      }
      case 'set-snapshot-ref': {
        const { action: _action, 'ref-name': name, ...ref } = update
        if (typeof name !== 'string' || !name || name === '__proto__') {
          throw badRequest('A reference has no valid name')
        }
        if (!['branch', 'tag'].includes(ref.type) || (name === 'main' && ref.type !== 'branch')) {
          throw badRequest('A reference must be a branch or a tag, and main must be a branch')
        }
        const id = idText(ref['snapshot-id'])
        if (!snapshotById(id)) throw badRequest(`There is no snapshot ${id}`)
        if (meta.refs[name] && equal(meta.refs[name], ref)) break
        const moved = !sameId(meta.refs[name]?.['snapshot-id'], ref['snapshot-id'])
        meta.refs[name] = ref
        if (name === 'main' && moved) {
          const previous = idText(meta['current-snapshot-id'])
          if (added.has(previous)) passing.add(previous)
          meta['current-snapshot-id'] = ref['snapshot-id']
          meta['snapshot-log'].push({
            'timestamp-ms': added.get(id) ?? now,
            'snapshot-id': ref['snapshot-id'],
          })
        }
        break
      }
      case 'remove-snapshot-ref':
        delete meta.refs[update['ref-name']]
        if (update['ref-name'] === 'main') {
          meta['current-snapshot-id'] = NO_SNAPSHOT
          meta['snapshot-log'] = []
        }
        break
      case 'remove-snapshots': {
        const ids = new Set(list(update['snapshot-ids'], 'snapshot-ids').map(idText))
        const keep = (item) => !ids.has(idText(item['snapshot-id']))
        meta.snapshots = meta.snapshots.filter(keep)
        meta.statistics = meta.statistics.filter(keep)
        meta['partition-statistics'] = meta['partition-statistics'].filter(keep)
        for (const [name, ref] of Object.entries(meta.refs)) if (!keep(ref)) delete meta.refs[name]
        if (!meta.refs.main) meta['current-snapshot-id'] = NO_SNAPSHOT
        // History after a gap would tell the wrong story, so it starts over there
        meta['snapshot-log'] = meta['snapshot-log'].reduce(
          (log, entry) => (snapshotById(entry['snapshot-id']) ? [...log, entry] : []),
          []
        )
        break
      }
      case 'set-location':
        // Storage decides where a table's files are and lets a writer reach only that place
        if (String(update.location).replace(/\/+$/, '') !== meta.location) {
          throw badRequest('The location of a table is chosen by the bucket and cannot be changed')
        }
        break
      case 'set-properties':
        Object.assign(meta.properties, assertProperties(update.updates ?? {}))
        break
      case 'remove-properties':
        for (const key of list(update.removals, 'removals')) delete meta.properties[key]
        break
      case 'set-statistics':
      case 'set-partition-statistics': {
        const key = update.action === 'set-statistics' ? 'statistics' : 'partition-statistics'
        const file = update[key]
        const id = file?.['snapshot-id']
        if (!snapshotById(id)) throw badRequest(`There is no snapshot ${idText(id)}`)
        meta[key] = [...meta[key].filter((item) => !sameId(item['snapshot-id'], id)), file]
        break
      }
      case 'remove-statistics':
      case 'remove-partition-statistics': {
        const key = update.action === 'remove-statistics' ? 'statistics' : 'partition-statistics'
        meta[key] = meta[key].filter((item) => !sameId(item['snapshot-id'], update['snapshot-id']))
        break
      }
      default:
        throw badRequest(`This catalog does not support the update ${String(update?.action)}`)
    }
  }

  meta['snapshot-log'] = meta['snapshot-log'].filter(
    (entry) =>
      !passing.has(idText(entry['snapshot-id'])) ||
      sameId(entry['snapshot-id'], meta['current-snapshot-id'])
  )
  for (const [key, items, field] of [
    ['current-schema-id', 'schemas', 'schema-id'],
    ['default-spec-id', 'partition-specs', 'spec-id'],
    ['default-sort-order-id', 'sort-orders', 'order-id'],
  ]) {
    if (!meta[items].some((item) => item[field] === meta[key])) {
      throw badRequest(`The table has no ${key.replace(/-id$/, '').replaceAll('-', ' ')}`)
    }
  }
  return meta
}

const structuredCloneJson = (value) => parseJson(JSON.stringify(value))

const PREVIOUS_FILES = 'write.metadata.previous-versions-max'

/** Notes the file being replaced in the table's own history, which has a limit. */
export function withPreviousFile(next, base, previousFile, now) {
  const limit = Math.max(1, Number.parseInt(next.properties[PREVIOUS_FILES] ?? '', 10) || 100)
  const log = previousFile
    ? [
        ...base['metadata-log'],
        {
          'metadata-file': previousFile,
          'timestamp-ms': base['last-updated-ms'],
        },
      ]
    : []
  return {
    ...next,
    // Never earlier than before, also when the server's clock was set back
    'last-updated-ms': Math.max(now, base['last-updated-ms']),
    'metadata-log': log.slice(-limit),
  }
}

// ---------------------------------------------------------------------------------------
// Files. Every path is built from a location this catalog made up itself.

const ID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const LOCATION = new RegExp(`^s3://${DATA_BUCKET}/(${ID}/${ID})$`)
const METADATA_FILE = new RegExp(
  `^s3://${DATA_BUCKET}/(${ID}/${ID})/(metadata/\\d{5,}-${ID}\\.metadata\\.json)$`
)

/** A new place for a table: two folders, as Storage finds a table by the first two. */
export const newLocation = () => `s3://${DATA_BUCKET}/${crypto.randomUUID()}/${crypto.randomUUID()}`

export function tableFolder(root, location) {
  const match = LOCATION.exec(location ?? '')
  // The rows are in the project's own database, where its owner can change them
  if (!match) throw new CatalogError(500, 'InternalServerError', 'The table has no valid location')
  return path.join(root, DATA_BUCKET, match[1])
}

export function metadataPath(root, location, file) {
  const match = METADATA_FILE.exec(file ?? '')
  if (!match || `s3://${DATA_BUCKET}/${match[1]}` !== location) {
    throw new CatalogError(500, 'InternalServerError', 'The table has no valid metadata file')
  }
  return path.join(tableFolder(root, location), match[2])
}

const fileNumber = (file) => Number(/\/(\d+)-[^/]+$/.exec(file ?? '')?.[1] ?? -1)

async function writeMetadata(root, location, previousFile, metadata) {
  const number = String(fileNumber(previousFile) + 1).padStart(5, '0')
  const file = `${location}/metadata/${number}-${crypto.randomUUID()}.metadata.json`
  const target = metadataPath(root, location, file)
  await fs.mkdir(path.dirname(target), { recursive: true })
  const partial = `${target}.partial`
  const handle = await fs.open(partial, 'wx')
  try {
    await handle.writeFile(JSON.stringify(metadata))
    await handle.sync()
  } finally {
    await handle.close()
  }
  await fs.rename(partial, target)
  return file
}

// ---------------------------------------------------------------------------------------
// The catalog

const TABLES_SQL = `
create table if not exists ${CATALOG_SCHEMA}.namespaces (
  warehouse text not null,
  name text not null,
  created_at timestamptz not null default now(),
  primary key (warehouse, name)
);
create table if not exists ${CATALOG_SCHEMA}.tables (
  warehouse text not null,
  namespace text not null,
  name text not null,
  location text not null,
  table_uuid uuid not null,
  metadata_location text,
  updated_at timestamptz not null default now(),
  primary key (warehouse, namespace, name),
  foreign key (warehouse, namespace) references ${CATALOG_SCHEMA}.namespaces (warehouse, name)
);`

/**
 * @param {{query: (sql: string, values?: unknown[]) => Promise<{rows: any[], rowCount: number}>}} db
 * @param {string} root  Storage's folder
 */
export function createCatalog({ db, root, now = Date.now }) {
  let ready = null
  const prepare = () => {
    ready ??= db.query(TABLES_SQL).catch((error) => {
      ready = null
      throw error
    })
    return ready
  }
  const T = `${CATALOG_SCHEMA}.tables`
  const N = `${CATALOG_SCHEMA}.namespaces`
  const WHERE = 'where warehouse = $1 and namespace = $2 and name = $3'

  const assertNamespace = async (warehouse, namespace) => {
    const { rowCount } = await db.query(`select 1 from ${N} where warehouse = $1 and name = $2`, [
      warehouse,
      namespace,
    ])
    if (!rowCount) {
      throw new CatalogError(
        404,
        'NoSuchNamespaceException',
        `Namespace ${namespace} was not found`
      )
    }
  }
  const findRow = async (key) =>
    (await db.query(`select location, table_uuid, metadata_location from ${T} ${WHERE}`, key))
      .rows[0]
  const read = async (row) =>
    parseJson(await fs.readFile(metadataPath(root, row.location, row.metadata_location), 'utf8'))
  const removeFile = (row, file) =>
    fs.rm(metadataPath(root, row.location, file), { force: true }).catch(() => {})
  const answer = (metadata, file) => ({
    ...(file ? { 'metadata-location': file } : {}),
    metadata,
    config: {},
  })

  return {
    prepare,

    async listNamespaces(warehouse) {
      const { rows } = await db.query(`select name from ${N} where warehouse = $1 order by name`, [
        warehouse,
      ])
      return { namespaces: rows.map((row) => [row.name]) }
    },

    async createNamespace(warehouse, body) {
      const name = body?.namespace
      if (!Array.isArray(name) || name.length !== 1 || typeof name[0] !== 'string' || !name[0]) {
        throw badRequest('A namespace has one name')
      }
      const { rowCount } = await db.query(
        `insert into ${N} (warehouse, name) values ($1, $2) on conflict do nothing`,
        [warehouse, name[0]]
      )
      if (!rowCount) {
        throw new CatalogError(409, 'AlreadyExistsException', `Namespace ${name[0]} already exists`)
      }
      return { namespace: name, properties: {} }
    },

    async loadNamespace(warehouse, namespace) {
      await assertNamespace(warehouse, namespace)
      return { namespace: [namespace], properties: {} }
    },

    async dropNamespace(warehouse, namespace) {
      await assertNamespace(warehouse, namespace)
      const { rowCount } = await db.query(
        `delete from ${N} n where warehouse = $1 and name = $2
         and not exists (select 1 from ${T} t where t.warehouse = n.warehouse and t.namespace = n.name)`,
        [warehouse, namespace]
      )
      if (!rowCount) {
        throw new CatalogError(
          409,
          'NamespaceNotEmptyException',
          `Namespace ${namespace} has tables`
        )
      }
    },

    async listTables(warehouse, namespace, pageSize) {
      await assertNamespace(warehouse, namespace)
      const limit = Number.isInteger(pageSize) && pageSize > 0 ? pageSize : null
      const { rows } = await db.query(
        `select name from ${T} where warehouse = $1 and namespace = $2 order by name limit $3`,
        [warehouse, namespace, limit]
      )
      return {
        identifiers: rows.map((row) => ({
          namespace: [namespace],
          name: row.name,
        })),
      }
    },

    async createTable(warehouse, namespace, body) {
      const name = body?.name
      if (typeof name !== 'string' || !name) throw badRequest('The table has no name')
      await assertNamespace(warehouse, namespace)
      const location = newLocation()
      const uuid = crypto.randomUUID()
      const metadata = newTableMetadata(body, { location, uuid, now: now() })
      const staged = body['stage-create'] === true
      const file = staged ? null : await writeMetadata(root, location, null, metadata)
      // A table that was announced and never committed gives way to a new one
      const { rowCount } = await db
        .query(
          `insert into ${T} as t (warehouse, namespace, name, location, table_uuid, metadata_location)
           values ($1, $2, $3, $4, $5, $6)
           on conflict (warehouse, namespace, name) do update
             set location = excluded.location, table_uuid = excluded.table_uuid,
                 metadata_location = excluded.metadata_location, updated_at = now()
             where t.metadata_location is null`,
          [warehouse, namespace, name, location, uuid, file]
        )
        .catch(async (error) => {
          await fs.rm(tableFolder(root, location), {
            recursive: true,
            force: true,
          })
          throw error
        })
      if (!rowCount) {
        await fs.rm(tableFolder(root, location), {
          recursive: true,
          force: true,
        })
        throw new CatalogError(409, 'AlreadyExistsException', `Table ${name} already exists`)
      }
      return answer(metadata, file)
    },

    async loadTable(warehouse, namespace, name) {
      const row = await findRow([warehouse, namespace, name])
      if (!row?.metadata_location) throw noTable(name)
      return answer(await read(row), row.metadata_location)
    },

    async commit(warehouse, namespace, name, body) {
      const key = [warehouse, namespace, name]
      const row = await findRow(key)
      if (!row) throw noTable(name)
      const creating = !row.metadata_location
      if (creating && !body?.requirements?.some((item) => item?.type === 'assert-create')) {
        throw noTable(name)
      }
      const current = creating ? null : await read(row)
      checkRequirements(current, body?.requirements)
      const base = current ?? emptyMetadata(row.location, row.table_uuid)
      const time = now()
      const changed = applyUpdates(base, body?.updates, { now: time })
      if (!creating && equal(changed, base)) return answer(current, row.metadata_location)

      const next = withPreviousFile(changed, base, row.metadata_location, time)
      const file = await writeMetadata(root, row.location, row.metadata_location, next)
      let done
      try {
        done = await db.query(
          `update ${T} set metadata_location = $4, updated_at = now() ${WHERE}
           and table_uuid = $5 and metadata_location is not distinct from $6`,
          [...key, file, row.table_uuid, row.metadata_location]
        )
      } catch (error) {
        // The answer may have been lost after the commit: keep the file, so that a table
        // never points at one that is gone
        throw new CatalogError(500, 'CommitStateUnknownException', error.message)
      }
      if (!done.rowCount) {
        await removeFile(row, file)
        throw conflict('The table was changed by someone else at the same moment')
      }
      return answer(next, file)
    },

    async dropTable(warehouse, namespace, name, purge) {
      const { rows } = await db.query(`delete from ${T} ${WHERE} returning location`, [
        warehouse,
        namespace,
        name,
      ])
      if (!rows[0]) throw noTable(name)
      if (!purge) return
      const folder = tableFolder(root, rows[0].location)
      await fs.rm(folder, { recursive: true, force: true })
      // Its parent holds this one table. rmdir only ever removes an empty folder.
      await fs.rmdir(path.dirname(folder)).catch(() => {})
    },

    /**
     * Removes the tables of buckets that were deleted. Storage only marks such a bucket as
     * deleted and leaves the rest to a job queue, which is not always switched on. A bucket
     * is left alone for an hour first, so this never works on the same one as the queue.
     * @returns {Promise<number>} how many buckets were cleared away
     */
    async clearDeletedBuckets(olderThan = '1 hour') {
      const { rows } = await db.query(
        `select id from storage.buckets_analytics
         where deleted_at < now() - $1::interval order by deleted_at limit 100`,
        [olderThan]
      )
      if (!rows.length) return 0
      await prepare()
      for (const { id } of rows) {
        const found = await db.query(
          `select t.warehouse, t.namespace, t.name from ${T} t
           join storage.iceberg_tables s on s.location = t.location where s.catalog_id = $1`,
          [id]
        )
        for (const table of found.rows) {
          await this.dropTable(table.warehouse, table.namespace, table.name, true)
          await db.query(
            `delete from ${N} n where warehouse = $1 and name = $2
             and not exists (select 1 from ${T} t where t.warehouse = n.warehouse and t.namespace = n.name)`,
            [table.warehouse, table.namespace]
          )
        }
        await db.query('delete from storage.iceberg_tables where catalog_id = $1', [id])
        await db.query('delete from storage.iceberg_namespaces where catalog_id = $1', [id])
        await db.query(
          'delete from storage.buckets_analytics where id = $1 and deleted_at is not null',
          [id]
        )
      }
      return rows.length
    },
  }
}

// ---------------------------------------------------------------------------------------
// HTTP, on the loopback address

function readBody(request) {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks = []
    request.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY) {
        reject(new CatalogError(413, 'BadRequestException', 'The request is too large'))
        request.destroy()
      } else chunks.push(chunk)
    })
    request.on('error', reject)
    request.on('end', () => {
      try {
        resolve(chunks.length ? parseJson(Buffer.concat(chunks).toString('utf8')) : {})
      } catch {
        reject(badRequest('The request is not valid JSON'))
      }
    })
  })
}

export async function route(catalog, request) {
  const url = new URL(request.url, 'http://catalog')
  let parts
  try {
    parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent)
  } catch {
    throw badRequest('The address is not valid')
  }
  const [version, warehouse, namespaces, namespace, tables, table, ...rest] = parts
  // HEAD asks the same question as GET, and Node leaves out the answer's text itself
  const method = request.method === 'HEAD' ? 'GET' : request.method
  if (version === 'v1' && warehouse === 'config' && !namespaces) {
    return [200, { defaults: {}, overrides: {} }]
  }
  if (version !== 'v1' || namespaces !== 'namespaces' || rest.length) {
    throw new CatalogError(404, 'NoSuchNamespaceException', 'Not found')
  }
  await catalog.prepare()

  if (!namespace) {
    if (method === 'GET') return [200, await catalog.listNamespaces(warehouse)]
    if (method === 'POST')
      return [200, await catalog.createNamespace(warehouse, await readBody(request))]
  } else if (!tables) {
    if (method === 'GET') return [200, await catalog.loadNamespace(warehouse, namespace)]
    if (method === 'DELETE') return [204, await catalog.dropNamespace(warehouse, namespace)]
  } else if (tables === 'tables' && !table) {
    if (method === 'GET') {
      const pageSize = Number(url.searchParams.get('pageSize') ?? NaN)
      return [200, await catalog.listTables(warehouse, namespace, pageSize)]
    }
    if (method === 'POST')
      return [200, await catalog.createTable(warehouse, namespace, await readBody(request))]
  } else if (tables === 'tables') {
    if (method === 'GET') return [200, await catalog.loadTable(warehouse, namespace, table)]
    if (method === 'POST')
      return [200, await catalog.commit(warehouse, namespace, table, await readBody(request))]
    if (method === 'DELETE') {
      const purge = url.searchParams.get('purgeRequested') === 'true'
      return [204, await catalog.dropTable(warehouse, namespace, table, purge)]
    }
  }
  throw new CatalogError(405, 'UnsupportedOperationException', 'Not supported')
}

export function createServer({ catalog, token }) {
  const expected = Buffer.from(`Bearer ${token}`)
  return http.createServer(async (request, response) => {
    const send = (status, body) => {
      response.writeHead(status, { 'Content-Type': 'application/json' })
      response.end(body === undefined ? undefined : JSON.stringify(body))
    }
    try {
      const given = Buffer.from(String(request.headers.authorization || ''))
      if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
        throw new CatalogError(401, 'NotAuthorizedException', 'Unauthorized')
      }
      const [status, body] = await route(catalog, request)
      send(status, body)
    } catch (error) {
      const known = error instanceof CatalogError
      if (!known) console.error('[iceberg-catalog]', error.message)
      const status = known ? error.status : 500
      const type = known ? error.type : 'InternalServerError'
      send(status, { error: { message: error.message, type, code: status } })
    }
  })
}

/**
 * Starts the catalog inside the Storage process and points Storage at it. Storage reads its
 * settings after this module has loaded, so they are set here. If anything is missing,
 * analytics buckets stay off and Storage starts as usual.
 */
export async function startInStorage(env = process.env) {
  if (env.ICEBERG_ENABLED !== 'true') return null
  const off = (reason) => {
    env.ICEBERG_ENABLED = 'false'
    console.error(`[iceberg-catalog] analytics buckets are off: ${reason}`)
    return null
  }
  try {
    if ((env.STORAGE_BACKEND || 'file') !== 'file') {
      return off('they need files kept on this server (STORAGE_BACKEND=file)')
    }
    const root = env.FILE_STORAGE_BACKEND_PATH
    if (!root || !env.DATABASE_URL) return off('Storage has no folder or database set')
    // The database driver Storage itself uses
    const { default: pg } = await import(
      createRequire(`${process.cwd()}/package.json`).resolve('pg')
    )
    const pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      application_name: 'socket_iceberg_catalog',
      max: 3,
      idleTimeoutMillis: 10_000,
      allowExitOnIdle: true,
    })
    pool.on('error', () => {})
    const token = crypto.randomBytes(32).toString('hex')
    const catalog = createCatalog({ db: pool, root })
    const server = createServer({ catalog, token })
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', resolve)
    })
    // Storage alone decides how long the process lives
    server.unref()
    env.ICEBERG_WAREHOUSE = 'socket'
    env.ICEBERG_CATALOG_URL = `http://127.0.0.1:${server.address().port}/v1`
    env.ICEBERG_CATALOG_AUTH_TYPE = 'token'
    env.ICEBERG_CATALOG_AUTH_TOKEN = token
    env.ICEBERG_BUCKET_DETECTION_MODE = 'FULL_PATH'
    env.ICEBERG_BUCKET_DETECTION_SUFFIX = '--table-s3'
    const clear = () =>
      catalog
        .clearDeletedBuckets()
        .catch((error) => console.error('[iceberg-catalog] clearing up:', error.message))
    setTimeout(clear, 2 * 60_000).unref()
    setInterval(clear, 6 * 60 * 60_000).unref()
    return server
  } catch (error) {
    return off(error.message)
  }
}

// Set by the command that starts Storage, so that importing this file in a test starts nothing
if (process.env.SOCKET_CATALOG_IN_STORAGE === 'true') await startInStorage()
