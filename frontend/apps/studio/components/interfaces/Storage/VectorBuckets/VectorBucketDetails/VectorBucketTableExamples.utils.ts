import type { VectorBucketIndex } from '@/data/storage/vector-buckets-indexes-query'

const text = (value: string) => JSON.stringify(value)

const numbers = (dimension: number) =>
  dimension > 2 ? '0.1, 0.2, /* … */' : dimension === 2 ? '0.1, 0.2' : '0.1'

const connect = ({ vectorBucketName, indexName }: VectorBucketIndex, apiUrl: string) =>
  `import { createClient } from '@supabase/supabase-js'

// Runs on your own server only: this key can do everything in the project
const client = createClient(${text(apiUrl)}, process.env.SERVICE_ROLE_KEY)

const table = client.storage.vectors
  .from(${text(vectorBucketName)})
  .index(${text(indexName)})`

export const insertExample = (index: VectorBucketIndex, apiUrl: string) => {
  const long = index.metadataConfiguration?.nonFilterableMetadataKeys ?? []
  const metadata = (title: string) =>
    [`title: ${text(title)}`, ...long.map((key) => `${text(key)}: 'Long text'`)].join(', ')
  const row = (key: string, title: string) => `    {
      key: '${key}',
      data: { float32: [${numbers(index.dimension)}] },
      metadata: { ${metadata(title)} },
    },`
  return `${connect(index, apiUrl)}

// Each vector has ${index.dimension} number${index.dimension === 1 ? '' : 's'}. A key that exists already is replaced.
const { error } = await table.putVectors({
  vectors: [
${row('doc-1', 'First document')}
${row('doc-2', 'Second document')}
  ],
})`
}

export const searchExample = (
  index: VectorBucketIndex,
  apiUrl: string
) => `${connect(index, apiUrl)}

const { data, error } = await table.queryVectors({
  queryVector: { float32: [${numbers(index.dimension)}] },
  topK: 5,
  filter: { title: 'First document' }, // optional
  returnMetadata: true,
  returnDistance: true,
})`
