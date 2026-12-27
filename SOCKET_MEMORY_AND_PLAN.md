# Socket — Complete Engineering Memory, Architecture & Product Plan

> **Onboarding Prompt for Contributors & AI Agents (Claude, etc.)**
> Read this entire document before making any changes to Socket. It captures the complete architecture, deployment model, product vision, verified fixes, known pitfalls, key file map, and multi-phase roadmap. Always respect the **Critical Safety Rules** below (never run `docker compose down -v` or `smoke-test.sh` against a production deployment, and never commit or print secrets).

---

## 1. Identity, Repository & Deployment

| Item | Value |
| --- | --- |
| **Product** | **Socket** — Next-generation open-source self-hosted Backend-as-a-Service (BaaS) built on Supabase + Powabase data planes, extended with native multi-tenancy, the Bencho.dev design system, autonomous AI agents/RAG/workflows, bare-metal compute clustering, drop-in S3/MySQL gateways, database branching, and a full 10-page self-hosted observability suite. |
| **GitHub Repo** | `https://github.com/saaduddinsony/socket` (branch: `main`, HEAD commit: `f83aa72`) |
| **Studio Image** | `ghcr.io/saaduddinsony/powabase-studio:<version>` for x86 and ARM, published by `release.yml`; `latest` is the newest release and `edge` a build of `main`. `docker-compose.yml` names the version; `SOCKET_STUDIO_VERSION` in `.env` overrides it. The image includes the PostgreSQL 17 client tools. |
| **Default Gateway Port** | Kong API Gateway on port `:8000` (routing Studio, GoTrue Auth, PostgREST, Storage, Realtime, and Socket AI Engine) |
| **Deployment Targets** | Self-hosted Docker Compose (`docker-compose.yml` / `install.sh`), Dokploy (`templates/dokploy.json`), Coolify (`templates/coolify.yaml`), OpenShip (`openship.json` → `deploy/openship/docker-compose.yml`) |
| **Database Engine** | PostgreSQL 15 with `pgvector` and isolated `_socket_metadata` schema |

### Critical Safety Rules
1. **NEVER run `docker compose down -v` or `smoke-test.sh` against a production deployment.** `smoke-test.sh` is **destructive** and wipes persistent Docker volumes (`default_db-data`, `default_db-config`, `default_sparse-indexes`, `default_studio-snippets`).
2. **NEVER commit `.env` or `.env.local`**, and never print or expose secret values (`ANON_KEY`, `SERVICE_ROLE_KEY`, `JWT_SECRET`, `POSTGRES_PASSWORD`, `GH_TOKEN`, or SSH key contents).
3. **Studio Image Builds**: Run via GitHub Actions (`.github/workflows/build-studio.yml`, `workflow_dispatch`, pushes `edge`; releases come from `release.yml`) or directly on your host.

---

## 2. Product Vision & Competitive Edge (Socket vs Supabase)

**Core Goal**: Match Supabase's visual polish and developer ergonomics while unlocking everything Supabase paywalls, gates behind private alphas, or disables in self-hosted mode — making Socket future-proof and standout in the market.

### Key Pillars Where Socket Goes Beyond Supabase
- **True Self-Hosted Multi-Tenancy**: Create, isolate, and switch between multiple Organizations and Projects from the breadcrumb header switcher, backed by `_socket_metadata`, per-project schema isolation, scoped HS256 JWTs, dynamic PostgREST/Table Editor routing, and full Organization RBAC + member invitations.
- **Bencho.dev Design System**: High-contrast monochrome dark/light aesthetic (`#000000` / `#FFFFFF` / `#141414`), smooth corner circular-reveal theme toggle, full-radius pill CTAs (`9999px`), flat `24–28px` cards, zero "Upgrade from Free" upsell clutter, and interactive 3D eye-tracking bot avatar.
- **Bare-Metal Compute & Interactive Infrastructure Topology**:
  - Live VPS/server resource telemetry (`/api/platform/infrastructure/server-resources.ts`).
  - Draggable multi-region `InfrastructureDiagramCanvas.tsx` (Primary node, Reset View, copy controls; the read replica boxes and `+ Add Location` are drawn but switched off until a real replica can be deployed).
  - `ServerGlobe.tsx`: a globe that turns, drawn from the world map Studio ships (nothing is fetched from outside), with a pin for each server whose location the operator has set, on the globe itself (pick a city or click the place) or in the environment. The surface is NASA's Blue Marble picture, shipped in `public/img/earth` and drawn with a small WebGL shader (`ServerGlobe.earth.ts`); a drawn globe is the fallback.
  - Where the server is, in this order (`resolveServerLocation()`): a place set on the globe, the two environment settings, the region the hosting company reports ("detected"), the country of the server's own address ("about here"). Detection lives in `lib/api/self-hosted/server-location-detect.ts`: it asks one fixed link-local address for the region only (Oracle, Google, Azure, Hetzner, DigitalOcean, AWS; fixed paths, no redirects, answers that are not a region are dropped), and otherwise resolves Studio's own public host name and reads the country from `public/geo/ipv4-country.bin` (DB-IP Lite, CC BY 4.0, see `public/geo/CREDITS.md`). No request can choose the address and no address is sent to a lookup service; a host behind Cloudflare or on a private address gives no answer. `SOCKET_SERVER_LOCATION_DETECT=off` switches it off.
  - **Multi-Node Compute & Remote Worker Clustering Engine** (`gateways/compute/socket-worker.sh`, no-root agent, heartbeat ingestion, distributed task dispatcher).
- **Hybrid-Cloud Gateways (cPanel / Shared Hosting Bridge)**:
  - Drop-in PHP S3-compatible storage gateway (`gateways/storage/socket-storage.php`) + Studio S3 Gateway manager (`pages/project/[ref]/storage/s3.tsx`) with SigV4 presigned URLs and live remote file browser.
  - Remote MySQL/cPanel connector via `mysql_fdw` with foreign schema auto-sync and live table/data explorer.
- **Full Self-Hosted Database Branching**: Sandbox schemas and `BranchDropdown` in top navigation breadcrumbs. Merging and a preview address per branch are not built yet.
- **Native AI, RAG & Visual Workflows**:
  - Integrated Sources, RAG Knowledge Bases (`pgvector`, hybrid dense + sparse vectors, GraphIndex), Autonomous AI Agents, Orchestrations, and Runs.
  - StackAI/Opal-inspired infinite canvas **Workflows** (draggable Bencho expandable action cards, multiple Webhook/Response nodes, `Cmd+K` pill search).
  - **Project Copilot** (draggable physics avatar ball with surface collisions, Gemini-inspired speech-to-text chat tray, page-aware tutorial engine).
- **Full 10-Page Self-Hosted Observability Suite** (unlocked where Supabase hides Product reports, API Gateway, Database Connections, and Custom Reports in self-hosted mode):
  - Overview (`index.tsx`)
  - Database (`database.tsx` — CPU, memory, database connections, disk speed, database size and disk space, measured once a minute, with hover values and a period picker from 60 minutes to 7 days)
  - Query Performance (`query-performance.tsx`) & Query Insights (`query-insights.tsx`)
  - API Gateway (`api-overview.tsx`)
  - Database Connections (`connections.tsx` — live sessions, filter pills, root-blocker filter)
  - Data API (`postgrest.tsx`), Auth (`auth.tsx`), Edge Functions (`edge-functions.tsx`), Storage (`storage.tsx`), Realtime (`realtime.tsx`)
  - Custom Reports (`[id].tsx`)
- **Zero-Lock-In Database Import/Export & Migrations**: Bencho dropzone for `.SQL`, `.DUMP`, and `.CSV`, direct Supabase/Powabase/MySQL migration, plus full Database Migrations history view. Nothing has to be installed on the server: the Studio image carries `pg_dump`, `pg_restore` and `psql` for PostgreSQL sources, and a built-in MySQL reader for MySQL and MariaDB. Every import and migration is one transaction, so it runs completely or changes nothing.

---

## 3. Stack Architecture

### The 14 Docker Services (`docker-compose.yml`)

| Service | Pinned Image | Role |
| --- | --- | --- |
| `studio` | `ghcr.io/saaduddinsony/powabase-studio:latest` | Socket Studio Next.js dashboard (Bencho UI + multi-tenancy) |
| `provisioner` | same image as `studio` | The project helper: the only service with access to Docker. Creates, starts, stops and removes the containers of a project's own stack and tells Kong about them |
| `project-api` | `ghcr.io/powabase-ai/powabase-ai:0.4.0` | AI backend API (agents, knowledge bases, vector search, orchestrations) |
| `project-worker` | `ghcr.io/powabase-ai/powabase-ai:0.4.0` | Background worker (ingestion, chunking, embeddings) |
| `redis` | `redis:7-alpine` | Cache and Celery task broker |
| `kong` | `kong:2.8.1` | Central API gateway on port `8000` |
| `auth` | `supabase/gotrue:v2.200.0` | GoTrue authentication, JWT, OAuth, MFA, passkeys, company SSO, OAuth server |
| `rest` | `postgrest/postgrest:v14.1` | Auto-generated REST API directly over PostgreSQL |
| `storage` | `supabase/storage-api:v1.112.8` | Bucket-based object storage with presigned URLs |
| `imgproxy` | `darthsim/imgproxy:v3.30.1` | Dynamic image resizing and WebP conversion |
| `meta` | `supabase/postgres-meta:v0.95.1` | Schema introspection and Table Editor backplane |
| `realtime` | `supabase/realtime:v2.190.20` | WebSocket CDC broadcasts |
| `db` | `supabase/postgres:15.8.1.085` | PostgreSQL 15 with `pgvector` and `_socket_metadata` |
| `logs` | `victoriametrics/victoria-logs:v1.57.0` | Keeps what every service wrote, for the Logs page. On a network of its own with Studio and the helper only |

**Persistent Docker Volumes**: `default_db-data`, `default_db-config`, `default_sparse-indexes`, `default_studio-snippets`, `default_db-backups` (database backups), `default_auth-config` (Auth settings saved in Studio), `default_service-config` (settings files Studio writes for Storage; a copy of what the database holds, so losing it loses nothing).
**Persistent Docker Volumes**: `default_db-data`, `default_db-config`, `default_sparse-indexes`, `default_studio-snippets`, `default_db-backups` (database backups), `default_auth-config` (Auth settings saved in Studio), `default_logs-data` (log lines; deleted by age, not part of a backup).

### The 20 `_socket_metadata` Tables (`frontend/apps/studio/lib/api/self-hosted/metadata.ts`)
| `functions` | `supabase/edge-runtime:v1.84.1` | Server functions: runs the TypeScript people write in the dashboard. Holds no data. `functions-init` (Studio image, runs once and exits) copies the runtime scripts to it |

**Persistent Docker Volumes**: `default_db-data`, `default_db-config`, `default_sparse-indexes`, `default_studio-snippets`, `default_db-backups` (database backups), `default_auth-config` (Auth settings saved in Studio). `default_functions-runtime` and `default_functions-cache` belong to server functions and hold nothing that cannot be made again.

### The 21 `_socket_metadata` Tables (`frontend/apps/studio/lib/api/self-hosted/metadata.ts`)
1. `organizations`
2. `projects`
3. `organization_members`
4. `organization_invitations`
5. `project_auth_config`
6. `user_profiles`
7. `personal_access_tokens`
8. `copilot_sessions`
9. `copilot_messages`
10. `copilot_settings`
11. `branches`
12. `remote_storage_gateways`
13. `remote_mysql_servers`
14. `compute_nodes`
15. `compute_tasks`
16. `metric_samples` (one measurement of the server and the API gateway per minute, kept for 7 days; created by `metrics.ts`)
17. `dashboard_signed_out` (fingerprints of dashboard sessions that were signed out, kept until they would have run out)
18. `server_locations` (where a server is, when set on the globe of the project home; the row `main` is this server and wins over `SOCKET_SERVER_LOCATION` / `SOCKET_SERVER_COORDINATES`; read with `resolveServerLocation()` in `server-location-store.ts`)
19. `app_connections`, `app_connection_codes`, `app_connection_tokens`, `app_clients` (apps that signed in with Socket; created by `lib/api/self-hosted/oauth/store.ts`; codes and tokens are stored as SHA-256 hashes only)
20. `project_settings` (settings saved in the dashboard, one row per project and subject: `postgrest`, `storage`, `storage_s3`, `realtime`; created by `project-settings.ts`; secrets in it are sealed, see "Settings saved in the dashboard")
21. `api_keys` (API keys made in the dashboard, per project: type, name, a hash and the key itself sealed; created by `api-keys.ts`)
22. `log_drains` (where a project's logs are sent on to, with the headers each tool wants; created by `log-drains.ts`)
23. `issues` (problems the health checks found, open and ended; created by `issues.ts`)
24. `alert_settings` (one row: the webhook and the email addresses alerts go to; created by `alerts.ts`)
25. `functions` (server functions per project: name, files as JSON, entry file, whether a token is required, version; created by `functions/store.ts`)
26. `function_secrets` (the values functions read with `Deno.env.get`, per project)
27. `function_schedules` (cron lines that call a function)
28. `function_logs` (requests, `console` output, starts and errors of functions; kept 7 days and at most 20,000 lines per project)

Only `postgres` and `service_role` have rights on these tables. `anon` and `authenticated` have none, because the tables hold storage keys.

### Deployment Tooling & Templates
- **1-Line Installer**: `install.sh` (verifies Docker, generates keys, starts the 12-service stack)
- **Key Generator**: `gen-keys.py`
- **Dokploy Template**: `templates/dokploy.json`
- **Coolify Template**: `templates/coolify.yaml`
- **OpenShip**: `openship.json` selects `deploy/openship/docker-compose.yml`, one service that starts the launcher (`frontend/apps/studio/provisioner/launch.mjs`). See "Platforms That Do Not Run Compose".
- **Releases**: `.github/workflows/release.yml` (by hand, on `main`) publishes the Studio image for x86 and ARM under the number in `version.txt` and a GitHub release with `socket-release.json` and `socket-stack-<version>.tar.gz` (`.github/scripts/build-release-bundle.py`). `build-studio.yml` still publishes `latest` builds without a version number.

---

## 4. Completed Milestones & Verified State (`7d1785b` → `f83aa72`)

### Major Feature Milestones
- **`7d1785b` – `20eb604`**: Socket BaaS rebrand, `_socket_metadata` multi-tenancy engine, per-project schema isolation, scoped HS256 JWTs, dynamic PostgREST/Table Editor routing, `bencho.dev` design system, and `install.sh` + Dokploy/Coolify templates.
- **`c23f13f` – `b862346`**: Full Organization RBAC, team invitations, roles API, copy invite links, Account Preferences/timezone parity, Cron Jobs, Queues, Security & Performance Advisor.
- **`68ab1cc` – `8f2a462`**: Project Copilot (Bencho eye-tracking physics avatar, voice typing, page-aware tutorial engine), interactive `RegionalWorldMap.tsx`, and StackAI/Opal-inspired infinite canvas Workflows.
- **`cfa078b` – `247d8e0`**: Self-hosted database branching (`BranchDropdown`, custom domain preview routing), drop-in PHP S3 gateway + remote file browser, remote MySQL/cPanel connector (`mysql_fdw` + schema auto-sync + data explorer), and multi-node compute worker clustering engine.
- **`6c490c3` – `22e17ab`**: Draggable `InfrastructureDiagramCanvas.tsx` (compact card layout, `+ Add Location` replicas, connector edges, latency pills, Reset View, copy controls), Bencho import/export dropzone, zero-dependency native TCP/pg-meta migrate flow, Help button hover/click parity, and Socket changelog link.

### Recent Stabilization & Observability Commits
| Commit | Summary |
| --- | --- |
| `639b0ed` | Built complete observability pages, charts, and metrics matching Supabase (`postgrest`, `auth`, `edge-functions`, `storage`, `realtime`, `connections`, `query-performance`, `api-overview`, `database`). |
| `26f7a8b` | Polished observability toolbar styling (`bg-studio/95`), fixed settings/disk routes, wired custom reports & live connection filters, updated menu tests. |
| `de39195` | Eliminated 404/500 API errors across `pg-meta`, notifications (`/api/platform/notifications` → `200 []`), backups (`/api/platform/database/[ref]/backups`), and analytics; wired live `infra-monitoring`; fixed dark-mode `~38ms` latency pill (`z-20`, theme-aware surface/border). |
| `fc9e0b8` | Caught uncaught Logflare errors inside `retrieveAnalyticsData` in self-hosted mode. |
| `e7b7c36` | Added interactive hover crosshairs, dynamic headlines, gradient fills, `Asia/Dhaka` popovers, and `(-o-)` marker toggles to CPU and Network charts on `database.tsx`. |
| `5fec465` | Replaced stub redirects on `database/migrations.tsx` and `realtime/settings.tsx` with full components; fixed logical redirects for backups, compute/infrastructure, database settings, and GitHub integrations; updated `README.md` data-safety docs (`tests/test_readme_quickstart.py` passing). |
| `f83aa72` | Fixed React hook deps, replaced render-time `canvasRef.current` reads with reactive `canvasSize` via `ResizeObserver`, and tightened pointer event typing in `InfrastructureDiagramCanvas.tsx`. |

### December 2026 — Data Safety, Auth Settings and Real Telemetry
- **Automatic backups**: Studio runs `pg_dump -Fc` every `SOCKET_BACKUP_INTERVAL_HOURS` (default 24), keeps backups for `SOCKET_BACKUP_RETENTION_DAYS` (default 7) in the `default_db-backups` volume, and skips a backup that would leave less than 1 GB free. `restore-backup.sh` restores one. Page: `database/backups/scheduled.tsx`.
- **Backups, restore and off-server copies** (`provisioner/backup/`, `lib/api/self-hosted/backups.ts`): all work on volumes is done by a backup worker, a one-shot container `default-backup-job-<ref>` that the helper starts from its own image (`POST /backup-jobs` with a fixed set of job types: backup, delete, restore, undo, offsite-test, offsite-list). It runs as root with three capabilities and a read-only root; only restore and undo get the Docker socket, to restart the project's services. Studio starts jobs and reads JSON files in the backups volume: `job.json` (steps and progress, with a heartbeat), `restore.json` (the way back), `offsite.json` (storage settings and the backup key), `offsite-index.json`.
  - A backup is `socket-<stamp>-<kind>.dump` (`pg_dump -Fc`), `.json` (manifest, format 2) and `.files` (list of uploaded files). The files themselves are hard links in `<files volume>/.socket-backups/files/`, so they take no space; a file the app deletes stays until no backup lists it.
  - Off-server: any S3-compatible storage through Socket's own SigV4 client (`s3.mjs`, multipart) with AES-256-GCM in 1 MiB frames (`crypto.mjs`). Layout `<prefix>/<default|projects/ref>/backups/<name>.{dump,files,manifest}` and `files/<sha256 of the path>`. The manifest is uploaded last and carries what no volume holds on another server: JWT secret, API keys, the Vault key and the Auth settings. `SOCKET_BACKUP_OFFSITE_RETENTION_DAYS` (30).
  - Restore in place: the dump is restored into a new database beside the current one, two renames switch them, the services restart. The old database stays as `<db>_before_<stamp>` for `SOCKET_RESTORE_UNDO_DAYS` (3); undo renames back. A failure before the switch changes nothing, one after it goes back by itself. Files are only added. Restore into a new project creates the project first and restores into its stack.
  - A backup from another server restores users, Vault secrets (the Vault key is swapped with the old one kept) and files; the server keeps its own API keys and the page offers the old ones.
  - Routes: `backups/index.ts`, `[name].ts` (download, delete), `restore.ts` (restore, undo, remove kept data, old keys), `offsite.ts`. Tests: `provisioner/backup/backup.test.mjs`, `lib/api/self-hosted/backups.test.ts`, `tests/test_backup_wiring.py`, and restore plus undo in `tests/stack/check.sh`.
  - **Going back to any minute** (per project, off until turned on): the worker writes `socket-wal/archive.sh` and a marked block into `wal-g.conf` in the database's settings volume (`archive_mode`, `archive_command`, `archive_timeout = 60`) and restarts the database once. PostgreSQL hands every finished WAL segment to the script, which stores it with WAL-G (already in the database image) in `socket-wal/archive` of the same volume. A full copy (`wal-g backup-push`) is made at once and then daily by the `pitr-tick` job, which the scheduler starts every ten minutes; it also removes history older than `SOCKET_PITR_DAYS` (7) and gives newly uploaded files their second name.
  - The disk can never fill: `archive.sh` never fails for good. Over `SOCKET_PITR_MAX_GB` (10) or under 2 GB free it drops the segment, writes a `gap` marker and returns success, so PostgreSQL does not pile up WAL. The next tick starts over from a new full copy. A database whose full copy alone is larger than the limit is paused for a day and the page says so.
  - A chosen moment is rebuilt in a short-lived second database container (`<db>-moment`, same image, the archive mounted read-only, `pg_cron` and `pg_net` not loaded) with `recovery_target_time`, read out with `pg_dump` as a backup of kind `moment`, and then restored like any backup: beside the current data, with the switch and the undo. So the running data folder is never replaced.
  - State for the page: `pitr.json` in the project's backup folder. Routes: `backups/pitr.ts` (on, off) and `backups/restore.ts` with `moment`.
  - Limits: during a restore of the default project its API is offline for the restart; the kept database needs disk space (the worker refuses when there is not enough); `restore-backup.sh` restores the database only.
- **Export, import and migration** (`lib/api/self-hosted/pg-tools.ts`, `mysql-migration.ts`): complete `pg_dump` exports; imports of `.sql`, `.sql.gz` and `pg_dump -Fc` files of any size in one transaction through `psql` in restricted mode; Supabase/Powabase migration of the whole `public` schema; MySQL/MariaDB migration with type conversion, keys, indexes and row level security turned on.
- **Auth settings** (`lib/api/self-hosted/auth-config.ts`): Studio writes them to the `default_auth-config` volume, which GoTrue reloads within seconds. Email templates are served to GoTrue by Studio. Pages for SMTP, email templates and sessions.
- **Real telemetry** (`lib/api/self-hosted/metrics.ts`, `scheduler.ts`): CPU, memory, disk, connections and Kong's request counters are sampled once a minute into `_socket_metadata.metric_samples`. The Observability pages for Overview, Database, Data API, Auth, Storage, Realtime, API Gateway and Database Connections read from it. The charts are `components/interfaces/Observability/ServerMetrics/`. The Edge Functions page states that Socket does not run Edge Functions yet.
- **Security**: Studio checks the dashboard login itself (`proxy.ts`), compute workers need a token issued by Studio, the PHP storage gateway verifies signatures, and the MCP server accepts the service role key or an access token.
- **Real telemetry** (`lib/api/self-hosted/metrics.ts`, `scheduler.ts`): CPU, memory, disk, connections and Kong's request counters are sampled once a minute into `_socket_metadata.metric_samples`. The Observability pages for Overview, Database, Data API, Auth, Storage, Realtime, API Gateway and Database Connections read from it. The charts are `components/interfaces/Observability/ServerMetrics/`. The Edge Functions page counts requests, errors and run times from `_socket_metadata.function_logs`.
- **Real telemetry** (`lib/api/self-hosted/metrics.ts`, `scheduler.ts`): CPU, memory, disk, connections and Kong's request counters are sampled once a minute into `_socket_metadata.metric_samples`. The Observability pages for Overview, Database, Data API, Auth, Storage, Realtime, API Gateway and Database Connections read from it. The charts are `components/interfaces/Observability/ServerMetrics/`. The Edge Functions page states that Socket does not run Edge Functions yet. Each sample also holds, under `projects.<ref>`, the database numbers and the request counters (Kong services named `p-<ref>-*`) of every running project with its own stack, so the same pages show a project its own database and requests next to the server's CPU, memory and disk.
- **Security**: Studio checks the dashboard login itself (`proxy.ts`), compute workers need a token issued by Studio, the PHP storage gateway verifies signatures, and the MCP server accepts the service role key or a personal access token.
- **Installation**: works without Dokploy (`SOCKET_PROXY_NETWORK`) and without an `OPENAI_API_KEY`.

### December 2026 — Supabase CLI and AI Tools
- **Access tokens** (`lib/api/self-hosted/access-tokens.ts`): `personal_access_tokens` gained `project_refs` and `permissions`. A token has a level (read only, read and write, full access), can be limited to projects, looks like `sbp_<40 hex>` (the Supabase CLI refuses anything else) and is stored as a SHA-256 hash only. Older `skt_` tokens keep full access.
- **Management API** (`lib/api/self-hosted/management/`, route `pages/api/management/v1/[...path].ts`, served at `/v1`): projects, organizations, API keys, generated types, SQL queries, migration history, and a temporary database login for `db push`, `db pull` and `db diff` (`login-role.ts`: role `cli_login_*`, valid one hour, removed when its token is deleted). The CLI only accepts project IDs of twenty lowercase letters, so the first project has a second ID derived from `default` (`cli-ref.ts`). `GET /v1/cli/profile.yaml` gives the CLI its profile file and holds no secret. Routes Socket does not offer (functions, secrets) answer 501 with a plain sentence.
- **Outside database address**: the CLI's migration commands dial Postgres directly. `SOCKET_DB_PUBLIC_HOST` (optional, first project only) tells the API which host name to hand out. Without it those commands need `--db-url`.
- **MCP per project**: see pitfall 13. The Connect dialog shows the address of the open project.
- **Claude plugin and agent skills**: in their own repository, `saaduddinsony/socket-claude-plugin` (plugin name `socket-baas`, folder `plugin/`; Claude Code installs it from there). The skills live only there, with the checks of Anthropic's plugin directory in its `tests/`. Guide: `docs/supabase-cli.md`. Contract suite: `conformance/tests/tools.test.mjs` (features `tools.supabase_cli`, `tools.mcp`).

### December 2026 — Sign in with Socket
- **What it is**: an OAuth 2.1 authorization server inside Studio for the MCP addresses, so that Claude and other MCP clients connect by sending a person to the dashboard instead of being handed a key. Code: `lib/api/self-hosted/oauth/` (`server.ts` the steps, `clients.ts` which app is asking, `safe-fetch.ts` reading an app's description without reaching private networks, `store.ts` the tables, `approver.ts` who approved, `urls.ts` addresses and the two discovery documents, `rate-limit.ts`). Guide: `docs/sign-in-with-socket.md`.
- **Addresses**: `/.well-known/oauth-protected-resource[/mcp|/projects/<ref>/mcp]` and `/.well-known/oauth-authorization-server` (rewrites in `next.config.js`), `/api/mcp/oauth/token`, `/register`, `/revoke` (no login, on the public route list), the consent page `/oauth/authorize` and its API `/api/self-hosted/oauth/authorize`, and `/api/self-hosted/oauth/connections` (all three behind the dashboard login). No `kong.yml` change was needed.
- **Rules to keep**: PKCE S256 only; return addresses compared exactly (port ignored for loopback only); a code works once for 60 seconds; access tokens `sbp_oauth_<40 hex>` last an hour and are accepted at the MCP address of their one project only, never at `/v1`; refresh tokens rotate, and a late reuse ends the connection; reading is the default and writing needs both `?read_only=false` and the person choosing it; a connection is tied to the dashboard login that approved it, so a password change ends all of them. What is stored (`approver_stamp`) is a random login generation, never anything worked out from the password: the generation and a salted scrypt check are in the file `.socket-app-sign-in.json` in Studio's own volume, outside the database and its backups. The token and revoke addresses are not rate limited (the secrets cannot be guessed, and a count could be turned against real apps), and no limit ever refuses a caller for what others did. The discovery documents are sent `no-store`; `SOCKET_SIGN_IN_URL` fixes the public address. Sign-in is offered only with a dashboard login and over HTTPS or localhost (`signInOrigin` in `oauth/http.ts`); otherwise the documents answer 404 and clients fall back to a key.
- **Apps**: Claude names itself by an address (Client ID Metadata Document). The live document is fetched at most hourly; copies of Claude's two documents are in `KNOWN_CLIENTS` for servers without internet access. Other clients register themselves (10 an hour per caller; 500 kept, the oldest unused one makes room). An app that is not recognised cannot show the name of one that is (`usesKnownName`).
- **Tests**: `lib/api/self-hosted/oauth/*.test.ts`, `mcp-access.test.ts`, and `conformance/tests/sign-in.test.mjs` (feature `tools.mcp_sign_in`; set `SOCKET_DASHBOARD_USERNAME` and `SOCKET_DASHBOARD_PASSWORD` for the checks that approve).

### One Stack per Project
- **What a project is**: every project created from now on has containers of its own, `socket-<ref>-db`, `-auth`, `-rest` and `-storage`, with its own volumes, JWT secret, keys and database password. Kong, `meta`, `imgproxy` and Studio are shared. Measured cost: about 250 MB per idle project.
- **How it is made** (`frontend/apps/studio/provisioner/`): the helper copies the settings of the default containers (`docker inspect`) and changes names, secrets and volumes (`spec.mjs`), so a project always runs the versions of the server it is on. It is plain Node without dependencies and is copied into the Studio image.
- **Addresses and keys** (`provisioner/kong.mjs`): `/projects/<ref>/rest/v1`, `/auth/v1` and `/storage/v1` on the existing API domain. The helper loads the routes into Kong through Kong's local admin port, without a restart, and loads them again after Kong restarts. A project's keys reach only that project.
- **How Studio finds the stack** (`lib/api/self-hosted/project-stack.ts`): `apiWrapper` runs every API route inside the stack of the `ref` in its address. Code reads `stackEnv()`, `currentStack()` and `stackSupabase` instead of `process.env`. Socket's own tables stay in the default database (`runWithDefaultStack`).
- **Lifecycle**: creating returns at once and the status goes `COMING_UP` → `ACTIVE_HEALTHY`; pausing stops the containers; deleting removes the containers and keeps the volumes for 7 days.
- **Backups per project**: `backups.ts` works on the stack of the request (`currentStack()`). A stack project's dumps are in `<SOCKET_BACKUP_DIR>/projects/<ref>/`; the default project's stay at the top of that folder. The scheduler backs up every running stack project in turn (`runProjectBackupsIfDue` in `metadata.ts`), the purge of a deleted project removes its folder, and `restore-backup.sh --project <ref>` restores one project.
- **Services a project can switch on** (`provisioner/services/`, one file per service, listed in `services/index.mjs`): Realtime, image resizing and AI. Studio keeps the switches in `_socket_metadata.projects.services` and sends the whole set to the helper (`POST /projects/<ref>/services`), which creates or removes only what differs and never removes a volume. A new project starts with the light services on, and a project from before the switches has them off until someone switches them on. Nothing is switched by itself. The default project's services are compose services and have no switch.
- **Projects follow the server's versions** (`provisioner/stack-update.mjs`, `POST /projects/<ref>/update` on the helper): a project's own containers are copies of the default ones from the day it was created. After an update of Socket, a project whose services are older shows a notice with an "Update services" button under Project Settings, Services. Nothing moves by itself. The button: it backs up the project's database, the helper recreates only the containers that differ (database first) on their existing volumes, and when one does not come up every changed container gets back the version it had. The database is never restored by itself. A setting found on a container that the release does not name is kept while the version stays the same.
  - **Realtime** adds no container. The Realtime service serves many projects from one process: the helper adds a tenant named after the project, with the project's JWT secret and database, through Realtime's management API, and Kong sends `/projects/<ref>/realtime/v1/` on with the host name `<ref>.supabase-realtime`. Realtime's management API is not reachable through a project's address.
  - **Image resizing** is `socket-<ref>-imgproxy` (about 20 MB, capped at 256 MB) with the project's files mounted read-only. It asks for no key, so it is only on `default-project-images`, a network without a way out that holds nothing but resizers and the storage services that use them. The project's storage container is created again from its own settings with the resizer's address; its image and volume stay.
  - **AI** is `socket-<ref>-ai-redis`, `-ai-api` and `-ai-worker` (about 1 GB together) on the project's database, with a queue that asks for a password and an encryption key of its own (`_socket_metadata.projects.service_secrets`, made once and kept). Routes: `/projects/<ref>/api/...`, service key only, except webhooks and health. Model provider keys set in `.env` are the server's and reach every project's AI service.
  - Pages of a service that is switched off say so and link to the switches (`ServiceOffState` in `DefaultProjectOnlyState.tsx`). The capabilities document follows the switches.
- **Not per project yet**: branches and MySQL foreign tables. Their pages say so on a project with its own stack (`DefaultProjectOnlyState.tsx`).
- **Projects of the old kind** (a `project_<ref>` schema in the default database, `stack_kind` empty) are left exactly as they are.

### Project IDs That Can Be Changed
- **Two IDs**: `_socket_metadata.projects.ref` is the internal ID. It is given once, never changes, and is what containers, volumes, key claims, schemas and backup folders are named with. `slug` is the project ID people see and can change (empty: the same as `ref`); `previous_slugs` holds every ID the project had. Changing the ID is one row update: no data, key or container is touched, on the default project or any other.
- **Rules** (`lib/api/self-hosted/project-id.ts`, shared by the forms and the API): 3 to 40 characters, lowercase letters, digits and single hyphens, starting with a letter, not a word Socket uses in its own addresses, and not an ID, earlier ID or internal ID of another project. An earlier ID stays reserved for its project.
- **Where the ID is translated**: `apiWrapper` turns the ID in a request's address into the internal ID (`resolveProjectRef`) before any handler runs, so route code only ever sees the internal one. Going out, the project routes answer with the public ID as `ref` (`withPublicProjectId`), plus `internal_ref` and `previous_refs`.
- **Old addresses keep working**: the gateway gets every ID of a stack project as another path of the same services (`aliases` in `provisioner/kong.mjs`), and the dashboard resolves earlier IDs the same way. The default project's API address is the root of the API domain and does not carry an ID.
- **In the forms**: on the create page and under Project Settings, General, the ID follows the name while it is typed, until the ID is edited by hand. Settings shows what changes before saving. `restore-backup.sh --project` accepts any of a project's IDs.
- **Organization slugs work the same way**: `_socket_metadata.organizations.previous_slugs` holds the slugs an organization had, they keep leading to it (in the API through `organizationSlugMatch`, in the dashboard through a redirect to the current address) and stay reserved for it. The rules are in `lib/api/self-hosted/organization-slug.ts`. A new organization can be given a slug; without one the server makes one.
- **One field for both** (`components/ui/FollowingIdField.tsx`): while the slug or ID follows the name it is plain text that types itself along a moment behind (at once with reduced motion), with Copy beside it. A click, or Edit, turns it into a field, and it then keeps what was typed until "Follow name" is pressed. Copy gives the saved value, and the field says so while a new one is not saved. Used on organization settings, project settings and both create pages. Nothing changes before Save.

### The Socket Contract (December 2026)
- **What it is**: the definition of "a Socket install" that every edition is tested against. Reference: `docs/socket-contract.md`.
- **Capabilities** (`lib/api/self-hosted/contract/capabilities.ts`): `GET /socket/v1/capabilities` reports each feature as `native`, `emulated`, `stored` or `unavailable`, read from the database, the Auth settings and the storage service. A project with its own stack reports Realtime and image resizing by their switches.
- **Admin API** (`pages/api/socket/v1/admin/`, logic in `contract/admin.ts`): `settings`, `schema/apply` (one transaction, with `dry_run`), `export`, `import` (`create` or `replace`, with `dry_run`), `rows` and `users` (paged by key, resumable). Service key only.
- **Project bundle** (`contract/bundle.ts`, `bundle-export.ts`): `socket.toml`, `schema/tables.json` (dialect-free), `schema/postgres.sql` (the `pg_dump` schema), `schema/postgres-only.json`, `policies/policies.json`, `storage/buckets.json`, `auth/settings.json`, `realtime/tables.json`, `functions/functions.json`, `seed/*.ndjson`. No secrets. A simple policy is also written as a rule (`who`, `action`, `rows`), and a bundle with only rules compiles to real row-level security.
- **Routing**: no Kong route. `/socket/v1/*` and `/projects/<ref>/socket/v1/*` fall through to the dashboard route, Next.js rewrites them to `/api/socket/v1/*`, and they are in `PUBLIC_ROUTES` because each one checks a key of the project it is asked about (`contract/caller.ts`). An install gets the contract by updating its Studio image alone.
- **Safety**: a bundle can never create, replace or drop a schema of Socket's own (`RESERVED_SCHEMAS`). Every import and every `schema/apply` is one `psql` transaction in restricted mode (`runSqlScript` in `pg-tools.ts`).
- **Conformance suite** (`conformance/`): about 160 checks with `@supabase/supabase-js` over HTTP against any install: Data API, row security, Auth, Storage, Realtime, then capabilities, admin API and bundle. `pnpm report` writes the pass list per edition. `conformance/bundle.mjs` moves a bundle between an install and a folder.
- **Known failures on the pinned images** (found by the suite with supabase-js 2.121): Realtime `v2.65.3` drops broadcasts sent with protocol 2.0.0, which supabase-js now uses by default, and Storage `v1.33.0` answers a missing file with HTTP 400, which makes `exists()` throw.
- **Not in the contract yet**: server functions inside the project bundle (the admin API reads and writes them), applying `auth/settings.json` on import, a diff between a bundle and an install, and the `ai` schema.

### Server Functions (December 2026)
People write TypeScript in the dashboard (**Functions** in the sidebar) and call it at `/functions/v1/<name>`, the same address and the same `supabase.functions.invoke()` as on Supabase.
- **Runtime**: `supabase/edge-runtime` (MIT), one container per project (`default-functions`). Its main service and its log collector are plain JavaScript in `frontend/apps/studio/functions-runtime/`; they ship inside the Studio image and `functions-init` copies them to the volume `functions-runtime` at every start, so an update replaces them together with Studio. `functions-init` never fails: with an older Studio image it says so and functions stay off.
- **Where things are kept**: code, secrets, schedules and logs are rows in `_socket_metadata` of the default database, for every project. A redeploy cannot lose them and every database backup holds them. The container keeps only a cache (`functions-cache`: unpacked files and downloaded npm packages).
- **How code reaches the runtime**: the container asks Studio through the gateway (`GET /socket/v1/admin/functions/runtime` with the service key, at most every 2 seconds, with `If-None-Match`). A new version or a changed secret is unpacked to a new folder, which starts a new worker. Log lines go back with `POST /socket/v1/admin/functions/logs`. No volume is shared with Studio.
- **Kept apart, because it runs people's code**: the container joins only the network `functions` that it shares with Kong, so the database, `meta`, Redis, Studio and the project helper are not reachable from a function. It has no capabilities, a read-only filesystem and only this project's keys. A function sees only the variables passed to it: `SUPABASE_URL`, `SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY`, `SOCKET_PUBLIC_URL`, `SOCKET_PROJECT_REF` and the project's secrets. There is no `SUPABASE_DB_URL`. Names starting with `SUPABASE_`, `SOCKET_`, `SB_` or `DENO_` cannot be used for a secret.
- **Gateway**: `/functions/v1/` has no key check in Kong. The runtime checks the token itself (HS256, the project's JWT secret) unless the function is marked public, and lets a browser's preflight request through. Answers carry `Content-Security-Policy: sandbox` and `nosniff`, because the API can share the dashboard's address.
- **Schedules**: five-field cron lines in UTC. Studio's scheduler (`scheduler.ts`, once a minute) calls due functions with the service key (`functions/runner.ts`).
- **Code**: `lib/api/self-hosted/functions/` (`store.ts`, `validate.ts`, `runner.ts`, `route.ts`, `templates.ts`), admin routes `pages/api/socket/v1/admin/functions/`, dashboard routes `pages/api/platform/functions/[ref]/`, pages `pages/project/[ref]/functions/`, components `components/interfaces/ServerFunctions/`.
- **Limits**: 100 files, 512 KB a file and 4 MB a function; 256 MB of memory and 150 seconds a request by default (`SOCKET_FUNCTIONS_MEMORY_MB`, `SOCKET_FUNCTIONS_TIMEOUT_SECONDS`), the container 768 MB (`SOCKET_FUNCTIONS_MEMORY_LIMIT`). Secrets are stored unencrypted, like the other secrets in `_socket_metadata`.
- **Projects with their own stack**: the Functions page says that functions are not switched on for such a project yet. The capabilities document reports `functions.*` as unavailable there.
- **Tests**: `tests/test_functions_wiring.py`, `functions-runtime/lib.test.mjs`, `lib/api/self-hosted/functions/validate.test.ts`, `conformance/tests/functions.test.mjs` (20 checks with supabase-js).

### Logs from Every Service (December 2026)
- **What it is**: Observability > Logs (`pages/project/[ref]/logs/index.tsx`, `components/interfaces/Logs/`) shows what every container of a project wrote: search, filter by service and level, a chart of lines over time, a live view, and the fields of each line.
- **The store** is VictoriaLogs, the `logs` service: one program, about 15 MB of memory when idle, built for x86 and ARM. It deletes lines older than `SOCKET_LOG_RETENTION_DAYS` (default 7) and never uses more disk than `SOCKET_LOG_MAX_DISK` (default 2 GiB). It has no login of its own, so it sits on the internal network `default-logs-network` with Studio and the helper only, and has no port on the server or in Kong.
- **The collector** (`provisioner/log-collector.mjs`, `log-lines.mjs`) runs as a child of the project helper, about 60 MB, because the helper is the only service with access to Docker. It only reads: the container list, each container's settings and its output. It follows `default-*` and `socket-<ref>-*` containers and files every line under a project; gateway requests to `/projects/<ref>/...` go to that project. `SOCKET_LOGS=off` stops it.
- **Secrets are removed before a line is kept** (`redact` in `log-lines.mjs`): signed tokens, bearer and basic headers, passwords in addresses and SQL, `token=`, `apikey=`, `code=` and similar in addresses, known key formats, and every value of a container setting whose name says it is a secret. Headers and bodies of JSON log lines are never kept. Email addresses and IP addresses are kept, because they are what an operator searches for; `SOCKET_LOG_HIDE_PERSONAL_DATA=true` hides them too.
- **Reading** (`lib/api/self-hosted/log-store.ts`): `/api/platform/projects/[ref]/logs` and `/logs/chart`, behind the dashboard login. The project comes from the address of the route and is the first filter of every query; what the user types is quoted. The MCP `get_logs` tool reads the same store.
- **Metrics for Grafana**: `GET /socket/v1/metrics` (`pages/api/socket/v1/metrics.ts`, `lib/api/self-hosted/prometheus.ts`) serves the server's measurements in Prometheus format: processor, memory, disk, the default database and the gateway's request counters per service. It takes the default project's service key only, as a bearer token.
- **Sending logs to other tools** (`lib/api/self-hosted/log-drains.ts`, page `pages/project/[ref]/logs/destinations.tsx`, routes `/api/platform/projects/[ref]/logs/destinations`): a destination belongs to a project and takes either a JSON list over HTTP or Grafana Loki's push format. Studio's scheduler reads the project's new lines from the store every 15 seconds, where secrets are already removed, and posts them. Each destination remembers the time of the last line it took, so a tool that was down gets what it missed, up to a day back. Redirects are not followed and the log store itself is refused as an address. The headers of a destination (keys of the other tool) are kept in `_socket_metadata.log_drains` without encryption, like the storage gateway keys; the dashboard only gets their names. Lines written in the same nanosecond as the last line of a full batch of 1000 can be missed.
- **Not covered**: a statement Postgres writes with an error can contain row data; lines written while the log service or the helper is down for more than an hour are not fetched afterwards; logs are not in backups.

### Health Checks, the Issues List and Alerts (December 2026)
- **What it is**: Observability > Issues (`pages/project/[ref]/issues/index.tsx`, `components/interfaces/Issues/`) lists what is wrong on the server until it is over, and what ended in the last 7 days. A project with a stack of its own sees the server's problems and its own; the default project sees all.
- **The checks** (`lib/api/self-hosted/health-checks.ts`, pure and tested) run every minute from Studio's scheduler (`health.ts`): a service that is stopped, unhealthy or keeps restarting (3 restarts in 10 minutes); disk 90% full (critical at 95%); less than 10% memory free (critical at 5%); 90% of database connections in use; backups off, failed, or older than two turns; a certificate of a public https address with less than 14 days left (critical at 3); a release waiting; a service that wrote 20 or more error lines in 10 minutes. A paused project and a service that did its one job are not problems.
- **Container states** come from the project helper, `GET /containers` (`provisioner/container-health.mjs`): the container list and each container's state, read-only. No new service and no new access to Docker.
- **One row per problem** (`issues.ts`, table `_socket_metadata.issues`, a unique index on the key of open rows). A problem ends after it was gone in two checks in a row, and value checks end 5 points below where they began, so a value at the limit does not open and close. A check that could not run ends nothing, and the page lists it under "Not checked" with the reason.
- **Alerts** (`alerts.ts`, table `_socket_metadata.alert_settings`): one message when a problem begins and one when it is over. A webhook (JSON with `text` for Slack and `content` for Discord, plus the fields of the issue) and email through the server's mail service (`SMTP_*`, now also given to Studio; nodemailer). When neither is set up the page says that no alert can be sent. A failed alert is tried 5 times and the reason is shown with the issue. Webhook header values are stored without encryption and only their names go back to the dashboard; redirects are not followed.
- **Switch**: `SOCKET_HEALTH_CHECKS=off`.
- **Not covered**: when Studio or the database is down, nothing checks and nothing alerts, so an outside uptime monitor is still needed for "the whole server is gone". Certificates are read from inside the server, which fails behind some proxies; the page says so. Projects with their own stack are checked for their services and log errors, not for their own disk or backups.
### Realtime Replay
- **What it is**: Realtime `v2.190.20` hands a client the messages it missed when it joins a private channel with `config.broadcast.replay` (`since`, `limit` up to 100). It stores what a client sends with `persist` (its flag `broadcast_persistence` is on in the self-hosted seed) and everything sent with `realtime.send()`, in `realtime.messages`, one partition a day, dropped after 72 hours. No new service, setting or table.
- **Who may use it is row security on `realtime.messages`**: select with `extension = 'broadcast'` joins and replays, insert with `extension = 'persistence'` stores. Realtime asks the policies once for each joined channel and then reads and writes past them, so a change reaches a connected client when it joins again.
- **The page** (`pages/project/[ref]/realtime/replay.tsx`, `components/interfaces/Realtime/Replay/`): writes two policies named `Socket Replay: ...` and reads its settings back from their printed conditions (`parseScope`), so there is nothing else to keep in step. A condition it did not write is shown as changed by hand. The off switch is a third, restrictive policy, which wins over every other one; the service role key and the database pass it.
- **How long a message can be replayed is chosen by the app** (`persist: { ttl }`), not by the server. The page offers it as example code only.
- **Tests**: `Replay.utils.test.ts`, the replay cases in `conformance/tests/realtime.test.mjs` (feature `realtime.replay`), and a step in `tests/stack/check.sh`.
- **Projects with their own stack** have no Realtime yet, so the page says so like the other Realtime pages. It asks the database of the project in the address and needs no change once they have one, apart from `realtime.replay` in `capabilities.ts`.

### Updates from the Dashboard
- **What the user sees**: Settings → Updates (`pages/org/[slug]/updates.tsx`, `components/interfaces/Organization/Updates/`) and "Check for updates" in the account menu. API: `pages/api/self-hosted/updates.ts`, logic in `lib/api/self-hosted/updates.ts`.
- **Version**: the release workflow bakes `SOCKET_VERSION` into the image. An image without it (a `latest` build) is offered every release.
- **Check**: Studio reads `socket-release.json` from the newest GitHub release (`SOCKET_UPDATE_REPO`, or `SOCKET_UPDATE_MIRROR`) every 6 hours. No GitHub API, nothing sent. `SOCKET_UPDATE_CHECK=false` turns it off.
- **Who updates**: Studio backs up the database and asks the provisioner (`POST /update` with a version number and the backup name, nothing else). The provisioner starts `default-updater`, a container from its own image that is not part of the compose project, with the Docker socket and the install folder. It runs `provisioner/update.mjs` with the standalone Compose binary in the image.
- **Where the install is**: read from the compose labels of the provisioner container (project name, folder, compose files, env file), so it works under Dokploy, Coolify and plain Compose.
- **Steps** (`update.mjs`, pure parts in `update-lib.mjs`): download and check the bundle; save the current files in `.socket-update/` (last 3 kept); write the new files and pin `SOCKET_STUDIO_VERSION` in `.env`; refuse if a data mount would change (`mountChanges`); keep labels and networks the platform added (`docker-compose.socket-keep.json`); pull; `up -d --remove-orphans`; restart Kong; wait for health; check the dashboard through Kong.
- **Going back**: the saved files and the old image tags. If the Storage or Realtime image changed and a backup was made, their schemas (`storage`; `realtime`, `_realtime`) are restored from it in one transaction (`provisioner/restore-schemas.mjs`), because both services change their tables forward and the old versions do not start on them.
- **Release file**: `requires.updater` (raise `UPDATER_CONTRACT` when a release needs an updater that knows more), `requires.manual`, and `moved_mounts` for mounts a release moves on purpose.
- **Updater contract**: 1 is the first updater; 2 (from 0.9.2) also restores the AI tables when it goes back. A release that changes the AI tables must ask for `requires.updater: 2`, so a server that skipped 0.9.2 is told to update by hand instead of updating without a way back. Studio (`updates.ts`) and the updater (`update-lib.mjs`) hold the same number; a test keeps them equal.
- **Release notes**: written by hand in `release-notes/<version>.md`, for people who run Socket. The Release workflow refuses to run without the file and puts the pull request list below it. The dashboard shows the first lines after an update.
- **Update test**: `tests/stack/update.sh` installs the checkout as release 99.0.0 through the same API as the button. The stack test runs it on x86 and ARM after `check.sh`.
- **Limits**: the backup before an update is of the default database; rows written to the Storage and Realtime tables between the backup and a going-back are lost; releases are protected by HTTPS and a checksum, not by a signature.

### Dashboard Navigation and First Steps
- **One AI entry in the sidebar**: Sources, Knowledge Bases, Agents, Workflows, Orchestrations and Runs share the `AI` entry (`generateAIRoutes`, `AI_SECTION_KEYS` in `NavigationBar.utils.tsx`) and their own menu in `AILayout` (`AIProductMenu`, also in the phone menu). Every page address is unchanged. A new AI page needs its key in `AI_SECTION_KEYS` and a row in `AILayout.utils.ts`.
- **Infrastructure sits in Project Settings** (same address, `SettingsLayout`), and **API Docs** opens the project's own docs at `integrations/data_api/docs`.
- **Related things are links**: `components/interfaces/AI/Shared/EntityLink.tsx` is the link with an optional hover preview. Use it wherever a page names an agent, knowledge base or source.
- **First steps on the project home**: `ProjectHome/FirstStepsChecklist.tsx` ticks from the database (`FIRST_STEPS_SQL`), and hides itself when done or dismissed. No slide tour.
- **What changed after an update**: `ProjectHome/WhatsNew.tsx` shows the first lines of the release notes once, when the browser last saw an older version and the notes are for the version now running.

### Platforms That Do Not Run Compose (OpenShip)
- **Why**: OpenShip (oblien/openship, tested with 2.1.2) reads a compose file into its own service list and starts the containers itself. It refuses host mounts unless the operator sets `OPENSHIP_ALLOW_HOST_BIND_MOUNTS=true`, does not mount paths relative to the repository at all, names containers `openship-<project>-<service>` and volumes after the project, and drops `container_name`, `user`, `networks`, `cap_drop`, `read_only` and `depends_on` conditions. It also saves interpolated `environment:` values at import time, and passes every project variable to every service. The full `docker-compose.yml` cannot run there, and what it starts belongs to the OpenShip project.
- **What the host-mount setting costs**: `OPENSHIP_ALLOW_HOST_BIND_MOUNTS=true` is one switch for the whole OpenShip instance, not for one project. With it on, every author of a deployment there can mount any host path and the Docker socket, which is control of the server. OpenShip's own text calls it a setting for "an instance with trusted deployment authors". The README says so before the command. There is no narrower setting in 2.1.2; on a shared OpenShip server, Socket belongs on a server of its own.
- **How**: OpenShip starts one service (`deploy/openship/docker-compose.yml`, image `docker:<pinned>-cli`, the only image there that runs as root). Its script starts the Studio image as a helper container `socket-launcher` that shares its network and runs `provisioner/launch.mjs` (pure parts in `launch-lib.mjs`).
- **The launcher** downloads the release bundle of its own version (the newest release for an unnumbered build), writes it to `/opt/socket` (`SOCKET_INSTALL_DIR`), makes the keys (the same shapes as `gen-keys.py`) and runs the ordinary compose project `default` from that folder. So the install is exactly what `install.sh` makes: container names, volumes, compose labels, updater and project stacks all work unchanged. Then it joins `default-network` and passes every connection on port 8000 to `default-kong:8000`; until the install is ready it answers with a small "Socket is starting" page.
- **Redeploy**: the launcher starts again and finds the install. It applies changed non-secret settings from the platform's variables, never a secret and never the version. If its image has a newer version number than the install, it makes a backup in Studio's container and asks the provisioner for the same update the Updates page runs. An older launcher never moves the install back. For the helper it reads the secret out of the helper's own container (the file named by `SOCKET_PROVISIONER_TOKEN_FILE`, with `docker exec`), again for every request because an update replaces the helper; only a helper from before that secret gets the token made from the JWT secret. Whoever changes how Studio and the helper authenticate must change `helperToken()` in `launch.mjs` in the same commit.
- **Safety**: the launcher never removes a container, volume or file. Deleting the OpenShip project removes only the launcher. A database volume without the `.env` that holds its keys stops the launcher with a message instead of new keys. If Socket already runs on the server from another folder, it is used as it is.
- **Tested** (December 2026, OpenShip 2.1.2 in Compose mode): first install, redeploy, restart, update by redeploy, update from the dashboard, project delete and re-create, a project with its own stack, lost install folder, taken gateway port. Not tested: a real domain through OpenShip's edge (needs public DNS), and OpenShip's Git import, which asked for a GitHub connection.
### Connection Pooler and Outside Access
- **What it is**: PgBouncer in one small container per project (`socket-<ref>-pooler`, `socket-default-pooler` for the default project), about 15 MB of memory, started only when someone turns it on at Database, Connection pooler. Two ports inside the stack's network: `6543` transaction mode and `5432` session mode. Every user signs in with their own database password (`pgbouncer.get_auth`), so no user list is kept.
- **Where it runs from**: the Studio image carries `pgbouncer` and `openssl`; the provisioner starts the container from its own image with `provisioner/pooler.sh` (`provisioner/pooler.mjs` builds it, routes `GET|POST|DELETE /pooler/<ref>` and `/pooler/<ref>/certificate`). No new image, and it runs on ARM and Intel/AMD like Studio.
- **Not in `docker-compose.yml`, on purpose**: a redeploy or an update runs the compose file, so nothing there may start a pooler or publish a database port. The settings live on the container as a label and the dashboard reports the ports Docker really publishes. A missing container means off. No table holds this, so a restored backup cannot open a port either. After an update the provisioner replaces poolers that run from the old image, with the same settings and never more published than before.
- **Outside access**: off by default. When on, the two ports are published for IPv4 and PgBouncer's own address list decides who gets in: callers arriving from Docker's gateway address (their real address is lost: IPv6, rootless Docker, the server itself) are refused, listed addresses must use SSL, containers on the stack's network are let in, everyone else is refused. The list is enforced in PgBouncer because Docker's published ports go around ufw and firewalld. An empty list is refused; everyone is `0.0.0.0/0`, written out.
- **SSL**: each project gets its own certificate authority in the volume `socket-<ref>-pooler-certs`, kept when the pooler is turned off. The dashboard offers it for download; the server's public name is in the certificate.
- **Projects with their own stack** get their own pooler; pausing a project stops it, deleting removes it. Old-style projects (a schema in the default database) share the default pooler.
- **Limits**: IPv6 callers and servers where Docker hides caller addresses cannot use outside access; changing a setting restarts the pooler; no live pool statistics in the dashboard yet.
- Tests: `provisioner/pooler.test.mjs`, `lib/api/self-hosted/pooler.test.ts`, `lib/pooler-form.test.ts`, `tests/test_pooler_wiring.py`.

### Settings Saved in the Dashboard
The rule: the database is the truth. A setting saved in the dashboard is a row in `_socket_metadata.project_settings`, each subject is applied to its service in that service's own way, and the scheduler applies all of them again every minute (`lib/api/self-hosted/saved-settings.ts`). So a redeploy, a recreated container or a different value in `.env` does not undo a saved setting, and a setting nobody saved keeps following `.env`.
- **Data API** (exposed schemas, extra search path, max rows; `postgrest-config.ts`): written as `ALTER ROLE authenticator SET pgrst.db_schemas ...` followed by `NOTIFY pgrst`. PostgREST reads these after its environment, so they win. A schema that does not exist is refused, because PostgREST would answer 503 on every request. Max rows 0 means no limit. Works for projects with their own stack too. The Queues switch and the GraphQL address use the same list.
- **GraphQL**: `/graphql/v1` on the gateway goes to PostgREST's `rpc/graphql` in `graphql_public`. It answers once `graphql_public` is among the exposed schemas; until then the dashboard says so.
- **Storage** (upload size limit, image transformation, S3 protocol, S3 access key; `storage-config.ts`, `service-config.ts`): Studio writes `storage.env` into the `default_service-config` volume and asks the provisioner to restart Storage (`POST /services/storage/restart`, a fixed list of two services). The Storage container reads the file before its own start command. One S3 access key at a time (the single-tenant Storage service knows one pair); S3 clients use region `stub`. The key's secret is stored sealed.
- **Realtime** (connection and message limits; `realtime-config.ts`): sent to Realtime's management API. Realtime writes its tenant row again from the compose values on every start, so the scheduler compares the row with the saved values and sends them again.
- **Sealed secrets** (`sealSecret` / `openSecret` in `project-settings.ts`): AES-256-GCM with a key from `SOCKET_ENCRYPTION_KEY` when it is set, otherwise from the JWT secret. A copy of the database alone then does not give the secret away. Opening tries both keys, so setting `SOCKET_ENCRYPTION_KEY` later loses nothing.
- **Limits**: Storage and Realtime settings are for the default project; a project with its own stack gets a plain message. Pool sizes are not offered.
- Tests: `postgrest-config.test.ts`, `service-config.test.ts`, `saved-settings-values.test.ts`, `provisioner/spec.test.mjs`, `tests/test_saved_settings_wiring.py`.

### API Keys That Can Be Revoked One by One
- **What the user sees**: Settings → API Keys. Any number of publishable keys (`sb_publishable_...`, for apps) and secret keys (`sb_secret_...`, for servers), each with a name, each deletable on its own. The project's first two keys (anon and service_role, both signed tokens) keep working until someone turns them off on the "Legacy" tab, which is refused while the project has no new key of each kind. They can be turned on again.
- **How it works**: the services behind the gateway only know signed tokens, so the gateway translates. The last section of `volumes/api/kong.yml` is a `post-function` plugin on every route, after the route's own key check: a known new key is swapped for the project's anon or service token (as `apikey`, as bearer token and in a websocket address), an unknown `sb_` key is refused, a secret key sent by a browser is refused, and a first key that was turned off is refused as `apikey` and as bearer token.
- **Who may do what does not change**: the helper adds each new key as a credential to a consumer in the same group as the key it stands for (`anon` or `admin`), so every route's `key-auth` and `acl` decide as before. The AI routes and Realtime's management API still take the service role only: a secret key gets in, a publishable key gets 403.
- **How the gateway learns keys**: Studio stores keys in `_socket_metadata.api_keys` (sealed, see above) and sends all of them to the helper (`POST /gateway`), right after a change and every 10 seconds. The helper writes the key table between the markers `-- socket-keys-begin` and `-- socket-keys-end` and loads the file through the gateway's admin port. A change takes effect in about a second.
- **After a gateway restart**: the gateway starts from the file on disk, which knows no new key, so new keys are refused for up to 10 seconds. A first key that was turned off stays refused from the first request: Studio writes that into `kong.env` in the `default_service-config` volume and the gateway's start command reads it.
- **Socket's own services**: Studio and the AI service call the gateway on port 8002, which is not published, and may keep using the first keys there after these were turned off. Never publish or route that port.
- **Projects with their own stack**: the same, with the project's own keys; a key of one project is refused on another. A project that shares the default project's API has no keys of its own and says so.
- **Limits**: turning the first keys off is a gateway rule. Anyone who can reach a service directly inside the Docker network, or who has the JWT secret, is not stopped by it; that needs a new JWT secret (signing key rotation, not built yet). New keys are not accepted by the storage S3 protocol (it has its own access key).
- Tests: `lib/api/self-hosted/api-keys.test.ts`, `provisioner/spec.test.mjs`, `tests/test_api_keys_gateway.py`; the conformance suite passes with a publishable and a secret key in place of the first two.
### Sign-in Options for the Users of an App (Auth v2.200.0)
The Auth service is `supabase/gotrue:v2.200.0` (MIT). What it adds, where it is set, and what the gateway does for it:
- **Passkeys**: Authentication → Passkeys. Needs the app's domain, a name and the app's addresses. In an app: `createClient(url, key, { auth: { experimental: { passkey: true } } })`, then `auth.registerPasskey()` and `auth.signInWithPasskey()` (supabase-js 2.121 or newer).
- **Company SSO (SAML 2.0)**: Authentication → Company SSO (`components/interfaces/Auth/CompanySso`, `lib/api/self-hosted/sso-providers.ts`, `pages/api/platform/auth/[ref]/sso-providers`). Studio makes the signing key when SSO is first turned on (`SAML_PRIVATE_KEY`, kept in the Auth settings volume, never sent to a browser, kept when SSO is turned off). In an app: `auth.signInWithSSO({ domain })`.
- **Custom providers (OAuth2/OIDC)**: Sign In / Providers → Custom Providers. Any provider with an https issuer or endpoints. Auth refuses addresses on private networks.
- **Auth hooks**: Authentication → Auth Hooks. A database function (`pg-functions://postgres/<schema>/<function>`) or an https address with a `v1,whsec_` secret. Saved through `pages/api/platform/auth/[ref]/config/hooks.ts`.
- **OAuth server**: Authentication → OAuth Server and OAuth Apps. Other apps and AI tools sign people in with their account in the app. The app must have a consent page at the authorization path.
- **CAPTCHA and the leaked password check**: Authentication → Attack Protection. The leaked password check asks `api.pwnedpasswords.com`, so the server needs outbound HTTPS.
- **Settings**: all of the above are fields of `lib/api/self-hosted/auth-config.fields.ts`, written to the Auth settings volume and picked up without a restart. `validateCombination` refuses what Auth would not start with.
- **Gateway**: `volumes/api/kong.yml` and `provisioner/kong.mjs` (`OPEN_AUTH_PATHS`) open the addresses that identity providers, browsers and other apps call without an API key: `/auth/v1/callback`, `/authorize`, `/sso/saml/acs`, `/sso/saml/metadata`, `/.well-known/*`, `/oauth/authorize|token|userinfo|clients/register`. Everything else under `/auth/v1` still needs a key, `/auth/v1/admin` the service key. Before this, `/auth/v1/callback` and `/authorize` answered 401 on the default project, so sign-in with Google, GitHub and the others could not finish there.
- **Public addresses**: `GOTRUE_JWT_ISSUER`, `GOTRUE_SAML_EXTERNAL_URL` and `GOTRUE_CUSTOM_OAUTH_EXTERNAL_URL` are `${API_EXTERNAL_URL}/auth/v1`. Tokens now carry `iss`; tokens made before stay valid.
- **Update and going back**: v2.200.0 adds 13 database changes to the `auth` schema (new tables, one new enum value), all additive. v2.184.0 runs on the changed schema, so going back is the image switch the updater already does, with no restore of the `auth` schema and no lost sign-ups. Tested both ways on a database with users, sessions, refresh tokens, two-step factors, passkeys, custom providers and SSO providers.
- **Third-party auth** (Clerk, Firebase, Auth0, Amazon Cognito, WorkOS, any OpenID Connect issuer): a project accepts another provider's sign-in tokens on its data API. The provider is added by its issuer address under Sign In / Providers; Studio reads its public keys and keeps them in the project's own database (`_socket_auth.third_party_issuers`, created on first use, not part of `_socket_metadata`). `_socket_auth.apply()` hands PostgREST the project's secret plus those keys through `pgrst.jwt_secret` on the `authenticator` role, and `_socket_auth.check_request()` runs before every request: a token signed with the project's own secret passes untouched, any other token must name a listed issuer and is then always treated as `authenticated`, whatever role it asks for. Keys are read again every hour by the Studio scheduler, which also repairs the role setting after a restore (it is not in a `pg_dump`). Code: `lib/api/self-hosted/third-party-auth.ts` and `.sql.ts`. Storage and Realtime do not accept these tokens yet. A change of the project's JWT secret must be followed by `select _socket_auth.apply()`.
- **Limits**: a project with its own stack keeps the Auth version it was created with, so the new options only work there for projects created after this update. The dashboard asks each project's Auth for its version (`/api/platform/auth/[ref]/version`, `NewerAuthGate`) and shows a notice instead of passkeys, company SSO, custom providers and the OAuth server on an older one. A project's Auth gets its own issuer and outside addresses in `provisioner/spec.mjs`. Moving existing project stacks to newer service versions is a separate step in the provisioner. SSO was tested up to the redirect to the identity provider and with a mock provider for OIDC, not with Okta or Entra.

### Not Built Yet, and What the Dashboard Shows Instead
The rule: a control that does not do its work is left out, or the page says what is missing. No success message without the work behind it.
- **Branch merge**: a branch is a copy of the tables in a schema of its own in the same database. `pages/project/[ref]/merge.tsx` compares added and removed tables only and has no merge button; it says so and links to the SQL editor. Merging stays in Phase 3.
- **Branch address, certificate, custom domain, logs, reset, type switch**: nothing routes a branch to an address of its own, so these are shown only when `IS_PLATFORM` (`BranchManagement/BranchPanels.tsx`, `Overview.tsx`).
- **Read replicas / Add Location**: `READ_REPLICAS_AVAILABLE = false` in `InfrastructureDiagramCanvas.tsx` hides the button and ignores replica boxes an older version kept in the browser. The drawing code stays for a real replica.
- **Audit logs**: nothing records dashboard actions. `getSocketAuditLogs()` returns an empty list, `/account/audit` and `/org/[slug]/audit` redirect, and the account menu has no Audit Logs entry.
- **Team invitations**: the dashboard has one shared login, so the Team page explains that instead of offering invitations. The invitation tables and API remain for the per-member login.
- Tests: `tests/pages/honest-pages.test.tsx`, `tests/pages/api/honest-pages/`.

### Verified Live Audit Status
Visually verified in Chrome on a live production Dokploy deployment with **0 console errors and 0 network errors** across:
- Project Home (`/project/default`)
- Table Editor, SQL Editor, Database Import/Export, Database Migrations (`/project/default/database/migrations`)
- Auth, Storage, Realtime Inspector (`/project/default/realtime/inspector`), Realtime Settings (`/project/default/realtime/settings`)
- Agents, Compute & Disk
- Full 10-page Observability Suite (including populated Overview metrics and interactive Database charts)

---

## 5. Known Pitfalls & Architectural Rules

0. **Never name anything on the server after a project's public ID**:
   Containers, volumes, schemas, backup folders and key claims use `projects.ref` only. The ID in an address (`slug`) can change at any time; resolve it with `resolveProjectRef` (API routes get this from `apiWrapper`) and never write `ref` in an `UPDATE`.
1. **`pg-meta` `500` errors (`failed to get upstream connection details`)**:
   In self-hosted mode, `frontend/apps/studio/lib/api/apiHelpers.ts` **must** strip raw unencrypted `postgres://` `x-connection-encrypted` headers so `pg-meta` uses its configured `PG_META_DB_*` environment connection.
2. **Self-hosted analytics / Logflare errors**:
   `retrieveAnalyticsData` throws when Logflare is not configured; keep it wrapped in `try/catch` (`fc9e0b8`) so `/api/platform/projects/[ref]/analytics/endpoints/logs.all` degrades cleanly without `500` spam.
3. **Layout provider requirement (`BannerStackProvider`)**:
   Pages using banners, branching, integrations, or observability must wrap their layout inside `DefaultLayout` (`getLayout = (page) => <DefaultLayout><XLayout>{page}</XLayout></DefaultLayout>`).
4. **Self-hosted environment flags**:
   Default `NEXT_PUBLIC_IS_PLATFORM=false` and `API_URL=/api`. Note that `.github/workflows/build-studio.yml` currently sets `NEXT_PUBLIC_DISABLED_FEATURES=billing:all,billing:plan_picker,credits:enabled,ai:project_copilot` — check this explicitly before enabling or disabling Project Copilot in CI builds.
5. **React hooks & ref safety in `InfrastructureDiagramCanvas.tsx`**:
   Always derive container dimensions from reactive `canvasSize` state updated by `ResizeObserver` rather than reading `canvasRef.current` during render (`f83aa72`), and keep `getDefaultPositions` memoized via `useCallback`.
6. **Release order**: `docker-compose.yml`, `volumes/api/kong.yml` and the Studio image must be updated together. Updating only some of them can lock people out of the dashboard. The Studio image is only published when the `Build and Publish Studio Image` workflow is run by hand.
7. **Large request bodies**: `proxy.ts` cuts request bodies at 10 MB, so `database/[ref]/import` is excluded from it and checks the dashboard login itself. Keep both in step.
8. **Auth settings**: a key that is not listed in `auth-config.fields.ts` is refused, never silently dropped. Add new GoTrue settings there, with the default of the pinned GoTrue version.
9. **No invented data**: a page shows measured values or says that there are none. Do not add placeholder numbers, sample rows or success messages for work that did not happen.
10. **Powabase licence**: `powabase-ai` up to and including 0.15.0 and the `powabase` stack up to and including 0.8.0 are Apache 2.0. Later releases are not. Do not pin a later image or copy later source. Newer features are rebuilt from public documentation.
11. **Repository test suite**:
   Run `pytest tests/` from the repo root to validate compose pinning, env/compose parity, key generation, licensing, README quickstart, disabled features, self-host wiring, and detemplated volumes.
12. **Dashboard login is enforced in Studio, not in Kong**:
   Studio has its own sign-in page (`/sign-in`, `pages/api/self-hosted/sign-in.ts`) that checks `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD` and sets a signed, HTTP-only session cookie. `frontend/apps/studio/proxy.ts` requires that session (or the same login as HTTP Basic, for scripts) on every Studio route except the ones listed in `lib/api/self-hosted/dashboard-auth.ts`. Kong's dashboard route has no `basic-auth` plugin any more, so before each request it asks Studio's `/api/self-hosted/gateway-check` (a `pre-function` plugin, answer kept for 2 seconds) and answers 503 itself when Studio is older than the sign-in page, has no login set, or is down. Keep that plugin as long as the route has no login. The import route (pitfall 7) checks the session itself. Bump `KONG_CONFIG_REVISION` when `kong.yml` changes, and never use backticks or `$` in it: the Kong entrypoint passes the file through the shell.
13. **MCP and management API authentication**:
   The MCP server is at `/mcp` (first project) and `/projects/<ref>/mcp` (any project). It takes an access token with the right to read the database, the project's own service role key, the dashboard login, or the token of an app that signed in with Socket (see "Sign in with Socket"; that token is good for its one project only). It only reads unless the address has `?read_only=false`, and a read-only token cannot write either way. `lib/api/self-hosted/mcp-access.ts` decides all of this; keep the default read only. The management API at `/v1` (what the Supabase CLI calls, `lib/api/self-hosted/management/api.ts`) takes access tokens only: app keys and user tokens get 401. Both paths are on the public route list in `dashboard-auth.ts` because they check the caller themselves, so every new route there must check the token before anything else, and a project the token may not see answers 404 like one that does not exist.
14. **Organization slugs**:
   Slugs are editable. The first organization (`id = 1`) always answers to `default-org-slug` as well, so old links, invite links and scripts keep working. Look organizations up through the helpers in `metadata.ts` instead of comparing with the literal slug.

15. **Read a project's addresses and keys through `stackEnv()`, never `process.env`**:
   `process.env.SUPABASE_URL`, `SUPABASE_SERVICE_KEY`, `SUPABASE_ANON_KEY`, `AUTH_JWT_SECRET` and `POSTGRES_PASSWORD` are the default project's. In an API route under `[ref]` use `stackEnv()` inside the handler (not at module level) and `stackSupabase` for a client, or the route silently serves the default project's data for every project.
16. **`_socket_metadata` lives in the default database only**:
   `metadata.ts` and `metrics.ts` pin their queries with `runWithDefaultStack`. `backups.ts` does not: a backup is of the project it is asked for. A project's own data is queried with `executeQuery` from `./query`.
17. **Only the provisioner may talk to Docker**:
   Never mount the Docker socket into Studio. Kong's admin port stays on loopback inside the Kong container; the provisioner reaches it with `docker exec`.
18. **Never change or remove what the default containers are named**:
   The provisioner finds `default-db`, `default-auth`, `default-rest`, `default-storage` and `default-kong` by name and copies their settings.
19. **A deleted or paused project must never fall back to the default stack**:
   `apiWrapper` answers 404 for a deleted project and 503 "This project is paused" for the data of a paused one. Only the routes about the project itself (details, keys, status, resume, delete) still run. An unset value from `stackEnv()` is `undefined`, as in `process.env`, so `??` fallbacks keep working.
20. **Do not put a generic Docker socket proxy in front of the provisioner and call it safe**:
   The provisioner has to create containers, and whoever may create a container with any mount is root on the server. An allowlist of Docker endpoints does not change that. What limits it is its own fixed request set (names `socket-<ref>-…`, settings copied from the default containers, no image, command or mount from the caller), `cap_drop: ALL`, `no-new-privileges`, a read-only filesystem and no published port. `SOCKET_MAX_PROJECTS` (default 5) is enforced in the provisioner, not only in Studio.
21. **A backup is read with the tools that wrote it**: Studio's image has the PostgreSQL 17 client and the database containers run 15, whose `pg_restore` refuses a 17 dump ("unsupported version (1.16)"). `restore-backup.sh` turns the dump into SQL with `pg_restore` inside the Studio container and removes `SET transaction_timeout` and `\restrict`, which 15 does not know. Do not move that step back into the database container, and test a restore whenever the client version in the Dockerfile changes.
22. **In a shell script, `set -e` is off inside anything followed by `||`**: `restore-backup.sh` checks each restore step with `|| return 1` so that a failure reaches `undo`.
23. **Nothing a service writes may live in the code folder**:
   Dokploy clears the code folder and clones it again on every deployment, also on a failed one. A `./` bind mount is only for files the repository ships, or read-only. Uploaded files are in the volume `socket-storage` (fixed name, `SOCKET_STORAGE_VOLUME`); the `storage-migrate` service copies files from the old `./volumes/storage` folder into it and must never delete or overwrite. The other volumes are named after the compose project, so an app set up again under a new name starts with an empty database.

24. **Only the updater container changes the install folder, and requests never choose what it runs**:
   `POST /update` on the provisioner takes a version number and a backup name, both checked against a fixed pattern. The release source comes from the provisioner's own settings. Do not add a field that carries an image, a URL, a path or a command.
25. **A one-shot service is not a broken service**: the updater's health wait treats a container that exited with 0 and has no restart policy (`storage-migrate`) as finished. A new compose variable needs a default (`tests/compose-bare-variables.txt`), because an update does not add lines to a server's `.env`.
26. **The compose file and the Studio image are one release**:
   `docker-compose.yml` names the Studio version it was released with (`${SOCKET_STUDIO_VERSION:-<version>}`, kept equal to `version.txt` by `tests/test_compose_pinned.py`) with `pull_policy` always, because a server that holds an older image under `latest` keeps it. Servers deploy from the `stable` branch, which `release.yml` moves to the released commit after the image is published. Never point servers at `main`, and run the Release workflow right after raising the version, since `main` then names an image that does not exist yet. `build-studio.yml` publishes `edge`. The updater starts services with `--pull never` after its own pull, so going back never fetches a moved tag.
27. **The AI routes take the service key only**:
   Every `project-api-*` service in `volumes/api/kong.yml` except webhooks and health carries the `acl` plugin with `allow: [admin]`, and only the `service_role` consumer is in that group. The AI service itself accepts any signed-in user's token and works with full database rights, so the gateway is what keeps app users out. Studio reaches it through its own proxy with the service key. A new AI route needs the same two plugins (`tests/test_ai_routes_service_key_only.py`, `conformance/tests/ai.test.mjs`).
28. **Realtime's management API takes the service key only**:
   Realtime's `/api/tenants` routes accept any token signed with the JWT secret, whatever its role, so the gateway is what keeps app keys out. In `volumes/api/kong.yml`, `realtime-v1-rest-broadcast` (`/realtime/v1/api/broadcast`) allows `anon` and `admin`, and `realtime-v1-rest` (the rest of `/realtime/v1/api`) allows `admin` only. Realtime writes its tenant row again from the compose values on every start (`SEED_SELF_HOST`), so raising `SOCKET_REALTIME_REVISION` in `docker-compose.yml` restores them on the next `docker compose up -d` (`tests/test_realtime_management_service_key_only.py`, `conformance/tests/realtime.test.mjs`).
29. **Files from Storage come from the dashboard's address**:
   Storage serves an uploaded SVG or XML file with its own content type, and a browser that opens it would run a script inside it with the dashboard's session. The gateway therefore adds `Content-Security-Policy: script-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'` and `X-Content-Type-Options: nosniff` to every Storage answer: for the default project in `volumes/api/kong.yml` (`pre-function`, `header_filter`), for project stacks in `provisioner/kong.mjs` (`fileHeaders`). Both carry the same policy (`tests/test_storage_files_cannot_run_scripts.py`).
30. **One guard for every place that takes the dashboard login**:
   `lib/api/self-hosted/login-guard.ts` counts wrong logins for the sign-in page, for a `Basic` header on any route (`proxy.ts`, the import route) and for `/mcp`, in memory shared through `globalThis`. It counts per claimed address (10 in 15 minutes) and per address the gateway saw (30), because the first entry of `X-Forwarded-For` can be made up. A new route that accepts the dashboard login must go through `guardedLogin`.
31. **Signing out ends the session on the server**:
   Sessions are signed cookies, so sign-out stores a fingerprint of the session in `_socket_metadata.dashboard_signed_out` and in memory (`signed-out-sessions.ts`); the scheduler reads the table at start and every minute. `hasValidDashboardSession` refuses a signed-out session.
32. **Only the dashboard's own pages may write with the session**:
   `proxy.ts` and the import route refuse `POST`, `PUT`, `PATCH` and `DELETE` requests whose `Origin` is another host or whose `Sec-Fetch-Site` is `cross-site` or `same-site` (`isForeignWrite`). Requests without these headers (scripts, command-line tools) pass. The comparison uses host names without ports, because Kong forwards the name without its port.
33. **A platform that starts containers itself gets the launcher, not the stack**: never adapt `docker-compose.yml` to OpenShip, and never put `environment:` values, relative mounts or more services into `deploy/openship/docker-compose.yml` (`tests/test_openship_launcher.py`). The launcher must stay unable to delete: it only starts, and it writes a secret exactly once.
34. **App users' sign-in attempts are counted in the gateway, not in Auth**:
   A `pre-function` plugin on the `auth-v1` service in `volumes/api/kong.yml` counts failed password sign-ins in Kong's shared memory (`kong_rate_limiting_counters`) and answers 429 past `SOCKET_SIGNIN_MAX_FAILURES`. The provisioner copies the plugin onto project stack routes from the text between the `socket-signin-guard` marker lines (`readSignInGuard` in `provisioner/kong.mjs`), so keep those lines. The Lua must hold no double quotes, dollar signs or backticks; the one `${SOCKET_SIGNIN_MAX_FAILURES}` is filled in on purpose by the shell that reads the file.
35. **The project helper's token is not made from the JWT secret**:
   The JWT secret is readable through SQL (`app.settings.jwt_secret`) and the database can send requests (`pg_net`), so the helper (`provisioner/secret.mjs`) writes a random secret to `SOCKET_PROVISIONER_TOKEN_FILE` in the volume `default_helper-secret`, which Studio mounts read-only (`provisionerSecret` in `project-stack.ts`). Never mount that volume into another service, and never fall back to the JWT secret when the file variable is set.
36. **A dollar sign in generated gateway text**:
   `mergeKongConfig` splices text with `String.replace`. Pass a function as the replacement, or `$'` and `$&` in a route (the exact-match route `/rest/v1/?$`) are read as patterns and the route is cut short. In `volumes/api/kong.yml` the same sign is written `\$`, because the file goes through a shell.
37. **The root of the Data API is its own route**:
   `rest-v1-root` (`/rest/v1/?$`, service key only) sits beside `rest-v1`. Kong tries the exact route first. Keep both when changing the Data API routes, also in `provisioner/kong.mjs`.
38. **Services without a key check listen on `default-internal` only**:
   `meta`, `imgproxy` and `redis` bind to `meta-internal`, `imgproxy-internal` and `redis-internal`, names that exist only on the network `default-internal` (gateway, Studio, Storage, AI service). Project stacks are on `default-network` and must get no answer from them. Binding is what counts, not only the network list: the updater keeps every network a container had (`keptSettings`), so after an update `redis` is still on `default-network` too. A new service that trusts its caller goes on `default-internal` and binds the same way; callers and health checks use the internal name (`tests/test_keyless_services_listen_internally.py`, `tests/stack/internal-only.sh`).
39. **A saved setting is applied again, not written once**:
   Environment values come back with every recreated container, and Realtime rewrites its own settings on every start. Anything the dashboard saves must therefore live in `_socket_metadata.project_settings` and be applied again by the scheduler (`saved-settings.ts`), never only pushed to the service. The provisioner restarts a service by name from a fixed list (`RESTARTABLE_SERVICES` in `provisioner/spec.mjs`); it takes no other input for that. Storage settings change only after its restart, a few seconds without uploads.
40. **The key plugin must stay the last section of `volumes/api/kong.yml`**:
   The gateway's start command appends `- name: prometheus` to the file, so the file must end with the `plugins:` section, and `docker-compose.yml` and `kong.yml` must be released together. The helper replaces the text between the two markers in that section; keep both markers, and keep the three variables in the line between them. A key is checked against a strict pattern before it is written into the Lua table (`assertDashboardKey` in `provisioner/kong.mjs`). Kong runs only one instance of a plugin per request, the most specific one: this is why the key plugin is a `post-function` (no route has one) and not a `pre-function` (the dashboard and Storage routes have their own).
41. **Port 8002 of the gateway is for Socket's own services**:
   It is the only place where a project's first keys still work after they were turned off. It is not in `ports:`. A proxy, a template or a tunnel must never point at it (`tests/test_api_keys_gateway.py`).
---

## 6. Key File Map (Paths Relative to Repo Root)

- **Metadata & Self-Hosted Backend Engine**:
  - `frontend/apps/studio/lib/api/self-hosted/metadata.ts` (17 `_socket_metadata` tables, HS256 JWT signing, org/project/branch/RBAC/gateway/compute CRUD)
  - `frontend/apps/studio/lib/api/self-hosted/query.ts`, `settings.ts`, `migrations.ts`, `logs.ts`, `lints.ts`, `generate-types.ts`, `mcp.ts`
  - Logs: `frontend/apps/studio/lib/api/self-hosted/log-store.ts`, `provisioner/log-collector.mjs`, `provisioner/log-lines.mjs`, `components/interfaces/Logs/`
  - `frontend/apps/studio/lib/api/self-hosted/backups.ts`, `scheduler.ts`, `pg-tools.ts`, `sql-restore-filter.ts`, `mysql-migration.ts`, `auth-config.ts`, `auth-config.fields.ts`, `metrics.ts`, `dashboard-auth.ts`
  - `frontend/apps/studio/lib/api/apiHelpers.ts` (`pg-meta` header stripping)
  - `frontend/apps/studio/lib/api/self-hosted/access-tokens.ts`, `mcp-access.ts`, `management/` (`api.ts`, `cli-ref.ts`, `login-role.ts`: access tokens, MCP access and the management API for the Supabase CLI), `frontend/apps/studio/pages/api/management/v1/`
  - `frontend/apps/studio/lib/api/self-hosted/contract/` (`capabilities.ts`, `admin.ts`, `bundle.ts`, `bundle-export.ts`, `caller.ts`, `version.ts`: the Socket contract), `frontend/apps/studio/pages/api/socket/v1/` (its routes)
  - `frontend/apps/studio/lib/api/self-hosted/project-stack.ts`, `stack-client.ts` (which stack a request talks to), `frontend/apps/studio/provisioner/` (`server.mjs`, `spec.mjs`, `kong.mjs`, `docker.mjs`: the project helper)
- **Platform API Routes (`frontend/apps/studio/pages/api/platform/`)**:
  - `database/[ref]/observability-stats.ts`, `backups/index.ts`, `backups/[name].ts`, `export.ts`, `import.ts`, `migrate.ts`, `pooling.ts`
  - `infrastructure/server-resources.ts`
  - `notifications/index.ts`
  - `projects/[ref]/infra-monitoring.ts`, `metrics/index.ts`, `metrics/auth.ts`, `metrics/storage.ts`, `connection.ts`, `settings.ts`, `run-lints.ts`
  - `organizations/`, `auth/[ref]/`, `storage/[ref]/`, `pg-meta/[ref]/`, `project-api/[ref]/`
- **Observability Pages (`frontend/apps/studio/pages/project/[ref]/observability/`)**:
  - `index.tsx`, `database.tsx`, `connections.tsx`, `api-overview.tsx`, `query-performance.tsx`, `query-insights.tsx`, `postgrest.tsx`, `auth.tsx`, `edge-functions.tsx`, `storage.tsx`, `realtime.tsx`, `[id].tsx`
- **Project Home & Infrastructure UI (`frontend/apps/studio/components/interfaces/ProjectHome/`)**:
  - `InfrastructureDiagramCanvas.tsx`, `ServerGlobe.tsx`, `SupabaseProjectOverview.tsx`, `Home.tsx`, `OverviewStats.tsx`, `AdvisorSection.tsx`, `ServiceStatus.tsx`, `ServerLightGrid.tsx`
- **Hybrid Gateways**:
  - `gateways/compute/socket-worker.sh` (no-root remote compute worker agent)
  - `gateways/storage/socket-storage.php` (drop-in PHP S3-compatible gateway for cPanel/shared hosting)
- **Docker, CI & Templates**:
  - `docker-compose.yml`, `.env.example`, `install.sh`, `gen-keys.py`, `smoke-test.sh` (DESTRUCTIVE — never run on prod), `restore-backup.sh`
  - `.github/workflows/build-studio.yml`
  - `templates/dokploy.json`, `templates/coolify.yaml`
- **Tests (`tests/`)**:
  - `test_compose_pinned.py`, `test_env_compose_parity.py`, `test_gen_keys.py`, `test_licensing.py`, `test_readme_quickstart.py`, `test_studio_disabled_features.py`, `test_studio_self_host_wiring.py`, `test_volumes_detemplated.py`, `test_auth_settings_parity.py`, `test_storage_gateway_auth.py`, `test_installer_secrets.py`, `test_project_stack_wiring.py`, `test_contract_wiring.py`
- **Conformance Suite & Docs**:
  - `conformance/` (`tests/*.test.mjs`, `fixture/schema/postgres.sql`, `bundle.mjs`), `docs/socket-contract.md`

---

## 7. Active Plan & Future Roadmap

### Phase 1 — Build & Deploy Hygiene
- Ensure HEAD (`f83aa72`) and subsequent commits are built and published into `ghcr.io/saaduddinsony/powabase-studio:latest` via `build-studio.yml` or local/host builds.
- Keep `pytest tests/` passing across all 8 test files.
- Align `NEXT_PUBLIC_DISABLED_FEATURES` in `.github/workflows/build-studio.yml` with the intended Project Copilot availability (currently disables `ai:project_copilot` in CI builds).

### Phase 2 — Real Telemetry Pipelines & Automated Backups
- Done: real service metrics from Kong and the server, kept in a Postgres table, and service logs in VictoriaLogs (see section 4). Still open: sending logs on to other tools, and the audit log of dashboard actions.
- Persist Custom Observability Reports (`observability/[id].tsx`) into `_socket_metadata` instead of ephemeral state.
- Done: scheduled backups of database and uploaded files, encrypted copies on S3-compatible storage, restore and undo from the dashboard, restore on another server. going back to any minute. Still open: saved changes (WAL) off the server.

### Phase 3 — Multi-Tenancy & Branching Automation
- Done in December 2026: every new project has its own stack (database, Auth, Data API, storage, keys). Still to do: a "Move to its own stack" action for projects of the old kind, Realtime and observability per project, a domain per project, and a limit on the number of projects per server.
- Done in December 2026: every new project has its own stack (database, Auth, Data API, storage, keys). Still to do: a "Move to its own stack" action for projects of the old kind, a domain per project, and a limit on the number of projects per server.
- Automate dynamic Kong/Traefik routing for branch custom domains (`updateSocketBranchDomain`) and per-project isolated PostgREST endpoints without manual restarts.
- Add schema diff and dry-run SQL merge/promote workflows from sandbox branches into `public` (`main`).

### Phase 4 — Distributed Compute & Gateway Hardening
- Add mTLS/HMAC request signing, auto-reconnect backoff, live streaming task logs, and cron/queue execution to `gateways/compute/socket-worker.sh`.
- Add multipart uploads, bucket policies, and signed URL expiry enforcement to `gateways/storage/socket-storage.php`.
- Add `mysql_fdw` to the Postgres image: the pinned image does not include it, so the MySQL connector cannot create foreign tables yet and Studio says so. Then extend it to bidirectional sync and additional foreign data wrappers.

### Phase 5 — Ecosystem Readiness & End-to-End QA
- Done in December 2026: the conformance suite in `conformance/` checks Auth, the Data API with row security, Realtime, Storage signed addresses and RPC with `@supabase/supabase-js`, and the Socket contract on top. Still to do: run it in a GitHub workflow against a fresh stack, and publish the pass list with each release.
- Continuously validate one-click deployment templates (`install.sh`, `templates/dokploy.json`, `templates/coolify.yaml`) on clean Linux hosts.
- Upgrade the pinned services (Auth, PostgREST, Storage, Realtime, Postgres) to current releases, with a tested upgrade path for existing data.
- Add Edge Functions. (The connection pooler is done, see "Connection Pooler and Outside Access".)
- Server functions run on the default project (see "Server Functions"). Still to do: projects with their own stack, functions in the project bundle, and a connection pooler.
- Bring `pnpm typecheck` and the Studio unit tests to zero failures on `main`, and run them in a GitHub workflow.
- Expand contributor documentation, API reference guides, and versioned release packaging for the open-source community.
