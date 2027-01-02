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
| `GET /socket/v1/admin/export` | The project as a bundle. `?seed=true` adds the rows of small tables. `?schemas=a,b` exports only those schemas, without server functions. |
| `POST /socket/v1/admin/import` | Writes a bundle into the project as one transaction. `?dry_run=true` checks it, and so does `"dry_run": true` beside `files`. `?mode=replace` first drops the schemas the bundle brings. |
| `GET /socket/v1/admin/rows` | One page of a table, past row security: `?table=schema.table&limit=1000&after=<next>`. |
| `POST /socket/v1/admin/rows` | Inserts `{ "table": "...", "rows": [...], "on_conflict": "error" \| "skip" }`. With `"quiet": true` no trigger runs: see below. |
| `GET /socket/v1/admin/users` | One page of users with their password hashes: `?limit=500&after=<next>`. |
| `POST /socket/v1/admin/users` | Adds `{ "users": [...] }`. A user whose id, email or phone is taken is skipped. With `"quiet": true` no trigger runs. |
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
  `_socket_metadata` and the like). `replace` stops when a table in another schema has a
  column of a type that would be dropped, because that column would be lost. An extension
  that lives in a replaced schema stays, with every column that uses it.
- **Rights of things made later.** With `create`, a schema that is already there keeps what it
  gives to tables and functions made later on (`ALTER DEFAULT PRIVILEGES`), and a new schema
  takes that from the bundle. With `replace` the bundle's count, and a bundle that says nothing
  about them leaves the ones that were there.
- **Rows.** A page comes in primary key order with a `next` value. Send it back as `after`
  for the page that follows, so a copy that stops half way picks up where it stopped. A
  request body is limited to 8 MB, and a page to 5000 rows. Numbers keep all their digits, so
  read the answer with a JSON parser that does too, or hand the text on as it is.
- **Moving in quietly.** A trigger that runs when a row is made has done its work where the row
  comes from. So a page can be sent with `"quiet": true`, and then no trigger of the project
  runs for it, not even a webhook. `created_at`, counters and the like stay as they were. What
  other people write at the same moment wakes the triggers as always. The feature is
  `admin.quiet`: an install without it does not know the word, and would run the triggers.
  - `{ "quiet": true, "parts": [{ "table": "...", "rows": [...] }, ...] }` sends rows of several
    tables in one page, 5000 in all. `table` and `rows` beside `quiet` work for one table.
  - Every link (foreign key) is looked up on every page. A row whose link leads neither into
    the database nor to a row on the same page is not written. The answer names it under
    `waiting` as `{ "part": 0, "row": 12, "link": "orders_customer_fkey", "to": "public.customers" }`,
    counted from 0. Send it again once the other row is there. A move is finished when nothing
    waits, and until then no row in the database points at nothing.
  - Two rows that point at each other go in when they are on one page, also from two tables.
  - For each table the answer names the triggers that stayed quiet, under `silenced`. Some have to be
    made up for, such as one that keeps a list of who changed what.
  - Otherwise a page goes in whole or not at all. If somebody takes a row away while a page that
    points at it is on its way, the page is refused with code `23503`. Send it again.
  - Where the database lets nobody but its administrator keep triggers quiet for one connection,
    they are switched off in the table for as long as the page is written, usually well under a
    second. Others can read in that time, and what they write waits. If the table is in use for
    more than three seconds, the page is refused with code `55P03`. Send it again.
- **Users.** A user arrives with the bcrypt hash of their password, so they sign in on the
  new install with the password they have. This is the most sensitive answer the admin API
  gives: treat an export of users like the database itself. Move them with `"quiet": true` when
  a trigger on `auth.users` makes a profile or sends a mail, and send the profiles afterwards.
- **Second steps and passkeys stay behind.** An authenticator app, a phone as second step and a
  passkey are bound to the install they were set up on. After a move, **a person who had a second
  step signs in with the password alone** until they set it up again. Each user says so under
  `left_behind`, and the answer to `POST /admin/users` lists who arrived like that under
  `without_second_step` and `without_passkeys`. Tell these people, or make a second step a
  condition in your policies (`auth.jwt() ->> 'aal' = 'aal2'`) before you open the new install.
- **Server functions** are called at `/functions/v1/<name>`, as `supabase.functions.invoke()`
  does. A function requires a token signed for the project (the anon key, the service key or
  a signed-in user's token) unless `verify_jwt` is false. Inside, `SUPABASE_URL`,
  `SUPABASE_ANON_KEY` and `SUPABASE_SERVICE_ROLE_KEY` are set. A name is a letter followed
  by letters, digits, `-` or `_`. The features are `functions.typescript`,
  `functions.secrets` and `functions.schedules`.
- **Files** are copied bucket by bucket with the Storage API. The bundle carries the bucket
  definitions and the policies on files. Vector buckets and analytics buckets are not in it. A
  file copied like that belongs to nobody, and has new dates and no metadata of its own. So a
  policy that lets people read **their own** files (`owner_id = auth.uid()::text`) hides them
  from their owners. Until files move with their owner, set it in SQL after the copy
  (`update storage.objects set owner_id = ...`) or let the policy go by the folder name.

## The project bundle

A bundle is a folder. Socket puts no key, password or secret of its own in it. What somebody
typed into the code of a function, a database function or a seeded row goes along as it stands. So
does a database webhook, with its address and its headers. The export names the webhooks that send
headers or parameters under `may_hold_keys`, and `socket.toml` under `webhooks_that_may_hold_keys`:
only names, never values. Look there for a key before you share a folder or commit it.

```
socket.toml                    what the bundle is and where it came from
schema/tables.json             tables, columns and keys, without a database dialect
schema/postgres.sql            the same schema as Postgres wrote it, with everything else in it
schema/postgres-only.json      what only a Postgres install can run
policies/policies.json         who may read and write which rows
storage/buckets.json           file buckets
auth/config.json               sign-in settings, without their secrets
auth/settings.json             how people can sign in, for reference
realtime/tables.json           tables that announce their changes
functions/functions.json       server functions: name, start file, whether a token is needed
functions/<name>/...           the files of each of them
functions/secrets.json         the names of the secrets they can read, never a value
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

### Server functions

`functions/functions.json` lists the server functions, and the files of each one lie in a
folder with its name:

```json
[{ "slug": "hello", "name": "Say hello", "entrypoint": "index.ts", "verify_jwt": true }]
```

- **Secrets stay behind, code goes along.** What is set under Secrets never travels. A key that
  stands in the code itself does, so keep keys under Secrets. `functions/secrets.json` holds the names of the secrets a project
  has, and `missing_secrets` in the answer to an import names those the install lacks. A
  file named `.env`, or `.env.` and anything, is named under `left_out` and not sent. An
  import leaves the one that is already there as it is.
- **A name that a path in a bundle cannot have**, such as `@lib/x.ts`, travels inside
  `functions.json` under `files`: `{ "@lib/x.ts": "..." }`.
- **Importing.** With `mode=create` a function that is there already stays when it is the same,
  and stops the import when it is another one. `mode=replace` writes it. Functions that the
  bundle does not have are never removed.
- **Functions in PHP**, which only the edition for shared hosting has, run on the host itself.
  They leave and arrive only while an owner has switched them on, and one that arrived runs
  once an owner has read and allowed it. Otherwise they are named, in `socket.toml` and in the
  answer.

The answer to an import says what happened to each:

```json
"functions": { "written": ["hello"], "unchanged": [], "skipped": [], "failed": [], "waiting": [], "missing_secrets": ["MAIL_KEY"] }
```

The full edition keeps functions outside the project's database, and writes them once the rest
of the bundle is in. One that cannot be written is named under `failed` with the reason, and the
others are written all the same. `node conformance/bundle.mjs push ./my-project --functions`
sends only the functions again. In the edition for shared hosting they belong to the same
change as the rest, so either all of it goes in or nothing does.

An install has this when its capabilities document has `admin.bundle_functions`. An older one
reads the rest of the bundle and leaves its functions out.

### Sign-in settings

`auth/config.json` holds the sign-in settings of a project under the names of the management
API. Only an export of the whole project has it.

- **No secret travels.** An import that finds one in the file refuses the bundle. Mail server,
  SMS service, captcha, test codes, company sign-in and hooks that call an address are set on
  each install. A text that nobody changed is left out.
- **Addresses stay.** `SITE_URL`, `URI_ALLOW_LIST` and the addresses for passkeys are only
  taken by an install that has none, and never one that starts with `localhost`.
- **A sign-in service**, such as Google, arrives switched off, and `missing_secrets` names what
  to enter. One that has its secret on the install already stays entirely as it is, so that a
  folder never sends that secret to another address.
- **A hook** arrives when it calls a database function that the install has after the import.
- **Importing.** With `mode=create` a setting that somebody chose on the install stays.
  `mode=replace` takes the one from the bundle.

- **Who may change them.** Only owners and administrators. The service key alone names the
  settings under `waiting` and changes none. Send an access token that may manage projects along
  with it, as `X-Socket-Access-Token`. One that is not valid or may not do that stops the import
  before anything is written.

The answer says what happened, and a dry run says it before:

```json
"auth": {
  "changed": ["JWT_EXP"], "waiting": [], "kept": ["SITE_URL"],
  "left_out": [{ "name": "SMTP_HOST", "why": "It is set on each install" }],
  "missing_secrets": ["EXTERNAL_GOOGLE_SECRET"]
}
```

An install has this when its capabilities document has `admin.bundle_auth`. An older one leaves
the settings out, and a bundle without the file changes none.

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
node conformance/bundle.mjs push ./my-project --functions # only the server functions, over those that are there
node conformance/bundle.mjs diff ./my-project             # what differs between the two

# Sign-in settings need an access token of an owner or administrator too (Account, Access Tokens)
export SOCKET_ACCESS_TOKEN=sbp_...
node conformance/bundle.mjs push ./my-project --sign-in   # only the sign-in settings
```

The dashboard has no button for folders. `push` says what it changed, what stayed, what was left
out and what is missing.

The folder can be committed to git. Files and folders whose name starts with a dot are never
sent, so a `.env` beside a function stays on your computer.

### What differs between a folder and an install

`diff` says what the folder has and the install does not, what is there in both and differs,
and what only the install has. It names the tables and columns whose rows would be lost if the
install became like the folder, and what `push` and `push --replace` would do. It only reads:
the install exports itself, and answers which tables have rows.

- `--json` prints the same facts for a program: `added`, `changed`, `removed`, `would_drop`,
  `push`, `missing_secrets` and `left_out`.
- `--exit-code` ends with 2 when something differs, for a check in CI.

Databases write one condition in different ways. `diff` compares what a condition says, not how
it is written. Where it cannot tell, and the two come from different editions, it says so with
`"may_be_the_same": true`. Rows, users and uploaded files are not compared. Database functions,
triggers, views and grants are compared when both sides have `schema/postgres.sql`.

## What is not in the contract yet

- The schedules and logs of server functions.
- Triggers on `auth.users` and policies on `realtime.messages`. `schema/postgres.sql` holds the
  project's own schemas, and `mode=replace` drops what depends on them. Apply such a trigger
  again after the import.
- The AI data (`ai` schema: knowledge bases, agents, workflows).
