# Socket conformance suite

One test run that checks an install against the [Socket contract](../docs/socket-contract.md):
the Data API, row security, Auth, Storage and Realtime as `@supabase/supabase-js` uses them,
then the capabilities document, the admin API and the project bundle.

It runs against any Socket install over HTTP. It does not need the source code of the
install, and it is the same run for every edition.

## Running it

It needs Node 22 and pnpm.

```bash
cd conformance
pnpm install

export SOCKET_URL=http://localhost:8000
export SOCKET_ANON_KEY=...      # ANON_KEY from .env
export SOCKET_SERVICE_KEY=...   # SERVICE_ROLE_KEY from .env

pnpm test      # run every check
pnpm report    # write the pass list to results/<edition>.md and .json
```

`SOCKET_ACCESS_TOKEN` is optional: a read-only access token for all projects, made in the
dashboard under Account, Access Tokens. With it the suite also checks what the Supabase
CLI and AI tools get. Without it those checks are reported as not offered.

`SOCKET_DASHBOARD_USERNAME` and `SOCKET_DASHBOARD_PASSWORD` are optional too: the dashboard
login. With them the suite approves an app the way a person would and checks the whole of
"Sign in with Socket". Sign-in needs HTTPS or localhost, so against an install on plain
HTTP those checks are reported as not offered.

For a project with its own stack, add `/projects/<ref>` to `SOCKET_URL` and use that
project's keys.

**Run it against a test project, never against one with real data.** The suite creates
tables, functions and policies named `conf_*` in the `public` schema, a schema named
`conf_bundle`, policies named `conf_*` on `storage.objects` and `realtime.messages`, buckets
and server functions named `conf-*`, schemas named `conf_folder`, `conf_beside` and `conf_shape`, and users at `@conformance.test`. It drops and
creates them again on every run.

An install from before the admin API has no way to load the test project over HTTP. For
such an install only, also set `SOCKET_DB_URL` to its Postgres address.

## How to read the result

Each check is one sentence that says what an app can rely on. A check has one of three
results:

- **pass**
- **FAIL**: the install answers differently from the contract.
- **not offered**: the check is for something the install's capabilities document says it
  does not have, such as public signup when it is turned off. This is not a failure.

## What is in here

```
fixture/schema/postgres.sql   the test project
fixture/doors/                a small project with row rules, and what PostgREST and Postgres answer about it
fixture/shape/                one of each kind of view, and folders with them as each edition writes them
tests/rest.test.mjs           Data API: reading, filters, writing, related tables, row security, functions
tests/auth.test.mjs           Auth: users, passwords, tokens, links, signup settings
tests/storage.test.mjs        Storage: buckets, files, policies, signed addresses, images
tests/doors.test.mjs          the ways round a project's row rules, as a visitor and as two people signed in
tests/realtime.test.mjs       Realtime: broadcast, presence, table changes, replay of missed messages
tests/socket.test.mjs         capabilities, admin API, project bundle
tests/bundle.test.mjs         the bundle as a folder: what differs, server functions, sign-in settings, what an import leaves as it is
tests/shape.test.mjs          what a move keeps: views and whose rights they look with, row rules, rights
tests/ai.test.mjs             AI routes: only the service key is let through
tests/tools.test.mjs          management API and MCP: who is let in, read only by default
tests/sign-in.test.mjs        Sign in with Socket: what apps are told, who can approve, a sign-in from start to end
tests/functions.test.mjs      Server functions: calling, tokens, secrets, deploying again, what a function cannot see
src/                          clients, capabilities and set-up shared by the tests
bundle.mjs                    moves a project bundle between an install and a folder, and tells them apart
```

## Adding a check

Write it against `supabase-js` wherever the library has a method, and name it as a fact
about the install: "a signed address stops working when its time is up". If the check
needs a feature that an edition may lack, start it with
`await requires(context, '<feature>')`, using a feature name from the capabilities document.
