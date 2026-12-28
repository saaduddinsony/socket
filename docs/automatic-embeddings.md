# Automatic embeddings

Keep a vector column in step with a text column automatically: when a row's text changes, its
embedding is regenerated in the background. Socket has every piece for this already — `pgvector`,
`pgmq` (a queue), `pg_cron`, `pg_net`, server functions and Vault — so this is a recipe, not a new
feature. The embedding provider's key lives only in the function's secret and the service key only
in Vault; neither is ever written into SQL or a cron command.

The shape: a trigger puts a job on a queue, a scheduled job hands a batch to a server function, and
the function calls the embedding provider and writes the vectors back. The queue makes it reliable
(a failed batch stays on the queue) and cheap (writes don't wait for the provider).

## 1. Extensions

```sql
create extension if not exists vector;
create extension if not exists pgmq;
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;
```

## 2. The table and its queue

Use the dimension of the model you pick (1536 for OpenAI `text-embedding-3-small`). The vector is
nullable: a row exists before its embedding does.

```sql
create table documents (
  id bigint generated always as identity primary key,
  content text not null,
  embedding vector(1536),
  updated_at timestamptz not null default now()
);

create index on documents using hnsw (embedding vector_cosine_ops);

select pgmq.create('embedding_jobs');
```

## 3. Enqueue on change

The trigger is deliberately tiny: it only records that a row needs embedding, so a write never
waits for the provider. It fires when `content` changes, and clears a stale vector at once.

```sql
create or replace function queue_embedding() returns trigger
  language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.content is not distinct from old.content then
    return new;
  end if;
  new.embedding := null;                     -- the old vector no longer matches the text
  perform pgmq.send('embedding_jobs', jsonb_build_object('id', new.id));
  return new;
end;
$$;

create trigger embed_documents
  before insert or update of content on documents
  for each row execute function queue_embedding();
```

## 4. The server function that embeds

Deploy a function `embed` (Supabase CLI: `supabase functions deploy embed --use-api`, with a token
that has secret-key access). It holds the provider key as a secret, so the key never leaves the
function:

```
supabase secrets set EMBEDDING_API_KEY=sk-...        # set once; never appears in SQL or a log
```

```ts
// supabase/functions/embed/index.ts
Deno.serve(async (req) => {
  const { rows } = await req.json() as { rows: { id: number; content: string }[] }
  const res = await fetch('https://api.openai.com/v1/embeddings', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${Deno.env.get('EMBEDDING_API_KEY')}`,
    },
    body: JSON.stringify({ model: 'text-embedding-3-small', input: rows.map((r) => r.content) }),
  })
  if (!res.ok) return new Response(await res.text(), { status: 502 })
  const { data } = await res.json()
  // Pair each row id with its vector for the caller to store.
  const out = rows.map((r, i) => ({ id: r.id, embedding: data[i].embedding }))
  return Response.json({ embeddings: out })
})
```

## 5. Drain the queue on a schedule

Store the service key and the project's URL in Vault once, so the scheduled job reads them at run
time instead of carrying them in its command:

```sql
select vault.create_secret('https://<project-ref>.<your-domain>', 'project_url');
select vault.create_secret('<service-role-key>', 'service_key');            -- kept in Vault, never inline
```

The job reads a batch from the queue, asks the function to embed it, writes the vectors back, and
removes the finished jobs. A batch that errors is left on the queue and retried next run.

```sql
create or replace function process_embedding_jobs() returns void
  language plpgsql security definer set search_path = '' as $$
declare
  base    text := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url');
  key     text := (select decrypted_secret from vault.decrypted_secrets where name = 'service_key');
  batch   jsonb;   -- the jobs read from the queue: [{ "msg_id": .., "id": .. }, ...]
  payload jsonb;   -- what the function is sent: { "rows": [{ "id": .., "content": ".." }, ...] }
begin
  select coalesce(jsonb_agg(jsonb_build_object('msg_id', msg_id, 'id', (message->>'id')::bigint)), '[]')
    into batch
    from pgmq.read('embedding_jobs', 30, 10);        -- up to 10, hidden for 30s while we work
  if jsonb_array_length(batch) = 0 then return; end if;

  select jsonb_build_object('rows', jsonb_agg(jsonb_build_object('id', doc.id, 'content', doc.content)))
    into payload
    from jsonb_array_elements(batch) j
    join documents doc on doc.id = (j->>'id')::bigint;

  perform net.http_post(
    base || '/functions/v1/embed',
    payload,
    '{}'::jsonb,
    jsonb_build_object('Content-Type', 'application/json', 'Authorization', 'Bearer ' || key),
    30000
  );
  -- net.http_post is asynchronous: it returns a request id and the reply lands in pg_net's
  -- response table. A second small cron job reads that reply and finishes the batch:
  --   update documents set embedding = (e->>'embedding')::vector
  --     from jsonb_array_elements(response->'embeddings') e where id = (e->>'id')::bigint;
  --   perform pgmq.delete('embedding_jobs', (select array_agg((j->>'msg_id')::bigint)
  --                                          from jsonb_array_elements(batch) j));
end;
$$;

select cron.schedule('embed-documents', '15 seconds', $$select process_embedding_jobs()$$);
```

## Notes

- The embedding dimension in `vector(1536)` and in the HNSW index must match the model. Change the
  model and you re-embed every row (truncate the column and let the trigger re-queue them).
- `pg_net` is asynchronous: the POST returns a request id, and the reply lands in pg_net's response
  table. Read it from a second small cron job (or raise the batch's visibility timeout and poll).
- The key never touches SQL or a log: the provider key stays in the function's secret, the service
  key stays in Vault, and Socket already keeps cron commands out of the database log.
- For a lower-volume table, a database webhook on the same table can call `embed` directly instead
  of the queue; the queue is worth it when writes are bursty or the provider is slow.
