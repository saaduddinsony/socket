<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="frontend/apps/studio/public/img/socket-light-logo.svg" />
    <source media="(prefers-color-scheme: light)" srcset="frontend/apps/studio/public/img/socket-dark-logo.svg" />
    <img src="frontend/apps/studio/public/img/socket-light-logo.svg" alt="Socket Logo" width="80" height="80" style="border-radius: 20px" />
  </picture>
</p>

<h1 align="center">Socket</h1>

<p align="center">
  <strong>Next-Generation Open-Source Backend-as-a-Service (BaaS) with Native Multi-Tenancy, Autonomous AI Agents, RAG Knowledge Bases & Bencho Design System</strong>
</p>

<p align="center">
  <a href="https://trysocket.dev"><strong>trysocket.dev</strong></a> •
  <a href="https://trysocket.dev/docs/"><strong>Setup guide</strong></a>
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#architecture">Architecture</a> •
  <a href="#quickstart">Quickstart</a> •
  <a href="#multi-tenancy">Multi-Tenancy</a> •
  <a href="#design-system">Design System</a> •
  <a href="#security">Security</a> •
  <a href="#credits">Credits</a>
</p>

---

## Overview

**Socket** is an open-source, production-ready Backend-as-a-Service (BaaS) that fuses the battle-tested PostgreSQL data plane of Supabase with high-performance multi-tenancy, autonomous AI agent orchestration, multi-modal knowledge ingestion, and a state-of-the-art UI inspired by **bencho.dev**.

While traditional self-hosted solutions restrict you to a single hardcoded project and basic dashboard, **Socket provides full multi-tenancy out of the box**—allowing you to create, isolate, and switch between multiple Organizations and Projects dynamically, directly from the studio interface.

---

## Features

- 🏢 **True Multi-Tenancy**: Manage multiple Organizations and Projects from a unified breadcrumb switcher, backed by persistent PostgreSQL metadata (`_socket_metadata`).
- 🎨 **Bencho Design System**: Ultra-clean monochrome aesthetic with high-contrast dark accent buttons, pill-shaped geometry (`rounded-full`), and flat 24–28px card elevation.
- 🤖 **Autonomous AI Agents**: Deploy intelligent multi-step agents equipped with custom tools, system prompts, LLM integrations (OpenAI, Anthropic, Gemini, OpenRouter), and execution traces.
- 📚 **RAG Knowledge Bases**: Automated document extraction and indexing with hybrid dense + sparse vectors, powered by `pgvector`, PaddleOCR, and LlamaParse.
- ⚡ **Supabase Compatibility**: 100% compatible with Supabase client libraries (`@supabase/supabase-js`, Python, Flutter, Swift, Go, Kotlin).
- 🔐 **Enterprise Auth & Security**: GoTrue authentication with JWT, MFA, Third-Party Providers, Row-Level Security (RLS), and Kong API Gateway.
- 📦 **One-Command Deployment**: Run locally or in production via Docker Compose or Dokploy with zero hassle.

---

## Architecture

Everything in Socket is fronted by the high-performance **Kong API Gateway** on port `8000`:

```mermaid
flowchart TD
  U["Client App / Browser"] --> K["Kong · API Gateway :8000"]
  K --> S["Socket Studio · Bencho UI Dashboard"]
  K --> A["GoTrue · Authentication Engine"]
  K --> R["PostgREST · Auto REST API"]
  K --> ST["Storage · S3-compatible Object Storage"]
  K --> RT["Realtime · WebSocket Broadcasts"]
  K --> API["Socket AI Engine · Agents, Knowledge, Workflows"]
  API --> DB[("PostgreSQL 17 + pgvector + _socket_metadata")]
  API --> RD[("Redis · Task Queue")]
  WK["Celery Worker · Ingestion & Embeddings"] --> DB
  WK --> RD
```

### The 12 Stack Services

| Service | Role | Description |
|---|---|---|
| `studio` | **Socket Studio** | Modern Next.js dashboard featuring Bencho design & multi-tenancy switchers |
| `project-api` | **AI Backend** | REST API for agents, knowledge bases, vector search & orchestrations |
| `project-worker` | **Worker** | Background extraction, chunking, and embedding generation |
| `redis` | **Cache & Broker** | High-throughput broker for Celery tasks |
| `kong` | **Gateway** | Central API gateway routing traffic to all services |
| `auth` | **GoTrue** | User management, passwordless login, social OAuth & JWT issuance |
| `rest` | **PostgREST** | High-speed RESTful interface directly mapping to PostgreSQL tables |
| `storage` | **Storage API** | File buckets with presigned URLs, vector buckets and analytics buckets |
| `imgproxy` | **Image Proxy** | Dynamic image resizing and WebP conversion |
| `meta` | **Postgres Meta** | Database schema introspection and table editor backplane |
| `realtime` | **Realtime** | Change-data-capture broadcasts via WebSockets |
| `db` | **Postgres 17** (15 on servers set up before) | Relational database with `pgvector` and `_socket_metadata` |

---

## Quickstart

### 🚀 Option A: 1-Line Auto-Installer (Recommended)
Run this single command on any VPS or local Linux/macOS machine to install, configure, and launch Socket in under 30 seconds:

```bash
curl -fsSL https://raw.githubusercontent.com/saaduddinsony/socket/main/install.sh | bash
```

The installer verifies Docker, generates all cryptographic JWT keys, configures the environment, and starts the complete 12-service stack.

---

### 🛠️ Option B: Manual Setup

1. **Clone & Setup**
```bash
git clone --branch stable https://github.com/saaduddinsony/socket.git
cd socket
cp .env.example .env
python3 gen-keys.py   # Or keys will be auto-generated by ./install.sh
```

2. **Configure LLM Keys (Optional)**
AI agents and knowledge bases need a key. Everything else works without one:
```env
OPENAI_API_KEY=sk-...
```

3. **Start Socket**
```bash
docker compose pull
docker compose up -d
docker compose ps
```

Access the **Socket Studio Dashboard** at:
👉 **`http://localhost:8000`**

Log in using the `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` in your `.env`.

---

### 📦 Option C: Deploy with Dokploy & Coolify
- **Dokploy**: Import [templates/dokploy.json](templates/dokploy.json) into your Dokploy Compose applications.
  Remove `SOCKET_PROXY_NETWORK` and `SOCKET_PROXY_NETWORK_EXTERNAL` from the environment, so that Socket joins Dokploy's own network.
- **Coolify**: Deploy using the [templates/coolify.yaml](templates/coolify.yaml) template.

Point your domain at the **`kong`** service on port **8000**, not at `studio`. Kong serves the dashboard and all APIs (`/rest/v1`, `/auth/v1`, `/storage/v1`, `/mcp`) on one domain. Studio shows the sign-in page for the dashboard.

---

### 🚢 Option D: Deploy on OpenShip
[OpenShip](https://github.com/oblien/openship) starts containers itself instead of running Docker Compose, so it gets a file of its own: [deploy/openship/docker-compose.yml](deploy/openship/docker-compose.yml), which `openship.json` in this repository selects for you. It starts one small service that sets Socket up as the ordinary install in `/opt/socket` on the server and passes requests on to it. This needs a Socket release newer than 0.9.2.

1. **Once on the OpenShip server**, allow services to use Docker. Socket needs this to create a stack per project and to update itself:
   ```bash
   echo 'OPENSHIP_ALLOW_HOST_BIND_MOUNTS=true' >> ~/.openship/compose/.env
   openship up
   ```
   **Read this before you turn it on.** The setting is not limited to Socket. It applies to the whole OpenShip server: from then on every project on it, and so every person who is allowed to deploy there, can mount any folder of the server into a container, and the Docker socket as well. Whoever can do that controls the server and can read the data of every other app on it, Socket's database and keys included. Turn it on only on a server where you trust everyone who can deploy. A server that runs only Socket, or only your own apps, is fine. Do not turn it on where clients or outside people deploy their own projects; give Socket a server of its own instead, or install it with Option A next to OpenShip.
2. In OpenShip choose **New Project → Repositories**, pick this repository (or your fork) and deploy. No variables are required: Socket makes its own keys on the first deploy.
3. Open the **socket** service, make it public and give it your domain. It listens on port **8000** and serves the dashboard and all APIs.

The first deploy downloads the services and takes a few minutes; the address shows "Socket is starting" until it is done. The dashboard user and password are printed once in the log of the `socket` service and kept in `/opt/socket/.env`. To choose them yourself, set `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD` in the project's variables before the first deploy.

| Variable (all optional) | Meaning |
| --- | --- |
| `SOCKET_PUBLIC_URL` | The address people reach Socket at, such as `https://api.example.com` |
| `SOCKET_STUDIO_VERSION` | A version such as `1.2.3` keeps the server on that release. Empty follows the newest release |
| `SOCKET_INSTALL_DIR` | The folder on the server that holds the install. Default `/opt/socket` |
| any setting of `.env.example` | For example `SMTP_HOST` or `OPENAI_API_KEY`. Applied on every deploy |

**What a redeploy does.** It starts the small service again, which finds the install as it was. The database, uploaded files, keys and settings belong to the install in `/opt/socket` and its Docker volumes, not to the OpenShip project, so a redeploy, a restart, or deleting and re-creating the project in OpenShip removes none of them. A redeploy after a new Socket release updates the install the same way **Settings → Updates** does: backup first, and back to the version before if the new one does not start. Keys are written once and never changed afterwards, also when a variable in OpenShip says otherwise.

Deleting the project in OpenShip leaves Socket running. To stop it, run `docker compose stop` in `/opt/socket` on the server.

---

## Backups

Socket backs up every project every 24 hours and keeps each backup for 7 days. Change that with `SOCKET_BACKUP_INTERVAL_HOURS` and `SOCKET_BACKUP_RETENTION_DAYS` in `.env`. A backup holds the database (tables, users, sign-in data, Socket's own tables) the uploaded files and the tables of analytics buckets. Files are kept as second names for the same data inside the files volume, so they take no extra space.

Under **Database > Backups** you can:

- make a backup now and watch its steps,
- **restore** a backup into the project. The data from before the restore is kept for 3 days (`SOCKET_RESTORE_UNDO_DAYS`), and **Undo restore** brings it back. Files are only ever added, never removed,
- restore a backup **into a new project**, to look at it without touching the running one,
- download or delete a backup.

**Copies off the server.** Backups on the server are lost with the server. On the same page, enter any S3-compatible storage (Amazon S3, Cloudflare R2, Backblaze B2, Wasabi, MinIO): every backup is then encrypted on the server and copied there. Socket shows the backup key once. Keep it somewhere else, because nobody can read the copies without it. Scheduled copies stay 30 days (`SOCKET_BACKUP_OFFSITE_RETENTION_DAYS`).

**Going back to any minute.** Between two backups a mistake can still cost hours. Turn on **Go back to any minute** on the same page, per project: the database then saves every change it makes (with WAL-G), and you can put the project back to any second since, or open that moment in a new project. It restarts the database once when turned on. Changes are kept for 7 days (`SOCKET_PITR_DAYS`) and may use up to 10 GB of disk per project (`SOCKET_PITR_MAX_GB`). When that space is full, saving pauses and the page says so; the disk is never filled. Saved changes stay on the server, so off-server copies still come from backups.

**Restoring on another server.** Install Socket there, open **Database > Backups**, enter the same storage details and the backup key of the old server, and restore. Tables, users and their passwords, Vault secrets and files come back. So do database roles you made, which can't sign in until you give them a password. The new server keeps its own API keys; the page shows the old server's keys in case your apps still carry them.

When the dashboard is not reachable, a backup on the server can also be restored from the command line. Without a name it lists the backups:

```bash
./restore-backup.sh socket-20261226T030000Z-scheduled.dump
```

The current database is renamed and kept, not overwritten. If the restore fails, everything stays as it was. For a backup made on this server it also puts back deleted files, as the dashboard does.

When you copy uploaded files to another server, keep their extended attributes: Storage holds each file's content type there, and a file without them answers downloads with a 500 error.

```bash
tar --xattrs --xattrs-include='user.*' -czf files.tgz -C /path/to/files .
```

If files were already copied without them, this checks every file against the database and writes the attributes back. It never changes or deletes a file:

```bash
./repair-storage-files.sh         # check
./repair-storage-files.sh --fix   # repair
```

To see what a project's API can reach without a rule of yours in between, for example after you imported or uploaded a database, run this. It only lists, with a statement to close each:

```bash
bash list-open-to-api.sh                  # the first project
bash list-open-to-api.sh --project <id>   # another one
```

---

## Team Logins, Roles and the Audit Log

The login in your `.env` (`DASHBOARD_USERNAME`, `DASHBOARD_PASSWORD`) is the **server login**. It is the first owner, it cannot be removed, and it is your way back in. Everyone else gets a login of their own:

1. Open **Organization settings > Team** and choose **Invite a member**. Socket gives you a link. Pass it on yourself: no email service is needed.
2. The person opens the link, chooses a password, and from then on signs in with their email address.

| Role | May |
| --- | --- |
| Owner | Everything in the organization, including its name, its deletion and other owners |
| Administrator | Invite and remove members up to their own role, change project settings and keys, read the audit log |
| Developer | Work in projects: tables, SQL, storage, auth users, AI. See the API keys. No project settings, no members |
| Read-only | Look at projects and settings. No SQL, no table rows, no keys or passwords. Saved queries by name, running queries and database webhooks without their text, address and headers |

The server checks the role on every request. Things to know before you hand out roles:

- The first project (`default`) shares its database with Socket's own tables: logins, invitations and the keys of every project. On it, a Developer reads along like a Read-only member, and changing anything, running SQL and seeing keys needs Administrator. Give Administrator in the organization that runs the server only to people you trust with the server. Projects with a stack of their own are fully open to their Developers.
- Roles apply to a whole organization. To keep a client's team apart, give them an organization of their own.
- Personal access tokens (for MCP) carry full rights. Only owners of the first organization can create them.

**Two-step sign-in** is under **Account > Security**: scan the code with an authenticator app and keep the ten recovery codes. Once it is on for the server login, scripts can no longer send that login as a `Basic` header.

**Audit log**: **Organization settings > Audit Logs** shows sign-ins, failed sign-ins, changes, refused requests, views of API keys and SQL that changed something, with who, when and from which address, for 365 days.

**Logs**: the Logs page of a project shows the last 7 days (`SOCKET_LOG_RETENTION_DAYS` in `.env`); older lines go by themselves. To remove certain lines sooner, start the `logs` service once with `-delete.enable`, run a delete task (`POST /delete/run_task?filter=…`) and take the flag away again. The database log leaves out the values of statements that set passwords or keys and keeps everything else as the database wrote it. That includes error details such as "Failing row contains (…)", so data of your own tables can appear in that project's logs.

**Locked out?** Run this on the server. It never deletes a login or any data:

```bash
./reset-dashboard-login.sh                          # list the logins
./reset-dashboard-login.sh --two-step-off server    # lost the authenticator of the server login, or
                                                    # the dashboard does not know that login any more
./reset-dashboard-login.sh --two-step-off <email>   # ...or of someone else
./reset-dashboard-login.sh --sign-out everyone      # end every session
```

A forgotten server password is changed in `.env` (`docker compose up -d studio` afterwards). For anyone else, an owner or administrator opens the Team page and chooses **Make a link to set a new password** next to the member.
## Postgres versions

A new server and a new project start with Postgres 17. An existing one keeps the version it has: **no update of Socket ever moves a database by itself.** To move, open **Database > Postgres version** in the project:

1. **Check this project** looks for anything that would stop the move, such as an extension that Postgres 17 does not have (`timescaledb`, `plv8`) or too little disk space, and says how long the project will not answer. It changes nothing.
2. **Move to Postgres 17** makes a backup, copies everything into a new database beside the old one, compares every table, and only then switches. Addresses, passwords and API keys stay the same. A database of a few hundred megabytes takes about a minute, and a larger one about a minute more for every gigabyte.
3. If anything goes wrong on the way, or the server restarts in the middle, the project goes on with its old database.

The old database stays on the server, not in use, until you press **Remove the old database**. Until then **Go back to Postgres 15** returns to it. Everything written since the move is not in the old database: Socket puts it into a backup first, which you can download or restore into a new project.

The move needs free disk space of about twice the database, plus 1 GB, and 2 GB more the first time for the download. Each project with a stack of its own moves separately. The first project's database also holds Socket's own records, so the dashboard cannot save anything during its move, and going back forgets projects made since (their containers and data stay).

`SOCKET_POSTGRES=17` in `.env` is for a server that is being set up. Never add it to one that has data: Postgres 17 cannot open the files of 15, and Socket refuses to start with a message that says so.

A backup made on 15 can be restored on 17, but not the other way round.

A read copy only follows a database of its own version, so delete the copies of a project before it moves, and make them again afterwards. A branch keeps the version it has. Pipelines of the project stop and ask to start over. Projects on a joined server cannot move yet: restore a backup of one into a new project on the main server, and move that one.

---

## Multi-Tenancy

Socket implements native multi-tenancy directly inside your PostgreSQL database via the isolated `_socket_metadata` schema:

1. **Multiple Organizations**: Create separate spaces for teams, clients, or departments with their own billing plans and access control.
2. **Multiple Projects**: Create and provision distinct projects per organization with isolated schemas and configs.
3. **Breadcrumb Switcher**: Seamlessly switch between active organizations and projects right from the navigation header.

To create an organization or project programmatically:
```bash
# Create an organization
curl -X POST http://localhost:8000/api/platform/organizations \
  -u "$DASHBOARD_USERNAME:$DASHBOARD_PASSWORD" \
  -H "Content-Type: application/json" \
  -d '{"name": "Acme Corp"}'

# Create a project
curl -X POST http://localhost:8000/api/platform/projects \
  -u "$DASHBOARD_USERNAME:$DASHBOARD_PASSWORD" \
  -H "Content-Type: application/json" \
  -d '{"name": "Production API", "organization_slug": "acme-corp"}'
```

---

## Design System: bencho.dev

Socket features a complete UI redesign built on the minimalist, ultra-responsive **bencho.dev** design language:
- **Pill Button System**: Action items and CTAs utilize full-radius pill styling (`9999px`).
- **High-Contrast Dark Accent**: Pure monochrome aesthetic (`#000000` pitch canvas, `#FFFFFF` high-contrast primary accents, `#141414` elevated surfaces).
- **Smooth 24–28px Cards**: Clean, flat containers with subtle `#202020` borders and zero unnecessary drop-shadow clutter.
- **Dynamic Dual-Theming**: Seamless automatic transitions between Bencho Dark and Bencho Light palettes.

---

## Connecting with Client Libraries

You can connect to Socket using the official Supabase SDKs:

```typescript
import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = 'http://localhost:8000'
const SUPABASE_ANON_KEY = 'your-anon-key-from-.env'

export const socket = createClient(SUPABASE_URL, SUPABASE_ANON_KEY)

// Query any table
const { data, error } = await socket
  .from('users')
  .select('*')
```

---

## Vector Buckets and Analytics Buckets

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

---

## The Socket Contract: Capabilities, Admin API and Project Bundles

Every Socket install says what it can do, and can write a whole project down as a folder of text files.

- **Capabilities**: `GET /socket/v1/capabilities` lists each feature as `native`, `emulated`, `stored` or `unavailable`, so tools can warn instead of failing.
- **Admin API** (`/socket/v1/admin/...`, service key only): apply a schema as one transaction with a dry run, export and import a project, and copy rows and users a page at a time.
- **Project bundle**: `socket.toml`, schema, policies, buckets, sign-in settings, server functions and optional seed rows. Secrets that you set in the dashboard stay behind, so it can live in git and move to another install. A key that stands in a function's code goes along with the code.

```bash
export SOCKET_URL=http://localhost:8000
export SOCKET_SERVICE_KEY=your-service-role-key-from-.env

node conformance/bundle.mjs pull ./my-project --seed      # this install -> a folder
node conformance/bundle.mjs diff ./my-project             # what differs, and which rows would be lost
node conformance/bundle.mjs push ./my-project --dry-run   # check it against another install
```

A project created in Studio answers the same routes under `/projects/<ref>/socket/v1/`.

The [conformance suite](conformance/README.md) checks an install against all of this with `@supabase/supabase-js`. Full reference: [docs/socket-contract.md](docs/socket-contract.md).

---

## Connecting AI Assistants (MCP)

Every project has an MCP server: `https://your-domain/mcp` for the first project and `https://your-domain/projects/<project-id>/mcp` for the others. The dashboard's **Connect** dialog shows the address and the setup for each tool.

**Sign in with Socket** (needs HTTPS): give the tool the address and nothing else. It opens your dashboard, you sign in, and a page asks whether to let the tool into that project.

- **Claude (web, desktop or phone)**: add a custom connector with that URL and leave the other fields empty.
- **Claude Code**: `claude mcp add --transport http socket "https://your-domain/mcp"`, then `/mcp` and authenticate.

Connected apps are listed under **Account > Access Tokens**, where you can disconnect them. Details: [docs/sign-in-with-socket.md](docs/sign-in-with-socket.md).

**With a key instead**: send an access token created under **Account > Access Tokens** (it can be read only and limited to chosen projects), or the project's `SERVICE_ROLE_KEY`, as `Authorization: Bearer <key>`. In Claude Code: `claude mcp add --transport http socket "https://your-domain/mcp" --header "Authorization: Bearer <key>"`. Or install the plugin, which asks for the address and an access token and brings skills for working on a Socket project: `/plugin install socket-baas --marketplace saaduddinsony/socket-claude-plugin`.

Either way the server only reads unless the address ends in `?read_only=false`. A read-only access token cannot write at all, and an app that signed in writes only if you also allowed that when you approved it. The Claude plugin, with its skills for AI coding tools, is in its own repository, [socket-claude-plugin](https://github.com/saaduddinsony/socket-claude-plugin).

## Using the Supabase CLI

The [Supabase CLI](https://github.com/supabase/cli) can list and link Socket projects, generate TypeScript types, run queries, and push, pull and compare migrations. Create an access token in the dashboard, then follow the three commands shown there. Details and limits: [docs/supabase-cli.md](docs/supabase-cli.md).

Terraform works too, with Supabase's own provider pointed at your server ([docs/terraform.md](docs/terraform.md)). The dashboard can keep a copy of your Stripe data in a project's database ([docs/stripe.md](docs/stripe.md)) and send a project's keys to an app on Vercel ([docs/vercel.md](docs/vercel.md)).

---

## Updating Socket

> **Before the first update of a server installed before version 0.9.0 on Dokploy, or on any platform that clones the repository for each deployment: copy the uploaded files first.** Older versions kept them inside the code folder, and the platform empties that folder at the start of the deployment, before the new version can save them. Run this on the server, then redeploy. It only reads the running storage container:
>
> ```bash
> docker run --rm --volumes-from default-storage:ro -v socket-storage:/new --network none \
>   --entrypoint python3 supabase/storage-api:v1.33.0 \
>   -c "import shutil; shutil.copytree('/var/lib/storage', '/new', dirs_exist_ok=True)"
> ```
>
> This is needed once. From then on files are in the Docker volume `socket-storage` and a redeploy keeps them.

**From the dashboard.** Open **Settings → Updates** (or **Check for updates** in the account menu). Studio shows the installed version, the newest release and its notes. **Update** then:

1. backs up the database (the backup appears under Database → Backups),
2. downloads the release and checks its checksum,
3. saves the current `docker-compose.yml`, gateway file and `.env` in `.socket-update/`,
4. writes the new files, pulls the images and restarts the services,
5. waits until every service is healthy and the dashboard answers.

If the new version does not start, Socket goes back to the version it had: the saved files, the old images and, where the new Storage or Realtime had already changed their tables, those tables from the backup. Your database, uploaded files, keys and settings are not touched by an update. An update that would move data to another place is refused before anything changes.

The update is carried out by a short-lived container, so it also works when Studio itself is replaced. Under Dokploy and Coolify it keeps the domains and networks the platform added. Projects with their own stack keep running the service versions they were created with.

Studio looks for a new release every 6 hours by reading one file from this repository's releases. Nothing about your server is sent. Settings in `.env`:

| Setting | Meaning |
| --- | --- |
| `SOCKET_UPDATE_CHECK=false` | Do not look for releases |
| `SOCKET_UPDATE_REPO=owner/name` | Take releases from a fork |
| `SOCKET_UPDATE_MIRROR=https://…` | Take releases from your own server (for servers without access to GitHub) |

The Updates page arrived with version 0.9.0. A server on an older version needs one update by hand first.

**By hand.**

```bash
git fetch origin stable && git checkout stable && git pull
docker compose pull
docker compose up -d
```

**Which branch to deploy.** `stable` always points at the newest release, and its `docker-compose.yml` names the Studio image of that release. Deploy from `stable` (in Dokploy and Coolify: set the branch of the app to `stable`). `main` is where work lands between releases and can be ahead of the published image.

**Publishing a release (maintainers).** Raise the version in `version.txt`, `.release-please-manifest.json`, `docker-compose.yml`, `templates/coolify.yaml` and `contract/version.ts` (the tests fail when they differ), merge, and run the **Release** workflow on `main`. It moves `stable` to the released commit at the end. It builds the Studio image for x86 and ARM under the version number, then publishes a GitHub release with the two files servers download: `socket-release.json` and `socket-stack-<version>.tar.gz`. A published version never changes.

### What a redeploy keeps

| What you do on the platform | What happens to your data |
| --- | --- |
| Redeploy, also many times, also a deployment that fails | Kept. Database, users, uploaded files and backups are in Docker volumes, outside the code folder. |
| Change `.env` values and redeploy | Kept. (A changed `POSTGRES_PASSWORD` or `JWT_SECRET` does not change the database: the services then cannot sign in to it until you put the old value back.) |
| Replace a project's signing secret (Settings, JWT Keys), then update or redeploy | Kept. The new keys are not in `.env`; they are sealed next to the backups and win over it ([docs/signing-secret.md](docs/signing-secret.md)). |
| Delete the app and set it up again, under any name, **without** deleting its volumes | Kept. Uploaded files are in a volume with a fixed name. The database volumes carry the app's name, so before the database starts the `install-guard` service looks for the older app's database and copies it into the new app, with its settings, backups and encryption key. The old volumes are only read, and stay on the server as a second copy until you remove them. Use the same `POSTGRES_PASSWORD`, `JWT_SECRET` and other secrets as before. |
| Delete the app **with** "also delete volumes", "Deploy with fresh volumes", `docker compose down -v`, `docker volume rm` or `docker system prune --volumes` | **Deleted for good.** These tell Docker to delete the data, and nothing inside Socket can stop Docker. Only a backup kept somewhere else helps. |

`install-guard` writes what it did to its log (`docker logs default-install-guard`). It stops the start, and says why, in two cases: the server holds more than one older Socket database (set `SOCKET_ADOPT_FROM` to the app to continue with), or the disk has no room for the copy. To start with an empty database on purpose, set `SOCKET_NEW_DATABASE=yes`. It needs to read `/var/lib/docker/volumes` on the server. With rootless Docker, or a Docker data folder in another place, set `SOCKET_DOCKER_VOLUMES_DIR` in `.env` to that folder's `volumes` directory, or the stack may not start; on a platform that does not run the compose file with Docker Compose on the server itself, it finds nothing and lets Socket start as before.

> **Note on Data Safety:** Never run `docker compose down -v` or `smoke-test.sh` against a production deployment — `smoke-test.sh` is **destructive** and wipes persistent Docker volumes.

---

## Credits

Socket stands on the work of two open-source projects, and we are grateful to both.

- **[Supabase](https://github.com/supabase/supabase)** built the foundation: the dashboard that Socket's dashboard descends from, and the Auth, Storage, Realtime and database services that Socket runs. Socket speaks the same API so that the Supabase client libraries work with it.
- **[Powabase](https://github.com/powabase-ai/powabase)** turned that into a self-hosted stack with an AI service for agents and knowledge bases. Socket started as a copy of Powabase's Apache 2.0 stack and dashboard, and its AI service (`ai/`) is built on powabase-ai 0.15.0.

Thanks also to PostgreSQL, PostgREST, Kong, Redis and imgproxy, which Socket runs unchanged.

Socket is an independent project. It is not affiliated with or endorsed by Supabase or Powabase. The exact notices are in [NOTICE](NOTICE) and [frontend/apps/studio/NOTICE](frontend/apps/studio/NOTICE).

## License

Socket is licensed under the [Apache License 2.0](LICENSE). The code it took from Supabase and Powabase stays under the same licence, with their copyright notices kept.
