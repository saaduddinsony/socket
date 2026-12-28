# Socket on shared hosting

Socket runs in two editions. The full edition is a set of Docker containers for a server of your
own. The PHP edition, in [`editions/laravel`](../editions/laravel), is one Laravel application for
hosts that give you PHP and a database and nothing else: cPanel, 20i, Plesk and others. The same
package runs on a VPS or a dedicated server, on ARM and on Intel or AMD.

An app sees no difference. It keeps supabase-js and changes only the address and the key.

## What it needs

- PHP 8.3 or newer with `pdo_mysql` or `pdo_pgsql`, `mbstring`, `openssl` and `curl`. With `gd`, pictures can be resized.
- One database: MariaDB 10.6, MySQL 8.0.16 or Postgres 14, or newer.
- One cron entry, for scheduled jobs.

No shell, Composer, Node or Docker on the host.

## Installing and updating

Upload the zip, extract it, open its address and follow the page. A newer version is uploaded over
the old one: the database, files, settings and keys lie outside the program and stay.

The setup page asks for a code that stands in a file on the account, so that nobody else can finish
an installation that you have begun. Once Socket is installed, the page is shut.

### Where the owner's data lies

Settings, uploaded files and the log lie in one folder beside the website, `.socket-…` in your home
folder. Where a host lets Socket write only inside the website, it is `data-…` in Socket's own
folder. Part of its name is random, and settings and log begin with a line that keeps a web server
from showing them.

Apache and LiteSpeed close the program's folders by the `.htaccess` files in the package. nginx does
not read those, so the program consists only of PHP files, which show nothing when they are opened.
The setup page asks the web server for files that must stay closed, and does not install while one
of them opens. On your own server with nginx, add this, with the folder that Socket lies in:

```nginx
location ^~ /socket/data- { return 404; }
location / { try_files $uri $uri/ /socket/index.php?$query_string; }
```

If Socket cannot write to its folder, or the account's disk space is used up, it says so on the page
and works again as soon as it can.

### Scheduled jobs

The last page of the setup shows the command for the host's cron entry, to run once a minute. With
the folder that Socket lies in it is:

```
php /home/account/public_html/socket/system/artisan.php socket:cron
```

### Behind Cloudflare or a proxy

Limits on tries of a password or a code count by the visitor's address. Behind Cloudflare Socket
takes the address that Cloudflare names. For a proxy of your own, set `SOCKET_PROXY` in the
environment to its address or range, since a header alone could be sent by anybody.

### Your own network

Webhooks, requests from SQL, sign-in hooks, sign-in providers, alerts, functions in TypeScript, the
addresses that documents are taken from, and everything an agent calls reach the internet only, and the project
itself. A shared host's inner network belongs to its other customers too. On a server of your own,
name the places inside that Socket may reach, such as a Keycloak next to it:

```
php /path/to/socket/system/artisan.php socket:allow keycloak:8080
```

`--remove` takes a place off the list, and the command alone shows it. `SOCKET_ALLOW_LOCAL_REQUESTS`
in the environment holds such places too. A mail server may be anywhere, since most hosts have
theirs inside.

Alerts go to `https://` addresses only. Where they must go to an address without https,
`socket:allow http` lets them.

## How it works

Everything of a project goes through Socket: the Data API, sign-in, files, live updates and the SQL
editor. You write Postgres SQL on every database.

**On MySQL and MariaDB** Socket translates it. Tables, indexes and foreign keys are real ones. What
MySQL does not have is done by Socket: access rules become part of every query, functions and
triggers in SQL and PL/pgSQL are run step by step, and a script that fails half way is taken back.
What has no translation is refused with the reason, or kept and listed as not running, never
guessed.

**On Postgres** the database does the work itself. A shared host gives one ordinary user and no
right to make roles, so the role of a request is a setting, and row security is forced on every
table and asks for it. A user that passes by row security, such as `postgres`, is refused by the
installer.

A table is closed until a policy opens it, on every database, also when a script turns row security
off.

**Live updates** go over WebSockets where the server lets a program keep running
(`php artisan.php socket:work`). Elsewhere the add-on for supabase-js asks every second or two, with
the same code in the app.

**GraphQL** answers at `/graphql/v1` on every database, with the names that pg_graphql gives, and
through the same access rules. **Message queues** have the functions of pgmq.

**Backups** are made once a day by the cron entry, and on request. One holds the tables, users,
files, functions and settings of a project. It can be restored, and a restore can be taken back.
The project answers during a restore, and anything written while it runs is replaced: choose a quiet moment.
The data from just before the restore is kept, and brings the project back to where it was.

A project restored as a new one, and a branch, take over the settings of the data API, of storage and of
sign-in. Set up again there what needs a secret or speaks for the first project: the mail server,
sign-in with other services and with companies, texts, auth hooks and captcha.

**Functions** in TypeScript run where Deno is there. Elsewhere they are kept and exported unchanged, and
functions in PHP can be switched on. A function in PHP can read everything this installation holds:
every project's data, keys and passwords, and the other files of your hosting account. No rule holds it
back from the server's own network either. So only an owner switches them on, on the Functions page, and
only an owner who is signed in there writes them. No other role, no access token and no key of a project
can. One that came with an import or a restore waits until an owner has read it there and lets it run,
and in a branch or a restored copy they are switched off.

A function in TypeScript reaches the internet and its own project, and nothing else inside. That needs
Deno 2.9 or later. A place without a port that you allow, as in `socket:allow mailer`, is open to
functions as a whole machine; one with a port is for Socket's own requests only. The Deno of today
cannot be kept out of a range of IPv6 addresses. So where the server has an address in an inner network
of IPv6 (fc00::/7), functions in TypeScript do not run until you allow it with `socket:allow ipv6`. That
turns them on, and lets them reach that network. Even without such an address, IPv6 leaves the neighbours
on the server's own local network within their reach. So functions in TypeScript do not belong on a server
that shares its local network with machines you do not trust.

## Access tokens, the command line and AI tools

An owner makes access tokens under Account > Access Tokens, for some projects or for all, with one of
four levels: read, write, secret keys, or everything. A token never may do more than the role that its
maker has now, and it ends when that person is removed from the team. It is shown once.

A token that only reads runs SQL and sees the rows of every table. The database keeps password hashes,
two-step seeds, one-time codes and keys from it. SQL that you wrote with a key in it, such as the header
of a webhook or the command of a scheduled job, it can read.

**The Supabase command line** works with the address and a token, as in [its guide](supabase-cli.md):
listing and linking projects, `gen types`, `db query`, secrets, and functions with `--use-api`. Tested
with version 3.8.

```bash
curl -o socket.yaml https://example.com/socket/v1/cli/profile.yaml
export SUPABASE_PROFILE=$PWD/socket.yaml SUPABASE_ACCESS_TOKEN=sbp_...
supabase projects list
```

`db push`, `db pull`, `db diff` and `migration list` connect to Postgres itself, which a shared host does
not offer. Migrations can go through the management API instead, which runs each one whole or not at all:

```bash
jq -n --rawfile query supabase/migrations/20260101_books.sql '{name: "books", $query}' |
  curl https://example.com/socket/v1/projects/default/database/migrations \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H 'Content-Type: application/json' -d @-
```

**AI coding tools** connect to `/mcp`, or to `/projects/<ID>/mcp` for another project, with a token. The
address only reads unless it says `?read_only=false`, and a token that only reads cannot be talked into
more. Signing such a tool in without a token, by a page that asks for consent, is not there yet.

## Signing people in

Email and password, links and codes by mail, other services such as Google, passkeys and a second step
work as in the full edition. So do these:

- **By phone:** a code as a text, or through WhatsApp with Twilio. Choose who sends it under
  **Authentication > Sign In / Providers > Phone**: Twilio, Twilio Verify, MessageBird, Textlocal or Vonage. Each
  text costs you money, so look at **Rate Limits**: one number gets one a minute, and all together 30
  an hour, unless you change that. Numbers for trying things out get no text and a code that you choose.
- **A second step by phone**, beside the one with an app.
- **Through a company (SAML 2.0):** Okta, Microsoft Entra, Google Workspace and others. Switch it on under
  **Authentication > Company SSO**, give the two addresses there to the company, and enter the company's
  metadata and email domains. Your app calls `supabase.auth.signInWithSSO({ domain })`. Such a person has an
  account of their own, also when somebody signed up with the same address before. Socket accepts answers
  that are signed with RSA and SHA-256 or stronger. When one is refused, the log says why. PHP needs the
  extension `dom` for it, which nearly every host has.
- **Hooks:** a function in the database or an address of yours can send the mails and texts, add to the
  access token, hear of new users, and decide about each try with a password or a second step. A hook
  that does not answer within 5 seconds lets nobody in.
- **Mails about changes:** a new password, address or phone, or another way to sign in, if you switch
  them on under **Email Templates**.

Somebody who asks for a code and never confirmed their address or phone before gets the account without
the password that it had. Whoever set that may have signed up with an address that is not theirs.

## Issues and alerts

Every minute Socket looks at its own work: whether the cron entry runs, whether there is room to write
files, the connections to the database, the backups, the certificate, and the errors in the logs. What is
wrong stands under **Observability > Issues** until it is over. Give a webhook, such as one of Slack or
Discord, or email addresses there, and you hear of each problem once when it begins and once when it is
over. Where the cron entry stopped, a visit to your app does the looking.

## AI agents

An agent has a model, instructions and tools. Make one under **AI > Agents**, and talk to it under
**Runs**, where each step, its cost in tokens and what a tool answered can be seen. The models are those
of OpenAI, Anthropic, Google and OpenRouter, with your own keys, which are kept under **Settings > LLM
Provider Keys**, sealed. Nothing runs on the host but the conversation itself, so a small plan is enough.

- **Tools:** read and write chosen tables, read and write files, ask an address on the web, search the web
  and read a page. Addresses of the host itself and of its network are refused. You can add tools of your
  own, by address, and MCP servers. An agent sees no table until you choose it. A run says which of its
  tools could not be used, and why, such as an MCP server that is away.
- **Hooks:** rules, or an address of yours, look at a question, at each use of a tool and at the answer,
  and let it pass, change it, stop it, or wait for somebody's yes.
- **From an app:** `POST /api/agents/<agent>/run/stream` with the service key, from a server and never from
  a browser. Another project's address begins with `/projects/<ID>/api`. The addresses and the events are
  those of the full edition.

A run goes on when the reader leaves, and is kept. Between the words Socket sends a sign of life, so that a
web server does not end a quiet connection. A host that collects a whole answer before it passes it on
shows the answer in one piece: the plain address, `/run`, suits it as well, but it has no tools. A host
that ends a program after a fixed time ends a long run with it. The run is then marked as failed, and what
it had said and done stays.

A backup holds the agents, the conversations and the sealed keys. A branch begins without them.

## Sources and knowledge bases

Upload documents under **AI > Sources**, or name pages of a website, a page whose links to follow, a
sitemap or a file in Storage. Put them into a knowledge base, and give that to an agent, or search it
from your own server. The addresses are those of the full edition.

- **Files:** PDF, Word, Excel, PowerPoint, text, Markdown and pictures, up to 50 MB each.
  Socket reads their text itself, in PHP, and sends it nowhere. Scanned pages and pictures have no text:
  the Vision Analysis Model looks at those, with your provider key. You can switch that off for each file.
- **Search:** by meaning, by words, or both. A model of OpenAI, Google or OpenRouter turns each piece of a
  text into numbers, and Socket keeps and compares them in your own database, with no extension. Among
  20,000 pieces, some 5,000 pages, a search took 0.02 seconds on Postgres and half a second on MariaDB
  and MySQL when we measured it. It grows with the number of pieces, so for hundreds of thousands take
  Postgres.
- **Citations:** a run with `citations_enabled` says which document and which page each statement rests on.
- **Pages that a script draws** in the browser have no text of their own. With a key of Firecrawl under
  **Settings > Tools** such pages are read too.

A document is worked on in small steps between visits, and by the cron entry, so no request has to last
long, and a step that the host ended is taken up again where it was. A busy provider is asked again later.
Searching by the structure of a document or by a graph, filling a form of yours from documents, rerankers
and questions that a model rewrites are parts of the full edition.

## Branches

A branch is a copy of a project to try a change in: its own tables, sign-ins, keys and files, at an
address of its own. It starts with the structure of the project (tables, functions, policies, buckets,
queues and sign-in settings) and none of its rows, unless you ask for them. Scheduled jobs, secrets and
functions written in PHP or TypeScript stay behind, so that nothing runs or is sent twice.

**Review and merge** shows every change the branch would make to production, and asks for a yes to each
that deletes or converts data. A backup is made first. Then all of the changes are made, or none.
Changes made in production meanwhile stay, and **Update from production** brings them to the branch.
Where both changed the same thing, you choose. Rows never travel with a merge.

A merge carries tables, columns, rules, indexes, views, functions, triggers, policies, permissions, list
types, sequences, live updates, queues and storage buckets. It leaves a bucket that is gone from the
branch, because its files would go with it, and says so.

On Postgres a branch needs a database of its own, which Socket makes if the database user may do that
(the right `CREATEDB`). Branches for pull requests on GitHub are not there yet.

## What is different

- Whoever has the password of the MySQL database can read past the access rules, because MySQL does
  not know them. On Postgres they hold for everybody who comes through Socket.
- A change made in phpMyAdmin or phpPgAdmin does not run Socket's triggers on MySQL and is not
  announced to live updates there.
- On Postgres a view shows a visitor only the rows that the policies of its tables let through, as
  if it were made with `security_invoker`.
- On Postgres each project after the first needs a database of its own.
- Statements about roles inside a `DO` block are carried out when the block has ended.
- There is no direct Postgres address, so tools that need one do not work with a shared host.
- `pg_dump` by the database user itself stops at the forced row security. The host's own backups, and
  the export in the dashboard, are not affected.

### Not there yet

Sign-in with a wallet, being a sign-in provider for other apps, an S3 address, vector search on MySQL
and MariaDB for your own tables, workflows, orchestrations and the Project Copilot. The dashboard of
this edition does not show them, and what belongs to sign-in cannot be switched on.

Agents that run code, analytics buckets, read replicas and going back to any minute need a server of
your own, with the full edition.

The document at `/socket/v1/capabilities` says for each feature of an install whether it is there.

## Limits of a shared host

The host caps time, memory and the number of requests at once. Uploads of any size work, because
Socket reads them in pieces past PHP's own limits. A busy app will outgrow such a host. It is then
exported under Settings and imported on a server of your own, with either edition.

## Building the package

```bash
cd editions/laravel
composer install
./dashboard/build.sh /tmp/dashboard      # the dashboard as plain files, needs Node 22 and pnpm
./build.sh /tmp/package 5 /tmp/dashboard # writes socket-php-<version>-5.zip, and never the same number twice
```

## Tests

```bash
# Attacks on an install: it is installed for the test, in a database whose name says "test"
SOCKET_TEST_DB=mysql://user:password@127.0.0.1:3306/socket_test node --test --test-concurrency=1 editions/laravel/tests/live/*.test.mjs
```

The [conformance suite](../conformance) runs against it as against any other edition.
