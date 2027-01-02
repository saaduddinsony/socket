# Vector buckets and analytics buckets

Two more kinds of bucket live next to file buckets, under **Storage** in the dashboard. Both answer to the service role key only, so use them from your own server.

- **Vector buckets** keep embeddings in your project's own Postgres and find the closest ones: `socket.storage.vectors.from('bucket').index('table').queryVectors(...)` in `@supabase/supabase-js`.
- **Analytics buckets** keep large tables as [Apache Iceberg](https://iceberg.apache.org) files. Any tool that knows Iceberg can write and read them. The page of a bucket shows working code for Python:

| Setting | Value |
|---|---|
| Catalog address (REST) | `<your address>/storage/v1/iceberg` |
| Warehouse | the name of the bucket |
| Token | the service role key |
| S3 address | `<your address>/storage/v1/s3`, path style, region `stub` |
| S3 access key, secret, session token | `stub`, the anon key, the service role key |

For a project with its own stack, `<your address>` ends in `/projects/<project ID>`. Analytics buckets need the built-in file storage (`STORAGE_BACKEND=file`); with outside S3 storage they turn themselves off. Backups include both kinds of bucket.

A project with its own stack that an older version of Socket made does not have them yet. Open **Storage > Vectors** or **Storage > Analytics** in that project and press **Turn on both**: its Storage service starts again with them within a minute. Files, keys and settings stay, and if the new service does not start, the old one comes back.
