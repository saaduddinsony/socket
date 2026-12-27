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

Webhooks, requests from SQL, sign-in hooks, sign-in providers and functions in TypeScript reach the
internet only, and the project itself. A shared host's inner network belongs to its other customers too. On a server of
your own, name the places inside that Socket may reach, such as a Keycloak next to it:

```
php /path/to/socket/system/artisan.php socket:allow keycloak:8080
```

`--remove` takes a place off the list, and the command alone shows it. `SOCKET_ALLOW_LOCAL_REQUESTS`
in the environment holds such places too. A mail server may be anywhere, since most hosts have
theirs inside.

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
sign-in. Set up again there what needs a secret or speaks for the first project: the mail server, sign-in
with other services, auth hooks and captcha.

**Functions** in TypeScript run where Deno is there. Elsewhere they are kept and exported unchanged, and
functions in PHP can be switched on. A function in PHP can read everything this installation holds:
every project's data, keys and passwords, and the other files of your hosting account. No rule holds it
back from the server's own network either. So only an owner switches them on, and only an owner who is
signed in to the dashboard writes them. No other role, no access token and no key of a project can. One
that came with an import or a restore waits until an owner lets it run, and in a branch or a restored
copy they are switched off. The switch in the dashboard comes with the next version.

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

Company sign-in (SAML), sign-in by phone or wallet, an S3 address, vector search on MySQL
and MariaDB, agents and the other AI features, and alerts. The dashboard of this edition does not show
them, and what belongs to sign-in cannot be switched on.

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
