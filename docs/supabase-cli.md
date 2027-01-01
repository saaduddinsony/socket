# The Supabase CLI and AI tools on Socket

Socket answers the [Supabase CLI](https://github.com/supabase/cli) and AI coding tools
that speak MCP. Both sign in with an **access token** you create in the dashboard.

- [Access tokens](#access-tokens)
- [The Supabase CLI](#the-supabase-cli)
- [AI tools over MCP](#ai-tools-over-mcp)
- [Agent skill](#agent-skill)
- [The management API](#the-management-api)

The same API answers Terraform: see [terraform.md](terraform.md).

Checked with Supabase CLI 3.8.0.

## Access tokens

Create one under **Account, Access Tokens**. For each token you choose:

| | |
| --- | --- |
| **Access** | *Read only* (the default), *Read and write*, *Read, write and secret keys*, or *Manage projects* |
| **Projects** | All projects, or only the ones you tick |
| **Expires** | A date, or never |

The token is shown once. Socket stores only its SHA-256 hash, so nobody can read a
token back out of the database, including you. Deleting a token stops it at the next
request, and ends any database login the CLI was given with it.

A token limited to some projects cannot tell whether other projects exist: they answer
"not found", the same as a project that was never created.

What each level allows:

| Permission | Read only | Read and write | With secret keys | Manage projects |
| --- | --- | --- | --- | --- |
| `projects_read`: name, status, addresses, the anon key | yes | yes | yes | yes |
| `database_read`: generated types, read-only SQL, migration history | yes | yes | yes | |
| `database_write`: SQL that changes things, migrations, `db push` | | yes | yes | |
| `api_keys_read`: the service role key and secret keys, and what those keys open: server functions and their secrets | | | yes | yes |
| `projects_write`: create, rename and delete projects | | | | yes |
| `settings_write`: read and change the settings of Auth, the Data API and storage | | | | yes |
| `api_keys_write`: create, rename and delete API keys | | | | yes |

*Manage projects* is for tools that set a server up, such as [Terraform](terraform.md). It
runs no SQL and gets no database login. Give it away as carefully as the dashboard password:
it can delete projects and read their secret keys. Tokens made before it existed gained
nothing from it.

A read-only database connection (the one behind `db query --remote --read-only`, the
default MCP, and an app signed in read-only) reads a project's tables, but not the data
that unlocks accounts or access: the password and token columns of `auth.users`, the
session, token and key tables, the workflow tables, and the migration SQL (the
`statements` column of `supabase_migrations.schema_migrations`). The rest of each of
those rows stays readable. Name the columns you need rather than `select *`, so a query
is not refused for a closed one. A view or materialized view over closed data is closed to
a read-only connection too, since a view reads with its owner's rights, whether it reads a
closed column by name or through the whole row. What cannot be recognised, because the
closed value has been copied into an open-looking place, is: a SECURITY DEFINER function
that returns closed data, a materialized view or table physically filled from such a
function or from closed data, and a default, trigger or expression that writes a closed
value into an open column. Grant execute on such a function, and let such a copy be made,
only for roles you would trust with the data itself. One timing note: a read-only login
keeps whatever a view granted it until the next read-only login is created, which re-runs
the grant check and drops a view that has since been changed to expose closed data; closing
that gap the instant the view changes would need a DDL event trigger, which this does not
add, and changing a granted view needs rights over that view in the first place.
Give a token to a tool only if you would let that tool see the data it can read.

With a read-only token the CLI does only some of its commands: `link`, `projects list`,
`gen types`, and `db query --remote --read-only`. `migration list`, `db pull`, `db diff`,
`db push` and `db dump` all need a token with `database_write` — the CLI opens a
write-capable connection for them and does not fall back to a read-only one.

Tokens created by earlier versions (they start with `skt_`) keep working with full
access to all projects. The Supabase CLI does not accept them; create a new one for it.

## The Supabase CLI

### Set up

```bash
# 1. Tell the CLI where your server is (the file holds addresses, no secrets)
curl -o socket.yaml https://socket.example.com/v1/cli/profile.yaml
export SUPABASE_PROFILE=$PWD/socket.yaml

# 2. Use an access token
export SUPABASE_ACCESS_TOKEN=sbp_...

# 3. Find your project and link it
supabase projects list
supabase init                      # once per code folder
supabase link --project-ref <ID from the list>
```

Use the address you open the dashboard at. `--profile ./socket.yaml` on a single
command does the same as the `SUPABASE_PROFILE` variable.

The CLI only takes project IDs of twenty lowercase letters. A project created in the
dashboard has such an ID already. The first project's ID is `default`, so it also
answers to a twenty-letter form, which is the one `supabase projects list` shows.

### What works

| Command | Needs | Notes |
| --- | --- | --- |
| `supabase projects list` | read | Only the projects the token may reach |
| `supabase link` | read | |
| `supabase gen types --linked` | read | `--schema public,storage` to choose schemas |
| `supabase db query --linked "select ..."` | read | A read-only token runs as a read-only database login of its own, for an hour |
| `supabase db query --linked` with changes | write | |
| `supabase db push` | write and a database connection | See below |
| `supabase db pull`, `supabase db diff` | write and a database connection | Also need Docker on your computer, as on Supabase |
| `supabase migration list --linked` | write and a database connection | The CLI opens a write-capable connection; a read-only token is refused |
| `supabase functions list` | read | |
| `supabase functions deploy --use-api`, `download`, `delete` | secret keys | See "Server functions" below |
| `supabase secrets list` | read | Names only. Socket never sends a value or its digest back |
| `supabase secrets set`, `unset` | secret keys | |
| `supabase domains create`, `get`, `reverify`, `activate`, `delete` | read to look, secret keys to change | See "Custom domain" in Project Settings for what DNS needs |
| Branches, network bans, SSO, backups | | Not offered through this API |

Commands that work on your own computer (`supabase start`, `supabase migration new`,
`supabase db reset` without `--linked`) do not talk to Socket and work as always.

### Server functions

```bash
supabase functions deploy hello --project-ref <ID from the list> --use-api
supabase secrets set STRIPE_KEY=... --project-ref <ID from the list>
```

This was tested with version 3.8 of the CLI, which also takes `--remote=<ID>` for the project.

`--use-api` sends the files as they are. Without it the CLI may build a bundle for Supabase's
own servers first, which Socket refuses with this advice. Files your function imports from
beside its folder, such as `_shared/`, come along, and so do `deno.json` and `import_map.json`.
Files that are not text are refused.

In a project created after the first one, switch **Server functions** on under Settings >
General. What you deploy before that is kept and runs once it is on. When several functions
are deployed at once, each one is live as soon as it has arrived, not all at the same moment.

Changing a function needs a token with secret keys, because a function runs with the
project's service role key.

### Commands that connect to the database

`db push`, `db pull`, `db diff` and `migration list` open a Postgres connection from
your computer to the server. A fresh Socket install does not accept such connections
from outside: the database listens on the server itself only. Two ways to make them work:

**An SSH tunnel** (nothing to change on the server):

```bash
ssh -N -L 54329:127.0.0.1:5432 you@your-server &
supabase db push --db-url "postgresql://postgres:<POSTGRES_PASSWORD>@127.0.0.1:54329/postgres"
```

**A public database address** (no password to hand out):

1. Open port 5432 of the database to the addresses that need it, and point a host name
   at the server. Limit the port in your firewall; do not open it to everyone.
2. Set `SOCKET_DB_PUBLIC_HOST=db.example.com` in `.env` and run `docker compose up -d studio`.
3. Run `supabase link` again, then `supabase db push`.

With the second way the CLI asks Socket for a database login. Socket creates one that
is valid for an hour (`cli_login_...`), so nobody needs the database password, and the
login disappears when the token is deleted. The CLI warns that the connection is not
encrypted unless you have set up TLS for Postgres yourself.

For now this covers the first project. A project with its own stack has no database
address outside the server yet; use `gen types` and `db query` there, which need none.

**Roles in a pulled migration.** The first `db pull` of a project writes down every database role that
Supabase's own projects don't have: yours, the logins of AI agents, and `socket_net_cron`, the group
that may send requests and schedule jobs. Another Socket project has that group already. Write its
`CREATE ROLE "socket_net_cron" ...` line in the migration like this once, and it runs anywhere:

```sql
do $$ begin
  if not exists (select from pg_roles where rolname = 'socket_net_cron') then
    create role socket_net_cron nologin;
  end if;
end $$;
```

## AI tools over MCP

Every project has its own MCP address. Open the project, choose **Connect**, then
**MCP**; the page writes the configuration for Cursor, Claude Code, VS Code, Codex and
Gemini CLI.

| Project | Address |
| --- | --- |
| The first project | `https://socket.example.com/mcp` |
| Any other project | `https://socket.example.com/projects/<ID>/mcp` |

Send an access token as `Authorization: Bearer sbp_...`. A tool that can only send a key in
a header of its own may use `x-api-key: sbp_...` or `apikey: sbp_...` instead.

**The server is read only by default.** SQL then runs under a login of its own that
cannot change anything, so this holds whatever a model decides to try. To let a tool write, add
`?read_only=false` to the address **and** use a token with *Read and write*. A read-only
token asking for `read_only=false` is refused. Earlier versions wrote unless told not
to; if you relied on that, add `?read_only=false`.

`?features=database,development` limits the tools on offer (`docs`, `database`,
`development`, `debugging`).

The service role key of a project also works on that project's address, with full access.
Prefer a token: it can be read only, limited to one project, and revoked alone.

Results of SQL are data from your users. The MCP server marks them as untrusted, and a
well-behaved tool will not follow instructions found in them, but a read-only token is
what actually limits the damage.

## Agent skill

The `socket` skill in the [socket-claude-plugin](https://github.com/saaduddinsony/socket-claude-plugin) repository
(`plugin/skills/socket/SKILL.md`) teaches a coding agent how to
work on a Socket project: connect read only, change the schema through migrations, write
row level security policies, and keep the service role key out of client code. Two more
skills sit next to it: a row level security review and connection setup.

In Claude Code, install them together with the connection as a plugin:

```text
/plugin install socket-baas --marketplace saaduddinsony/socket-claude-plugin
```

For another agent, copy the folders under `plugin/skills/` of that repository into its skills folder.



## The management API

The CLI talks to `/v1/...` on your server. You can call it yourself:

```bash
curl -H "Authorization: Bearer sbp_..." https://socket.example.com/v1/projects
```

| Route | Needs |
| --- | --- |
| `GET /v1/cli/profile.yaml` | nothing (addresses only) |
| `GET /v1/profile` | `projects_read` |
| `GET /v1/organizations` | `projects_read` |
| `GET /v1/projects` | `projects_read` |
| `GET /v1/projects/{ref}` | `projects_read` |
| `POST /v1/projects` | `projects_write`, and a token for all projects |
| `PATCH`, `DELETE /v1/projects/{ref}` | `projects_write` |
| `GET /v1/projects/{ref}/health?services=` | `projects_read` |
| `GET /v1/projects/{ref}/api-keys`, `.../{id}` | `projects_read`; secret keys only with `api_keys_read`, whole with `?reveal=true` |
| `POST /v1/projects/{ref}/api-keys`, `PATCH`, `DELETE .../{id}` | `api_keys_write` |
| `GET`, `PUT /v1/projects/{ref}/api-keys/legacy` | `projects_read`, `api_keys_write` |
| `GET /v1/projects/{ref}/types/typescript?included_schemas=` | `database_read` |
| `POST /v1/projects/{ref}/database/query` | `database_read`; changes need `database_write` |
| `POST /v1/projects/{ref}/database/query/read-only` | `database_read` |
| `GET /v1/projects/{ref}/database/migrations` | `database_read` |
| `POST /v1/projects/{ref}/database/migrations` | `database_write` |
| `GET /v1/projects/{ref}/custom-hostname` | `projects_read` |
| `POST /v1/projects/{ref}/custom-hostname/initialize`, `/reverify`, `/activate` | `api_keys_read` |
| `DELETE /v1/projects/{ref}/custom-hostname` | `api_keys_read` |
| `GET /v1/projects/{ref}/functions`, `.../{slug}` | `projects_read` |
| `POST /v1/projects/{ref}/functions/deploy?slug=`, `PUT .../functions`, `PATCH`, `DELETE .../{slug}`, `GET .../{slug}/body` | `api_keys_read` |
| `GET /v1/projects/{ref}/secrets` | `projects_read` (names only) |
| `POST`, `DELETE /v1/projects/{ref}/secrets` | `api_keys_read` |
| `POST /v1/projects/{ref}/cli/login-role` | `database_write`, or `database_read` with `{"read_only": true}` |
| `GET /v1/projects/{ref}/config/database/pooler` | `projects_read` |
| `GET`, `PATCH /v1/projects/{ref}/config/storage` | `projects_read`, `settings_write` |
| `GET`, `PATCH /v1/projects/{ref}/postgrest` | `projects_read`, `settings_write` |
| `GET`, `PATCH /v1/projects/{ref}/config/auth` | `settings_write` (secrets are never given back) |
| `GET /v1/projects/{ref}/billing/addons` | `projects_read` (always empty) |
| `GET /v1/projects/{ref}/branches` | `projects_read` (always empty) |
| `POST /v1/projects/{ref}/network-bans/retrieve` | `projects_read` (always empty) |

`{ref}` is the project's ID in either form. Answers follow the shapes of Supabase's
management API. Every other route of that API answers `501` with a sentence saying it
is not offered. Without a valid token every route answers `401`, whether it exists or not.

This API is separate from the [Socket contract](socket-contract.md) (`/socket/v1`),
which is called with a project's own keys and is the same on every Socket edition.
