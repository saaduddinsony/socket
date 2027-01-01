// The code examples the bucket pages show. Kept apart so they can be tested:
// an example that does not match what storage accepts is worse than none.

export function vectorUsageSnippet({
  bucket,
  index,
  dimension,
}: {
  bucket: string;
  index?: string;
  dimension?: number;
}) {
  const size = dimension ?? 1536;
  return `import { createClient } from '@supabase/supabase-js'

// Server side only: vector buckets answer the service key, not the anon key
const supabase = createClient(process.env.API_URL, process.env.SERVICE_ROLE_KEY)
const index = supabase.storage.vectors.from('${bucket}').index('${index ?? "your-index"}')

// Add or replace vectors. Each has ${size} numbers.
await index.putVectors({
  vectors: [
    { key: 'doc-1', data: { float32: embedding }, metadata: { title: 'Getting started' } },
  ],
})

// The 5 nearest vectors, optionally only those whose metadata matches
const { data, error } = await index.queryVectors({
  queryVector: { float32: questionEmbedding },
  topK: 5,
  filter: { title: 'Getting started' },
  returnDistance: true,
  returnMetadata: true,
})`;
}

export function icebergUsageSnippet({
  bucket,
  catalogUrl,
  s3Url,
  s3AccessKeyId,
  s3Region,
}: {
  bucket: string;
  catalogUrl: string;
  s3Url: string;
  s3AccessKeyId: string;
  s3Region: string;
}) {
  return `# pip install "pyiceberg[pyarrow]"
import os
import pyarrow as pa
from pyiceberg.catalog import load_catalog

SERVICE_KEY = os.environ["SERVICE_ROLE_KEY"]
ANON_KEY = os.environ["ANON_KEY"]

catalog = load_catalog(
    "${bucket}",
    type="rest",
    uri="${catalogUrl}",
    warehouse="${bucket}",
    token=SERVICE_KEY,
    **{
        "py-io-impl": "pyiceberg.io.pyarrow.PyArrowFileIO",
        "s3.endpoint": "${s3Url}",
        "s3.access-key-id": "${s3AccessKeyId}",
        "s3.secret-access-key": ANON_KEY,
        "s3.session-token": SERVICE_KEY,
        "s3.region": "${s3Region}",
        "s3.force-virtual-addressing": "false",
    },
)

catalog.create_namespace_if_not_exists("web")
events = pa.table({"id": [1, 2, 3], "path": ["/", "/pricing", "/docs"]})
table = catalog.create_table_if_not_exists("web.page_views", schema=events.schema)
table.append(events)

print(table.scan().to_arrow())`;
}
