type Bucket = { apiUrl: string; bucket: string }

const text = (value: string) => JSON.stringify(value)

/**
 * The catalog keeps the list of tables and the S3 address takes the data files. Both are
 * Storage's own. Storage's S3 address takes a project's keys in this form: a fixed access
 * key, the anon key as its secret, and the key the request is made with as the session.
 */
export const connectExample = ({ apiUrl, bucket }: Bucket) => `# pip install "pyiceberg[pyarrow]"
import os
from pyiceberg.catalog import load_catalog

catalog = load_catalog(
    "socket",
    **{
        "type": "rest",
        "uri": ${text(`${apiUrl}/storage/v1/iceberg`)},
        "warehouse": ${text(bucket)},
        "token": os.environ["SERVICE_ROLE_KEY"],
        "s3.endpoint": ${text(`${apiUrl}/storage/v1/s3`)},
        "s3.region": "stub",
        "s3.path-style-access": "true",
        "s3.access-key-id": "stub",
        "s3.secret-access-key": os.environ["ANON_KEY"],
        "s3.session-token": os.environ["SERVICE_ROLE_KEY"],
    },
)`

export const writeExample = () => `import pyarrow as pa

rows = pa.table({"id": [1, 2], "name": ["First", "Second"]})

catalog.create_namespace_if_not_exists("app")
table = catalog.create_table_if_not_exists("app.events", schema=rows.schema)
table.append(rows)`

export const readExample = (name = 'app.events') => `table = catalog.load_table(${text(name)})
print(table.scan(limit=10).to_arrow())`
