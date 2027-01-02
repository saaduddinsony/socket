<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/apps/studio/public/img/socket-light-logo.svg" />
    <source media="(prefers-color-scheme: light)" srcset="frontend/apps/studio/public/img/socket-dark-logo.svg" />
    <img src="frontend/apps/studio/public/img/socket-light-logo.svg" alt="Socket logo" width="80" height="80" />
  </picture>
</p>

<h1 align="center">Socket: an open source, self-hosted alternative to Supabase</h1>

<p align="center">
  <a href="https://trysocket.dev">Website</a> ·
  <a href="https://trysocket.dev/docs/">Setup guide</a> ·
  <a href="docs/README.md">Documentation</a> ·
  <a href="https://github.com/saaduddinsony/socket/releases">Releases</a>
</p>

**Socket is an open source backend as a service (BaaS) that you run on your own server.** It gives your apps a Postgres database, user sign-in, file storage, realtime updates, server functions and AI agents, all managed from one dashboard. It is for developers, agencies and small teams who want what Supabase offers on hardware they control. Self-hosted Supabase runs one project per install. Socket runs several organizations and projects on one server, each new project with its own database and keys, and adds branches, backups you can restore from the dashboard, and AI agents.

Your app keeps `supabase-js` and changes only the address and the key. Socket is free to use, also commercially, under the [Apache License 2.0](LICENSE).

```bash
curl -fsSL https://raw.githubusercontent.com/saaduddinsony/socket/main/install.sh | bash
```

- [Socket and self-hosted Supabase compared](#socket-and-self-hosted-supabase-compared)
- [Features](#features)
- [Install](#install)
- [Connect your app](#connect-your-app)
- [Move in from Supabase, Postgres or MySQL](#move-in-from-supabase-postgres-or-mysql)
- [Backups](#backups)
- [Updates](#updates)
- [What to know before you choose Socket](#what-to-know-before-you-choose-socket)
- [Questions](#questions)

## Socket and self-hosted Supabase compared

Socket runs Supabase's own open source services for sign-in, storage and realtime, and its dashboard descends from Supabase Studio. The difference is what you can do with them on your own server.

| | Self-hosted Supabase | Socket |
| --- | --- | --- |
| Organizations and projects | One project per install | Several on one server. Each new project has its own database, sign-in, API, storage and keys |
| Database branches | Not available | Yes, with a list of changes to read before you merge |
| Backups | You set them up | Daily, with restore and undo in the dashboard |
| Point-in-time recovery | You set it up | Yes, switched on per project |
| Vector and analytics buckets | Not available | Yes |
| Pipelines to other databases (ETL) | Not available | To Postgres, ClickHouse or a web address |
| Management API | Not available | The part that the Supabase CLI and Terraform provider use |
| Dashboard login | [One username and password](https://supabase.com/docs/guides/self-hosting/docker) | A login per person, four roles, two-step sign-in, audit log |
| AI agents, knowledge bases, workflows | Not included | Yes, with your own model key |
| Maturity | Years in use, large community | Young. See [what to know first](#what-to-know-before-you-choose-socket) |

The Supabase column follows [Supabase's self-hosting guide](https://supabase.com/docs/guides/self-hosting) as it read in January 2027. Supabase's hosted service has most of these features.

## Features

**Database**
- Postgres 17 with a table editor, SQL editor, row level security, extensions, scheduled jobs, queues and webhooks
- REST API through PostgREST, and GraphQL
- Vector search with `pgvector`
- [Branches](https://github.com/saaduddinsony/socket/blob/stable/release-notes/0.15.0.md) with a database of their own, also one for each pull request on GitHub
- [Read copies](docs/multi-server.md) and [data pipelines](docs/pipelines.md)

**Sign-in for your app's users**
- Email and password, magic links, one-time codes, phone, passkeys and two-step sign-in
- About 20 providers such as Google and GitHub, your own OpenID Connect or OAuth 2 provider, and company sign-in (SAML)
- Your project can be [the login of other apps](https://github.com/saaduddinsony/socket/blob/stable/docs/signing-secret.md)

**Files, realtime and functions**
- Buckets with access rules, resumable uploads, signed links, image resizing and old versions of files, on your disk or in an S3-compatible bucket
- [Vector buckets and analytics buckets](docs/vector-and-analytics-buckets.md) (Apache Iceberg)
- Broadcast, presence and database changes over WebSockets, with replay of missed messages
- TypeScript functions, called the same way as Supabase Edge Functions, with secrets, schedules and logs

**AI agents**
- Agents with tools, MCP servers and approval by a person, alone or several together
- Knowledge bases (RAG) from your documents and web pages, with answers that name the page
- Workflows that start by hand, by a webhook or on a schedule
- Your own key for OpenAI, Anthropic, Google or OpenRouter
- [Project Copilot](https://github.com/saaduddinsony/socket/blob/stable/docs/project-copilot.md), which looks things up in a project and writes SQL that runs only when you press **Run**

**Running it**
- Organizations, projects, [team logins and roles](docs/team-and-roles.md), and an audit log
- [Several servers](docs/multi-server.md) under one dashboard, on ARM and on Intel or AMD
- Logs, health checks, an issues list and alerts
- A domain for each project, with its HTTPS certificate
- [Updates from the dashboard](docs/updating.md) that go back by themselves when the new version does not start

**Tools you already use**
- [Supabase CLI](docs/supabase-cli.md) and [Terraform](docs/terraform.md) with Supabase's own provider
- [MCP](docs/sign-in-with-socket.md) for Claude and other AI tools, which only reads unless you allow more
- [Stripe data](docs/stripe.md) in your database, and keys sent to apps on [Vercel](docs/vercel.md)

## Install

You need a Linux server with Docker. We suggest at least 2 CPU cores, 4 GB of memory and 20 GB of disk. Each further project takes about 250 MB of memory, and AI for it about 1 GB more. A server holds 5 of them unless you raise `SOCKET_MAX_PROJECTS`.

### Option A: one command

```bash
curl -fsSL https://raw.githubusercontent.com/saaduddinsony/socket/main/install.sh | bash
```

It gets the newest release, creates your keys, starts the services and prints the address, user and password of your dashboard. On Debian and Ubuntu it also installs Docker when it is missing.

### Option B: by hand

```bash
git clone --branch stable https://github.com/saaduddinsony/socket.git
cd socket
cp .env.example .env
sudo apt install python3-jwt python3-cryptography   # Debian and Ubuntu
python3 gen-keys.py                                 # writes your keys into .env
docker compose pull
docker compose up -d
docker compose ps
```

Open `http://localhost:8000` and sign in with `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` from `.env`.

### Option C: Dokploy or Coolify

Deploy this repository as a Docker Compose app from the branch `stable`, and point your domain at the service **`kong`**, port **8000**. The [installation guide](docs/install.md) has the steps.

### Option D: Deploy on OpenShip

OpenShip picks up its own compose file from this repository. Socket needs the setting `OPENSHIP_ALLOW_HOST_BIND_MOUNTS=true` there, and **that setting opens the whole OpenShip server**: every project on it can then mount any folder of the server, and whoever can do that controls the server. Read [the OpenShip steps](docs/install.md#openship) before you turn it on.

### Shared hosting without Docker

There is a separate edition for hosts that give you only PHP and a database, such as cPanel. It is a [pre-release](https://github.com/saaduddinsony/socket/releases/tag/laravel-0.27.0-45), and it has not run on a real cPanel account yet.

## Connect your app

```bash
npm install @supabase/supabase-js
```

```typescript
import { createClient } from '@supabase/supabase-js'

// The address of your server, and ANON_KEY from .env
const socket = createClient('https://socket.example.com', 'your-anon-key')

const { data, error } = await socket.from('orders').select('*')
```

The **Connect** dialog of each project shows its address and keys. Sign-up is closed on a new server. To open it, set `DISABLE_SIGNUP=false` in `.env` and add your mail settings. Keep the service role key on your own server: it passes every access rule.

Our [conformance tests](conformance/README.md) check a server with `supabase-js`. Supabase's libraries for other languages speak to the same services, but we have not tested them.

## Move in from Supabase, Postgres or MySQL

**Database > Import & export** copies the `public` schema of a Supabase or other Postgres database, with its rows, keys, indexes, functions and policies. Users and stored files are not copied. From MySQL and MariaDB it copies tables with their rows, keys and indexes, without views, triggers and procedures.

## Backups

Socket backs up every project once a day and keeps each backup for 7 days. A backup holds the database and the uploaded files. In the dashboard you can restore one, take the restore back with **Undo restore**, or open a backup as a new project.

- **Copies off the server** go to any S3-compatible storage, encrypted. Set this up, because a backup on a lost server is lost too, and keep the backup key somewhere else.
- **Go back to any minute** is off until you switch it on for a project.

Details: [docs/backups.md](docs/backups.md).

## Updates

Open **Settings > Updates** and press **Update**. Socket makes a backup first, and goes back to the version it had if the new one does not start. Servers that follow the branch `stable` in Dokploy or Coolify get the newest release with a redeploy. Details, and what a redeploy keeps: [docs/updating.md](docs/updating.md).

> **Never run `docker compose down -v` or `smoke-test.sh` on a server with data.** Both are destructive and delete its database.

## What to know before you choose Socket

- **It is young.** Releases come often. Try it with a copy of your data before you move an app that people depend on.
- **Some connections were tested with stand-ins only**, not with real accounts: AI models, Stripe, Vercel, Cloudflare, and company sign-in (SAML). Tell us how they do for you.
- **Many dashboard pages passed automated tests only**, and have not been tried by hand.
- **Projects on a joined server** have no Realtime, AI, functions, image resizing or analytics buckets yet, and cannot move between servers. A read copy cannot take over from a lost database.
- **You run it.** Updates of your system, the firewall, HTTPS and copies of backups are yours to look after, as with any self-hosted backend.

## Questions

### Is Socket a drop-in replacement for Supabase?

For most of what an app calls, yes: sign-in, the Data API, storage, realtime and functions answer at the same addresses, and `supabase-js` works unchanged. It is not a copy of Supabase's hosted service, so check the features your app depends on. `GET /socket/v1/capabilities` lists what your server has.

### Can I run several projects on one server?

Yes. Each new project gets its own Postgres database, sign-in service, API, storage and keys, in containers of its own. You can pause one to free its memory.

### Do the AI features need a paid service?

They need a key of a model provider, which bills you for its use. Everything else in Socket works without one.

### Is Socket related to Supabase?

No. Socket is an independent project, built on open source code of Supabase and Powabase. See the credits below.

## Contributing and security

[CONTRIBUTING.md](CONTRIBUTING.md) says how changes and releases work. Report a security problem the way [SECURITY.md](SECURITY.md) describes, never in public.

## Credits

Socket stands on the work of two open-source projects, and we are grateful to both.

- **[Supabase](https://github.com/supabase/supabase)** built the foundation: the dashboard that Socket's dashboard descends from, and the Auth, Storage, Realtime and database services that Socket runs. Socket speaks the same API so that the Supabase client libraries work with it.
- **[Powabase](https://github.com/powabase-ai/powabase)** turned that into a self-hosted stack with an AI service for agents and knowledge bases. Socket started as a copy of Powabase's Apache 2.0 stack and dashboard, and its AI service (`ai/`) is built on powabase-ai 0.15.0.

Thanks also to PostgreSQL, PostgREST, Kong, Redis and imgproxy, which Socket runs unchanged.

Socket is an independent project. It is not affiliated with or endorsed by Supabase or Powabase. The exact notices are in [NOTICE](NOTICE) and [frontend/apps/studio/NOTICE](frontend/apps/studio/NOTICE).

## License

Socket is licensed under the [Apache License 2.0](LICENSE). The code it took from Supabase and Powabase stays under the same licence, with their copyright notices kept. Some parts of the container images have licences of their own, listed in [NOTICE](NOTICE).
