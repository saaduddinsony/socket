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

From package 50 on, the dashboard says when a newer package is out, and an owner can install it with
the button under **Updates** of the organization. Nothing is updated without that press. Socket then

1. makes a backup of every project, and goes on only when all of them are done,
2. downloads the package from this repository's releases on GitHub and compares it with its checksum,
3. unpacks it beside the program that runs, and lets the two change places once no request uses the old one,
4. tries the new one with the first request, while all others wait, and brings the old one back if it
   doesn't start.

It works in short pieces, so a host may stop it at any moment: the open page, the cron entry or the
next visitor goes on from there. It needs about 400 MB of room for a while, PHP's `zip` and `curl`, and
a host that lets PHP reach GitHub and write to its own folder. Where something is missing, the page says
what, and the way by hand stays.

Socket looks for new packages about three times a day. GitHub learns nothing but your server's address.
`SOCKET_UPDATE_CHECK=false` in the environment turns that off, and the button with it.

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
of them opens. On your own server with nginx, let PHP-FPM run every address that ends in `.php`, so that none of
these files is ever handed out as text, and add this, with the folder that Socket lies in:

```nginx
location ^~ /socket/data- { return 404; }
location / { try_files $uri $uri/ /socket/index.php?$query_string; }
```

If Socket cannot write to its folder, or the account's disk space is used up, it says so on the page
and works again as soon as it can.

**To move to another hosting account**, take along the database, the folder `socket` and this folder, and enter
the new database login in its `config.php`, and the address if it changes. Socket finds the folder beside the
new website by itself. `config.php` holds the keys: without it nobody can read the Vault, encrypted backups,
sealed keys or the activity log any more. Keep a copy of it in a safe place.

### Scheduled jobs

The last page of the setup shows the command for the host's cron entry, to run once a minute. With
the folder that Socket lies in it is:

```
php /home/account/public_html/socket/system/artisan.php socket:cron >/dev/null 2>&1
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

A copy of each backup can go to a bucket of your own, at Amazon S3, Cloudflare R2, Backblaze B2 or any other
service that speaks S3: enter it under **Database > Backups**. The copy is sealed on your host before it leaves. So
keep the backup key that the page shows somewhere else too: without it nobody opens the copy, not even you.
An uploaded file goes there once, however many backups hold it.

**Uploaded files** can live in such a bucket as well, when the space of the plan runs out. Move them there, or back,
under **Storage > Settings**, while the app goes on. An upload lands on your host first and moves after its answer.

**Programs that speak S3**, such as the AWS command line, rclone and Cyberduck, reach a project's files at
`/storage/v1/s3`, with an access key from **Storage > Settings**. Such a key may do everything with the files.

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

A token that only reads runs SQL and sees the rows of all your project's own tables. The database keeps password hashes,
two-step seeds, one-time codes and keys from it, and also scheduled commands, the code of functions, what
goes to other services, the activity log and saved queries. What you write into a function in the database,
a trigger or a policy, it can read, and a webhook is such a trigger. Put keys into the Vault instead.

**Company sign-in.** People can open the dashboard with the account of their company, through any provider that speaks
OpenID Connect: Google Workspace, Microsoft Entra, Okta, Auth0, Keycloak. An owner sets it up under **Organization settings >
Company sign-in**:

1. Make an app for a website at the provider, and give it the redirect address that the page shows.
2. Enter the issuer, the client ID and the client secret, and press **Connect provider**. The secret is encrypted and never
   shown again. **Try it** asks the provider afresh whenever you like.
3. Add a rule for each mail domain of your company, with the role that its people get: read-only or developer. Higher roles
   come by invitation, and a rule never changes the role of somebody who is there.

The provider has to say that it checked a person's mail address. With Google a rule names your Workspace domain too, because
anybody can have a Google account. With Microsoft use the issuer of your own tenant, `https://login.microsoftonline.com/<tenant ID>/v2.0`,
and add the optional claims `email` and `xms_edov` to the ID token of the app.

Owners and administrators sign in with their password, until an owner switches on **Company sign-in may open owners' and
administrators' logins** on the same page. From then on whoever controls their account at the provider can open the dashboard as
them, unless the login has a second step.

A login belongs to one account at the provider, and not to its mail address. The first company sign-in ties them together.
Somebody who gets a new address keeps their login. When another account turns up with the address of a login, it is refused,
and the page shows it to owners: **Let in** is for the same person with a new account. If somebody new has the address, remove
the old login first, and they get one of their own.

Logins with a password go on working, so a provider that fails locks nobody out. Somebody who turned on a second step here signs
in with the password and the code. Whoever you remove from the team stays out until somebody invites them again, also with a new address at the provider. When somebody
leaves the company, remove them here too, because a session lasts up to seven days. A provider inside your own network
has to be allowed with `socket:allow` first, as any place inside does.

**The activity log** names who did what. Owners and administrators read it, and everybody the lines about
themselves. SQL stands in it without its values, so a password that somebody typed there is not in the log.
The lines are encrypted in the database, because developers run SQL there.

**Private queries** in the SQL editor are seen by nobody else in the dashboard. Whoever may run SQL that
changes things works as the owner of the database, though, and can find them in its tables. When somebody
leaves the team, the owner of the server sees what they left.

**The Supabase command line** works with the address and a token, as in [its guide](supabase-cli.md):
listing and linking projects, `gen types`, `db query`, secrets, and functions with `--use-api`. Tested
with version 3.8.

```bash
curl -o socket.yaml https://example.com/socket/v1/cli/profile.yaml
export SUPABASE_PROFILE=$PWD/socket.yaml SUPABASE_ACCESS_TOKEN=sbp_...
supabase projects list
```

Other tools can ask the management API at `/v1/projects/<ID>` too. `/database/context` has the schemas and tables with their
columns, `/database/openapi` describes the API that is open to apps, `/database/migrations/<version>` has the SQL of one migration,
and `/storage/buckets` lists the buckets.

`db push`, `db pull`, `db diff` and `migration list` connect to Postgres itself, which a shared host does
not offer. Migrations can go through the management API instead, which runs each one whole or not at all:

```bash
jq -n --rawfile query supabase/migrations/20260101_books.sql '{name: "books", $query}' |
  curl https://example.com/socket/v1/projects/default/database/migrations \
    -H "Authorization: Bearer $SUPABASE_ACCESS_TOKEN" -H 'Content-Type: application/json' -d @-
```

**Terraform** and OpenTofu keep projects, keys and settings in files, as in [its guide](terraform.md). Checked with
Terraform 1.14 and version 1.13 of Supabase's provider. Here the S3 switch of Storage can be set too. Destroying a project erases its
tables at once, without the 7 days of the full edition, and sets its uploaded files aside. On Postgres a new project needs
a database user that may create databases.

**An app on Vercel** gets the address and the keys of a project with one press, under **Integrations > Vercel**, as in
[its guide](vercel.md). The token is sealed in Socket's settings, and comes into no backup.

**Stripe data** is copied into the schema `stripe` of a project, under **Integrations > Stripe Sync Engine**, with the same tables
as in [its guide](stripe.md). Canceled subscriptions and the lines of checkouts come too. The host's scheduled command does the
copying in portions, so the first copy of a large shop takes a while. Without that command it goes on only while somebody has the
page open or Stripe sends something. Deleting a project ends the connection at once.

**Notebooks** keep queries, charts and notes on one page, as in [their guide](notebooks.md). Here they are kept in the project's own
database, and come into its backups. **Ask** uses the project's own key of an AI provider, and the model that is chosen for the
Copilot.

**AI coding tools** connect to `/mcp`, or to `/projects/<ID>/mcp` for another project, with a token. The
address only reads unless it says `?read_only=false`, and a token that only reads cannot be talked into
more. Without a token, a tool sends you to your dashboard. There you see what it asks for and press Allow, as
[Sign in with Socket](sign-in-with-socket.md) tells. That needs https. **Account > Access Tokens** lists the
connected apps and ends them.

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
- **What an answer tells:** signing up takes equally long whether an address has an account or not, and the answer is the
  same. A rule of your own, such as a trigger or a hook that hears of new users, only sees an address that is new. When it
  refuses single addresses, its refusal says that this one has no account. A rule about a whole mail domain tells nobody that.
- **With an Ethereum or Solana wallet**, by `supabase.auth.signInWithWeb3`. Switch it on beside the other providers.
- **With the tokens of another service:** Clerk, Firebase, Auth0, Amazon Cognito, WorkOS or any that speaks OpenID
  Connect, under **Authentication > Third-party auth**. Their users are signed-in users for your policies,
  whatever role their token names. If the same account there serves other apps too, enter yours under
  **Made for**: only tokens made for it are accepted then. Left empty, the tokens of every app of that account are.
- **Your project as the login of other apps** (OAuth 2.1 and OpenID Connect), under **Authentication > OAuth
  Server**. Register the app there, and make the page on your site that asks for consent.
- **Mails about changes:** a new password, address or phone, or another way to sign in, if you switch
  them on under **Email Templates**.

Somebody who asks for a code and never confirmed their address or phone before gets the account without
the password that it had. Whoever set that may have signed up with an address that is not theirs.

**Authentication > Audit logs** lists sign-ins, new accounts and changed passwords, for developers and above.

## Replacing the signing secret

When somebody may have seen the secret or the `service_role` key of a project, replace them under **Settings > JWT
Keys**, in three steps or at once. [Replacing a signing secret](signing-secret.md) tells how, and what stops. Here a
step counts at once, and nothing restarts. The keys lie in Socket's settings, in no backup, so a restore never
brings an ended key back. ID tokens for other apps have a key of their own and need no key pair.

## Issues and alerts

Every minute Socket looks at its own work: whether the cron entry runs, whether there is room to write
files, the connections to the database, the backups, the certificate, and the errors in the logs. What is
wrong stands under **Observability > Issues** until it is over. Give a webhook, such as one of Slack or
Discord, or email addresses there, and you hear of each problem once when it begins and once when it is
over. Where the cron entry stopped, a visit to your app does the looking.

**Advisors > Security** and **Performance** look at the project itself: tables without policies, policies that
let everybody in or trust what a user can change, columns with secrets that the API shows, tables without a
primary key, indexes made twice, and more. On Postgres they also find foreign keys without an index, indexes that nothing uses
and policies that ask for the user once per row.

**Webhooks about projects and the team** tell a program of yours when a project is made, changed or deleted, or
somebody is invited or removed. They are signed, and none is lost while your program is away. A restore leaves them as they are.

**Behind Cloudflare**, one button under **Settings > General** clears the cache of your zone. It takes a token
with the permission Cache Purge, which stays on your host.

## AI agents

An agent has a model, instructions and tools. Make one under **AI > Agents**, and talk to it under
**Runs**, where each step, its cost in tokens and what a tool answered can be seen. The models are those
of OpenAI, Anthropic, Google and OpenRouter, with your own keys, which are kept under **Settings > LLM
Provider Keys**, sealed. The list of models only suggests: type any other name that your provider knows,
with `openrouter/` in front of it for OpenRouter. Nothing runs on the host but the conversation itself, so a small plan is enough.

- **Tools:** read and write chosen tables, read and write files, ask an address on the web, search the web
  and read a page. Addresses of the host itself and of its network are refused. You can add tools of your
  own, by address, and MCP servers. An agent sees no table until you choose it. A run says which of its
  tools could not be used, and why, such as an MCP server that is away. The headers of your tools, of hooks and
  of MCP servers are kept encrypted, go only to the address they were entered for, and are never shown again.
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

- **Better answers:** a service such as Cohere, Jina or Voyage can put what was found in a better order, a model can rewrite the question first, and
  a model can read details of your choice from every piece, such as a date or a topic, each with your own key.
- **Other ways to index:** by the chapters of a document, for long texts with a clear structure; by chapters and what
  they refer to, for contracts and manuals; and as data, where a model fills in the fields that you name from each document.
  These ask a model for every document, so they cost more than pieces alone.

A document is worked on in small steps between visits, and by the cron entry, so no request has to last
long, and a step that the host ended is taken up again where it was. A busy provider is asked again later.
Pictures of a document's pages for a model that sees them are a part of the full edition.

## Workflows

A workflow is a drawing of blocks that hand on what they said: a beginning, conditions, agents, requests,
code, work with your project's own data, and an answer. Draw it under **AI > Workflows**. A block refers to one
before it as `<agent_1.output>` and to a variable as `{{variables.name}}`. The blocks and the addresses are
those of the full edition.

- **By hand:** press **Run**, or call `POST /api/workflows/<ID>/execute` from your own server.
- **By a webhook:** a workflow that begins with a webhook block has an address and a secret, which the caller sends
  as `Authorization: Bearer <secret>`. It answers once it is deployed, or a single time while you test it.
- **Headers of a request block** are kept encrypted, and the editor shows dots for them afterwards. They go only to
  the address they were entered for: after a change of the address, enter them again. A value that only refers to
  another block stays readable. Put no keys into the address or the body, which are kept as you write them.
- **By the clock:** switch on a schedule in the first block and deploy the workflow. The cron entry starts it, to the minute.

Blocks run one after another, and what depends on a block that failed is left out, unless a condition stands
behind it. Each run and what each block said is kept, and a secret of a block is not shown there. A host that ends a program after a fixed
time ends a long run with it, and the run is marked as failed.

An agent in a workflow answers without its tools, as in the full edition. The code block takes JavaScript and TypeScript,
on a server with Deno, and knows no secrets. A shared host has no safe place for Python, so a workflow with a Python block has to be written
again there, or run on the full edition. Requests go to the internet only, as everywhere in Socket. A workflow that calls
itself ends after five rounds.

**Ask AI** under the drawing opens a copilot that builds and changes a workflow while you talk to it. It uses a model
of your own provider, which you choose at the top of the chat, and sees the drawing without its keys. It draws, looks at the
project's agents, knowledge bases and runs, makes and changes agents and knowledge bases, and runs SQL on tables, indexes and views
of the public schema. It is told to ask before it deletes something, but that is the model's word: take a backup before you let it work on
data that matters. **Undo** takes back what it drew. It cannot switch off the policies of a table, make functions or
reach the accounts.

A backup holds the workflows. A branch begins without them.

## Orchestrations

An orchestration is a team of agents that answers together. Make one under **AI > Orchestrations**, add agents to
it under **Entities**, say what each is good at, and talk to it under **AI > Runs**. The addresses and the events
are those of the full edition.

- **Supervisor:** a model reads the question, hands tasks to members, looks at what they bring, and writes the answer.
- **Sequential:** the members work in their order, and each goes on from what the one before made.
- **Parallel:** the members work on the same question without knowing of each other, and a model makes one answer of it.

Each member works with its own model, tools, knowledge bases, rules and hooks. A tool of a member that needs somebody's
yes asks for it in the middle of the team's run, under the `run_id` of the member. The supervisor can have tools and hooks of its
own, but none that asks. Every event of a member says whose it is, and the run of each is kept with that of the team.

A page of a shared host does one thing at a time, so members take turns, also where they work in parallel. A team
may take half an hour, unless `timeout_seconds` in its settings says otherwise or the host stops it before. Teams answer to the service key only: call them from your own server.
The usage of a team's run is that of its supervisor, and each member's run has its own.

## Project Copilot

Copilot, at the top right of every page, answers questions about the project that you are in. It looks up tables,
policies, functions, checks and log lines, and rows only if you switch that on. It changes nothing by itself: it writes
SQL on a card, and that runs when you press **Run**. [Project Copilot](project-copilot.md) tells what it reads and what leaves
your host. It uses a model of your own provider. On MySQL and MariaDB a change that fails half way is taken back too.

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

**A branch for each pull request.** Connect a GitHub repository under **Branches > Pull requests**, with a fine-grained token for
that repository alone: read access to Contents and Pull requests, and write access to Commit statuses if the result is to show on
the pull request. Once a minute the host's scheduled command looks for open pull requests. Each gets a branch, and the SQL files
that it adds to the migrations folder run there. Nothing runs before an administrator says yes to that very commit. On MySQL and
MariaDB you can let pull requests from the repository's own branches run without asking. On Postgres each one asks, because its
SQL runs as the database user that owns production too: read the files as if they ran there. A branch goes when its pull request is
closed or merged, and production changes only when you merge a branch in the dashboard.

On Postgres a branch needs a database of its own, which Socket makes if the database user may do that
(the right `CREATEDB`).

## Vectors in your own tables

Columns of the type `vector`, the operators `<=>`, `<->`, `<#>` and `<+>`, and search functions such as
`match_documents` from the Supabase guides work on every database. On Postgres that needs the pgvector
extension, which the host has to offer. On MySQL and MariaDB, Socket counts the distances itself:

- Make an index with `using hnsw` or `using ivfflat`, as on Postgres. Without one a search over
  thousands of rows takes several times as long.
- Up to 3,000 vectors are compared exactly. With more, the nearest 1,500 are found first by a rough
  comparison and then compared exactly, so a search for the nearest rows is right in nearly every case,
  while the distances of the rows far away are estimates.
- One side of the operator has to be the same for the whole query: a value, an argument of a function
  or a query in brackets. A distance between two columns is refused.
- The numbers of new vectors are read once, by the host's scheduled command or by the next search. A
  search right after a large import takes longer for that reason.
- For many thousands of vectors, a knowledge base or a server with pgvector is the better place.

## What is different

- Whoever has the password of the MySQL database can read past the access rules, because MySQL does
  not know them. On Postgres they hold for everybody who comes through Socket.
- A change made in phpMyAdmin or phpPgAdmin does not run Socket's triggers on MySQL and is not
  announced to live updates there.
- A view shows a visitor only the rows that the policies of its tables let through, as if it were made
  with `security_invoker`. An import names the views that showed more where they come from, in `closed_views`.
- A materialized view asks for its reader's policies too on MySQL and MariaDB. On Postgres it shows all
  of its rows to whoever may read it. So when a project moves from MySQL or MariaDB, such a view arrives
  closed until a `grant select` opens it.
- `numeric` without a size keeps 36 digits before the point and 18 behind it on MySQL and MariaDB. Give
  the column a size for more, such as `numeric(60, 30)`. `NaN` and infinity are refused there.
- On Postgres a shared host has one database user for everything, so Socket asks itself for the rights of
  `grant` and `revoke`. It does so when a request comes in, and looks into the SQL and PL/pgSQL functions
  and the views that the request uses. A function is refused for a statement that its caller may not run,
  also when it wouldn't have come to it. In a trigger, and for SQL that a function puts together as text,
  only the policies of the tables hold.
- Rows can be added up over the Data API (`select=count()`), which PostgREST leaves switched off. Only
  rows and columns that the caller may read are counted.
- On Postgres each project after the first needs a database of its own.
- Statements about roles inside a `DO` block are carried out when the block has ended.
- There is no direct Postgres address, so tools that need one do not work with a shared host.
- `pg_dump` by the database user itself stops at the forced row security. The host's own backups, and
  the export in the dashboard, are not affected.

### Not there yet

The block of a workflow that waits for somebody's yes. The dashboard of this edition does not show it.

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
