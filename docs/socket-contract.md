# The Socket contract

The Socket contract is what every Socket install answers, whatever it runs on. An app
written against it changes its URL and its key to move to another install, not its code.

It has four parts:

1. **The client API.** The Data API, Auth, Storage and Realtime as `@supabase/supabase-js`
   speaks them, with an anon key and a service key that are HS256 JWTs.
2. **The capabilities document.** One address that says what this install can do.
3. **The admin API.** Apply a schema, export, import, copy rows and users. Service key only.
4. **The project bundle.** A project written down as a folder of text files.

One test suite, [`conformance/`](../conformance/README.md), checks all four against any install.

## Addresses

For the project Socket was installed with:

```
https://your-domain/socket/v1/capabilities
https://your-domain/socket/v1/admin/...
```

For a project created later, which has its own database, Auth, Data API and storage:

```
https://your-domain/projects/<ref>/socket/v1/...
```

`<ref>` is the project ID shown under Project Settings, General. The ID can be changed there;
the IDs a project had before keep working, so an app does not break when a project gets a new one.

Send a key of that project as `apikey`, or as `Authorization: Bearer <key>`. A key of one
project is refused by every other project.

Errors are JSON: `{ "message": "...", "error": { "message": "...", "code": "..." } }`.

## Capabilities

```
GET /socket/v1/capabilities          anon key or service key
```

```json
{
  "contract": "1",
  "edition": "full",
  "version": "0.8.0",
  "project": { "ref": "default" },
  "engine": { "database": "postgres", "version": "15.8", "extensions": ["pgcrypto", "vector"] },
  "bundle": { "reads": [1], "writes": 1 },
  "features": {
    "rest": { "status": "native" },
    "auth.signup": { "status": "unavailable", "note": "Public signup is turned off" },
    "realtime.broadcast": { "status": "native" }
  }
}
```

A feature has one of four statuses:

| Status | Meaning |
| --- | --- |
| `native` | It runs as the full edition runs it. |
| `emulated` | It does the same job another way. |
| `stored` | The install keeps it and exports it again unchanged, but cannot run it. |
| `unavailable` | It is not here. `note` says why. |

A tool reads this before it acts, so that it can hide or warn about what an install lacks
instead of failing. The feature names are listed in
`frontend/apps/studio/lib/api/self-hosted/contract/capabilities.ts`.

Two features are for the people who run the install, not for its apps: `tools.supabase_cli`
(the management API at `/v1` that the Supabase CLI calls) and `tools.mcp` (an MCP server
for AI coding tools at `/mcp` or `/projects/<id>/mcp`). Both take an access token made in
the dashboard, refuse the anon key and user tokens, and only read unless they are asked
for more. See [supabase-cli.md](supabase-cli.md).

`tools.mcp_sign_in` says that an app can connect to the MCP address by sending a person to
the dashboard to approve it, instead of being given a key. See
[sign-in-with-socket.md](sign-in-with-socket.md).

## Admin API

Every route needs the service key. The anon key is answered with 403.

| Route | What it does |
| --- | --- |
| `GET /socket/v1/admin/settings` | How the project is set up: API address and schemas, sign-in settings, database version. No keys or passwords. |
| `POST /socket/v1/admin/schema/apply` | Runs `{ "sql": "..." }` as one transaction: all of it, or none. `"dry_run": true` checks it against the database and rolls it back. |
| `GET /socket/v1/admin/export` | The project as a bundle. `?seed=true` adds the rows of small tables. `?schemas=a,b` exports only those schemas. |
| `POST /socket/v1/admin/import` | Writes a bundle into the project as one transaction. `?dry_run=true` checks it. `?mode=replace` first drops the schemas the bundle brings. |
| `GET /socket/v1/admin/rows` | One page of a table, past row security: `?table=schema.table&limit=1000&after=<next>`. |
| `POST /socket/v1/admin/rows` | Inserts `{ "table": "...", "rows": [...], "on_conflict": "error" \| "skip" }`. |
| `GET /socket/v1/admin/users` | One page of users with their password hashes: `?limit=500&after=<next>`. |
| `POST /socket/v1/admin/users` | Adds `{ "users": [...] }`. A user whose id, email or phone is taken is skipped. |
| `GET /socket/v1/admin/functions` | The project's server functions, without their files. |
| `GET /socket/v1/admin/functions/<name>` | One function with its files. |
| `PUT /socket/v1/admin/functions/<name>` | Creates or replaces a function: `{ "files": { "index.ts": "..." }, "entrypoint": "index.ts", "verify_jwt": true }`. It answers requests about two seconds later. |
| `DELETE /socket/v1/admin/functions/<name>` | Removes a function and its schedules. |
| `GET /socket/v1/admin/functions/secrets` | The names of the secrets functions can read. Values are never given back. |
| `POST /socket/v1/admin/functions/secrets` | Sets `{ "secrets": [{ "name": "NAME", "value": "..." }] }`. |
| `DELETE /socket/v1/admin/functions/secrets` | Removes `{ "names": ["NAME"] }`. |

Notes:

- **Import modes.** `create` (the default) stops if a table, function or type of the same
  name is already there, and then changes nothing. `replace` drops every schema the bundle
  lists, with everything in it, and creates it again from the bundle. A bundle can never
  create, replace or drop a schema that belongs to Socket (`auth`, `storage`, `realtime`,
  `_socket_metadata` and the like).
- **Rows.** A page comes in primary key order with a `next` value. Send it back as `after`
  for the page that follows, so a copy that stops half way picks up where it stopped. A
  request body is limited to 8 MB, and a page to 5000 rows.
- **Users.** A user arrives with the bcrypt hash of their password, so they sign in on the
  new install with the password they have. This is the most sensitive answer the admin API
  gives: treat an export of users like the database itself.
- **Server functions** are called at `/functions/v1/<name>`, as `supabase.functions.invoke()`
  does. A function requires a token signed for the project (the anon key, the service key or
  a signed-in user's token) unless `verify_jwt` is false. Inside, `SUPABASE_URL`,
  `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are set. A name is a letter followed
  by letters, digits, `-` or `_`. The features are `functions.typescript`,
  `functions.secrets` and `functions.schedules`.
- **Files** are copied bucket by bucket with the Storage API. The bundle carries the bucket
  definitions and the policies on files. Vector buckets and analytics buckets are not in it.

## The project bundle

A bundle is a folder. It never holds a key, a password or a secret.

```
socket.toml                    what the bundle is and where it came from
schema/tables.json             tables, columns and keys, without a database dialect
schema/postgres.sql            the same schema as Postgres wrote it, with everything else in it
schema/postgres-only.json      what only a Postgres install can run
policies/policies.json         who may read and write which rows
storage/buckets.json           file buckets
auth/settings.json             sign-in settings
realtime/tables.json           tables that announce their changes
functions/functions.json       server functions
seed/<schema>.<table>.ndjson   rows, one JSON object a line
```

Through the admin API a bundle travels as `{ "format": 1, "files": { "<path>": "<text>" } }`.

### Two descriptions of one schema

`schema/tables.json` describes tables in types every edition understands: `text`,
`integer`, `bigint`, `decimal`, `float`, `boolean`, `uuid`, `json`, `date`, `time`,
`datetime`, `bytes` and `enum`. A column of any other type is `other`, keeps its native
type, and is marked `"portable": false`.

`schema/postgres.sql` is the complete schema as Postgres wrote it: functions, triggers,
views, grants and the rest. A Postgres install imports this file, so a move between two
Postgres installs is complete and identical. An install on another database engine builds
its tables from `schema/tables.json`, and keeps the SQL file to export it again unchanged.

`schema/postgres-only.json` lists what needs Postgres: extensions, functions, triggers,
views, columns of non-portable types and policies written in SQL. It is the list to read
before moving a project to an install that is not on Postgres.

### Policies people can read

Every policy is exported as Postgres wrote it. A policy simple enough is also written as a
rule:

```json
{
  "schema": "public", "table": "notes", "name": "notes_owner",
  "action": "all", "roles": ["authenticated"],
  "using": "(owner = auth.uid())", "check": "(owner = auth.uid())",
  "rule": { "who": ["authenticated"], "action": "all", "rows": { "own": "owner" } },
  "postgres_only": false
}
```

`rows` is `"all"`, `"none"` or `{ "own": "<column>" }`: the rows whose column holds the id
of the signed-in user. `accepts` says the same for new rows when it differs. A policy with
`"rule": null` needs SQL and is marked `"postgres_only": true`.

A bundle written by hand may give only the rule. The import compiles it to a real Postgres
policy, and grants each role exactly what a policy names for it, so a table with no policy
stays closed to everyone but the service key.

### Whose rights a view looks with

On Postgres a view shows all of its rows to whoever may read it, unless it was made with
`security_invoker`. In the edition for shared hosting a view never shows more than its reader may
see in the tables. So a bundle from there says `security_invoker = true` for each view, and
nothing opens on the way.

The other way round, such an install shows less through a view that was made without the word. The
answer of the import names those in `closed_views`.

A materialized view has no such word on Postgres. On MySQL and MariaDB it looks with its reader's
rights, so a bundle from there brings it without the right to read it. `closed_views` and
`closed_materialized_views` in `socket.toml` name it, and a `grant select` opens it again.

### Tables in parts

`schema/postgres.sql` has a table that is split with `partition by`, and each of its parts.
`schema/tables.json` lists the parts too, with `"part_of": "<schema>.<table>"`. The rows of a part
are rows of the whole table, so copy the rows of the whole table and leave the parts out.

### Moving a bundle to and from a folder

```bash
export SOCKET_URL=https://your-domain
export SOCKET_SERVICE_KEY=...

node conformance/bundle.mjs pull ./my-project --seed      # the install -> the folder
node conformance/bundle.mjs push ./my-project --dry-run   # check it against another install
node conformance/bundle.mjs push ./my-project             # the folder -> the install
```

The folder can be committed to git. `pull` again later to see what changed in a diff.

## What is not in the contract yet

- Server functions inside the bundle. The admin API reads and writes them, and
  `functions/functions.json` is there so the format does not change when the bundle
  carries them.
- Applying `auth/settings.json` on import. Sign-in settings are exported for reference and
  are set per install.
- A diff between a bundle and an install. `import` with `dry_run` says whether a bundle
  would apply, not what it would change.
- The AI data (`ai` schema: knowledge bases, agents, workflows).
