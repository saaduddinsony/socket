// Vector buckets and analytics buckets, asked of the Storage service of the project a
// request is about. Storage answers these with the service key only.

import type { NextApiRequest, NextApiResponse } from 'next'

import { callProvisioner, currentStack, ProvisionerError } from './project-stack'

export class StorageServiceError extends Error {
  constructor(
    public status: number,
    message: string
  ) {
    super(message)
  }
}

export const BUCKETS_UNAVAILABLE =
  'The Storage service of this project was started by an older version of Socket, which does not have this kind of bucket.'

const ON_JOINED_SERVER =
  'This project runs on a joined server, and this kind of bucket is only available for projects on the main server for now.'

async function storageRequest<T>(method: string, path: string, body?: unknown): Promise<T> {
  const { apiUrl, serviceKey, serverId } = currentStack()
  const response = await fetch(`${apiUrl}/storage/v1${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${serviceKey}`,
      apikey: serviceKey,
      ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  }).catch(() => {
    throw new StorageServiceError(502, 'The Storage service of this project does not answer')
  })
  const text = await response.text()
  let data: any = null
  try {
    data = text ? JSON.parse(text) : null
  } catch {
    // An answer from the gateway in front of Storage, which is not for people to read
  }
  if (response.ok) return data as T

  // The catalog's errors sit one level deeper than the other ones
  const nested = data?.error?.message
  const message = typeof nested === 'string' ? nested : data?.message
  if (response.status === 404 && /^Route .+ not found$/.test(String(message))) {
    throw new StorageServiceError(501, serverId ? ON_JOINED_SERVER : BUCKETS_UNAVAILABLE)
  }
  throw new StorageServiceError(
    response.status,
    typeof message === 'string' ? message : `Storage answered ${response.status}`
  )
}

// ---------------------------------------------------------------------------------------
// Projects whose Storage service was started by an older version

export type BucketTypesUpgrade = {
  /** Whether starting Storage again would add the kinds of bucket this project misses */
  needed: boolean
  job: { state: 'running' | 'done' | 'failed'; step: string; error?: string } | null
  /** Why this project cannot have them at all */
  reason?: string
}

const ONLY_ON_THE_MAIN_SERVER: BucketTypesUpgrade = {
  needed: false,
  job: null,
  reason:
    'This project runs on another server. Analytics buckets are available only for projects on the main server.',
}

/**
 * The default project follows docker-compose.yml, so only a stack of its own can be behind. A
 * joined server is not reached by this server's helper.
 */
export async function getBucketTypesUpgrade(): Promise<BucketTypesUpgrade> {
  const stack = currentStack()
  if (stack.kind === 'default') return { needed: false, job: null }
  if (stack.serverId) return ONLY_ON_THE_MAIN_SERVER
  return await callProvisioner('GET', `/projects/${stack.ref}/storage-upgrade`)
}

export async function startBucketTypesUpgrade(): Promise<BucketTypesUpgrade> {
  const stack = currentStack()
  if (stack.kind === 'default') return { needed: false, job: null }
  if (stack.serverId) return ONLY_ON_THE_MAIN_SERVER
  return await callProvisioner('POST', `/projects/${stack.ref}/storage-upgrade`)
}

const segment = encodeURIComponent

// ---------------------------------------------------------------------------------------
// Vector buckets

const vector = <T>(action: string, body: Record<string, unknown>) =>
  storageRequest<T>('POST', `/vector/${action}`, body)

export type VectorIndex = {
  indexName: string
  vectorBucketName: string
  dataType: 'float32'
  dimension: number
  distanceMetric: 'cosine' | 'euclidean' | 'dotproduct'
  creationTime?: number
  metadataConfiguration?: { nonFilterableMetadataKeys?: string[] }
}

/** Every page of a list. Storage gives at most 500 at a time. */
async function allPages<T>(action: string, key: string, body: Record<string, unknown> = {}) {
  const items: T[] = []
  let nextToken: string | undefined
  do {
    const page = await vector<Record<string, any>>(action, {
      ...body,
      ...(nextToken ? { nextToken } : {}),
    })
    items.push(...(page[key] ?? []))
    nextToken = page.nextToken || undefined
  } while (nextToken)
  return items
}

export const listVectorBuckets = async () => ({
  vectorBuckets: await allPages<{ vectorBucketName: string; creationTime?: number }>(
    'ListVectorBuckets',
    'vectorBuckets'
  ),
})

export const createVectorBucket = (vectorBucketName: string) =>
  vector('CreateVectorBucket', { vectorBucketName })

export const getVectorBucket = async (vectorBucketName: string) =>
  (
    await vector<{ vectorBucket: { vectorBucketName: string; creationTime?: number } }>(
      'GetVectorBucket',
      { vectorBucketName }
    )
  ).vectorBucket

export async function listVectorIndexes(vectorBucketName: string) {
  const names = await allPages<{ indexName: string }>('ListIndexes', 'indexes', {
    vectorBucketName,
  })
  // The list holds names only. The page shows the dimension and the metric too.
  const indexes = await Promise.all(
    names.map(async ({ indexName }) => {
      const { index } = await vector<{ index: VectorIndex }>('GetIndex', {
        vectorBucketName,
        indexName,
      })
      return index
    })
  )
  return { indexes }
}

export const createVectorIndex = (
  vectorBucketName: string,
  input: {
    indexName: string
    dimension: number
    distanceMetric: string
    metadataKeys?: string[]
  }
) =>
  vector('CreateIndex', {
    vectorBucketName,
    indexName: input.indexName,
    dataType: 'float32',
    dimension: input.dimension,
    distanceMetric: input.distanceMetric,
    ...(input.metadataKeys?.length
      ? { metadataConfiguration: { nonFilterableMetadataKeys: input.metadataKeys } }
      : {}),
  })

export const deleteVectorIndex = (vectorBucketName: string, indexName: string) =>
  vector('DeleteIndex', { vectorBucketName, indexName })

/** Storage refuses to delete a bucket that holds tables, so they go first. */
export async function deleteVectorBucket(vectorBucketName: string) {
  const names = await allPages<{ indexName: string }>('ListIndexes', 'indexes', {
    vectorBucketName,
  })
  for (const { indexName } of names) await deleteVectorIndex(vectorBucketName, indexName)
  await vector('DeleteVectorBucket', { vectorBucketName })
}

// ---------------------------------------------------------------------------------------
// Analytics buckets: Apache Iceberg tables

const catalog = (bucket: string) => `/iceberg/v1/${segment(bucket)}/namespaces`

export type AnalyticsBucketRow = { name: string; created_at: string; updated_at: string }

export const listAnalyticsBuckets = async () => ({
  data: (await storageRequest<AnalyticsBucketRow[]>('GET', '/iceberg/bucket')).map(
    ({ name, created_at, updated_at }) => ({ name, created_at, updated_at })
  ),
})

export const createAnalyticsBucket = (name: string) =>
  storageRequest<AnalyticsBucketRow>('POST', '/iceberg/bucket', { name })

export const listNamespaces = async (bucket: string) =>
  (await storageRequest<{ namespaces: string[][] }>('GET', catalog(bucket))).namespaces.map(
    ([name]) => name
  )

export const createNamespace = (bucket: string, name: string) =>
  storageRequest('POST', catalog(bucket), { namespace: [name], properties: {} })

export const deleteNamespace = (bucket: string, namespace: string) =>
  storageRequest('DELETE', `${catalog(bucket)}/${segment(namespace)}`)

export const listTables = async (bucket: string, namespace: string) =>
  (
    await storageRequest<{ identifiers: { name: string }[] }>(
      'GET',
      `${catalog(bucket)}/${segment(namespace)}/tables`
    )
  ).identifiers.map(({ name }) => name)

export type AnalyticsTableField = { id: number; name: string; required: boolean; type: string }

export const createTable = (
  bucket: string,
  namespace: string,
  name: string,
  fields: AnalyticsTableField[]
) =>
  storageRequest('POST', `${catalog(bucket)}/${segment(namespace)}/tables`, {
    name,
    schema: { type: 'struct', fields },
    properties: {},
  })

export const deleteTable = (bucket: string, namespace: string, table: string, purge: boolean) =>
  storageRequest(
    'DELETE',
    `${catalog(bucket)}/${segment(namespace)}/tables/${segment(table)}?purgeRequested=${purge}`
  )

/** Column types as a person would write them: `list<string>`, `struct<a: int>`. */
export function describeType(type: any): string {
  if (typeof type === 'string') return type
  if (type?.type === 'list') return `list<${describeType(type.element)}>`
  if (type?.type === 'map') return `map<${describeType(type.key)}, ${describeType(type.value)}>`
  if (type?.type === 'struct') {
    const fields = (type.fields ?? []).map((f: any) => `${f.name}: ${describeType(f.type)}`)
    return `struct<${fields.join(', ')}>`
  }
  return 'unknown'
}

export type AnalyticsTable = {
  name: string
  columns: { name: string; type: string; required: boolean }[]
  partitionedBy: string[]
  /** null when the program that wrote the table did not note it */
  rows: number | null
  sizeBytes: number | null
  files: number | null
  updatedAt: string
  versions: number
}

const count = (value: unknown) => {
  const number = Number(value)
  return value !== undefined && value !== null && Number.isFinite(number) ? number : null
}

export function summarizeTable(name: string, metadata: any): AnalyticsTable {
  const schema = (metadata.schemas ?? []).find(
    (item: any) => item['schema-id'] === metadata['current-schema-id']
  )
  const spec = (metadata['partition-specs'] ?? []).find(
    (item: any) => item['spec-id'] === metadata['default-spec-id']
  )
  const snapshots: any[] = metadata.snapshots ?? []
  // Snapshot IDs are 64-bit and lose their last digits as JavaScript numbers, but both of
  // these lose the same ones
  const current = snapshots.find((item) => item['snapshot-id'] === metadata['current-snapshot-id'])
  const summary = current?.summary
  return {
    name,
    columns: (schema?.fields ?? []).map((field: any) => ({
      name: field.name,
      type: describeType(field.type),
      required: !!field.required,
    })),
    partitionedBy: (spec?.fields ?? []).map((field: any) => field.name),
    rows: !current ? 0 : count(summary?.['total-records']),
    sizeBytes: !current ? 0 : count(summary?.['total-files-size']),
    files: !current ? 0 : count(summary?.['total-data-files']),
    updatedAt: new Date(metadata['last-updated-ms'] ?? 0).toISOString(),
    versions: snapshots.length,
  }
}

export async function getTable(bucket: string, namespace: string, table: string) {
  const { metadata } = await storageRequest<{ metadata: any }>(
    'GET',
    `${catalog(bucket)}/${segment(namespace)}/tables/${segment(table)}`
  )
  return summarizeTable(table, metadata)
}

/**
 * Deletes a bucket with everything in it. Storage deletes a bucket at once and leaves its
 * tables for later, so the tables go first: what the person confirmed is then really done.
 */
export async function deleteAnalyticsBucket(bucket: string) {
  for (const namespace of await listNamespaces(bucket)) {
    for (const table of await listTables(bucket, namespace)) {
      await deleteTable(bucket, namespace, table, true)
    }
    await deleteNamespace(bucket, namespace)
  }
  await storageRequest('DELETE', `/iceberg/bucket/${segment(bucket)}`)
}

// ---------------------------------------------------------------------------------------
// Routes

type Handler = (req: NextApiRequest) => Promise<unknown>

/** One handler per method. Storage's own refusals reach the page as they are. */
export function bucketRoute(methods: Partial<Record<'GET' | 'POST' | 'DELETE', Handler>>) {
  return async (req: NextApiRequest, res: NextApiResponse) => {
    const handler = methods[req.method as keyof typeof methods]
    if (!handler) {
      res.setHeader('Allow', Object.keys(methods))
      const message = `Method ${req.method} Not Allowed`
      return res.status(405).json({ data: null, message, error: { message } })
    }
    try {
      const result = await handler(req)
      return res.status(req.method === 'POST' ? 201 : 200).json(result ?? {})
    } catch (error) {
      if (!(error instanceof StorageServiceError || error instanceof ProvisionerError)) throw error
      // 401 and 403 would read as the person being signed out. Here it is Studio's own key.
      const status = [401, 403].includes(error.status) ? 502 : error.status
      return res.status(status).json({ message: error.message, error: { message: error.message } })
    }
  }
}

/** A part of the address. Never empty and never a list. */
export function param(req: NextApiRequest, name: string): string {
  const value = req.query[name]
  if (typeof value !== 'string' || !value) {
    throw new StorageServiceError(400, `${name} is missing`)
  }
  return value
}

export function bodyText(req: NextApiRequest, name: string): string {
  const value = req.body?.[name]
  if (typeof value !== 'string' || !value.trim()) {
    throw new StorageServiceError(400, `${name} is missing`)
  }
  return value.trim()
}
