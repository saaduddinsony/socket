# Socket — Complete Engineering Memory, Architecture & Product Plan

> **Onboarding Prompt for Contributors & AI Agents (Claude, etc.)**
> Read this entire document before making any changes to Socket. It captures the complete architecture, deployment model, product vision, verified fixes, known pitfalls, key file map, and multi-phase roadmap. Always respect the **Critical Safety Rules** below (never run `docker compose down -v` or `smoke-test.sh` against a production deployment, and never commit or print secrets).

---

## 1. Identity, Repository & Deployment

| Item | Value |
| --- | --- |
| **Product** | **Socket** — Next-generation open-source self-hosted Backend-as-a-Service (BaaS) built on Supabase + Powabase data planes, extended with native multi-tenancy, the Bencho.dev design system, autonomous AI agents/RAG/workflows, bare-metal compute clustering, drop-in S3/MySQL gateways, database branching, and a full 10-page self-hosted observability suite. |
| **GitHub Repo** | `https://github.com/saaduddinsony/socket` (branch: `main`, HEAD commit: `f83aa72`) |
| **Studio Image** | `ghcr.io/saaduddinsony/powabase-studio:latest` (`linux/amd64`) |
| **Default Gateway Port** | Kong API Gateway on port `:8000` (routing Studio, GoTrue Auth, PostgREST, Storage, Realtime, and Socket AI Engine) |
| **Deployment Targets** | Self-hosted Docker Compose (`docker-compose.yml` / `install.sh`), Dokploy (`templates/dokploy.json`), Coolify (`templates/coolify.yaml`) |
| **Database Engine** | PostgreSQL 15 with `pgvector` and isolated `_socket_metadata` schema |

### Critical Safety Rules
1. **NEVER run `docker compose down -v` or `smoke-test.sh` against a production deployment.** `smoke-test.sh` is **destructive** and wipes persistent Docker volumes (`default_db-data`, `default_db-config`, `default_sparse-indexes`, `default_studio-snippets`).
2. **NEVER commit `.env` or `.env.local`**, and never print or expose secret values (`ANON_KEY`, `SERVICE_ROLE_KEY`, `JWT_SECRET`, `POSTGRES_PASSWORD`, `GH_TOKEN`, or SSH key contents).
3. **Studio Image Builds**: Run via GitHub Actions (`.github/workflows/build-studio.yml`, `workflow_dispatch`, pushes `ghcr.io/saaduddinsony/powabase-studio:latest` for `linux/amd64`) or directly on your host.

---

## 2. Product Vision & Competitive Edge (Socket vs Supabase)

**Core Goal**: Match Supabase's visual polish and developer ergonomics while unlocking everything Supabase paywalls, gates behind private alphas, or disables in self-hosted mode — making Socket future-proof and standout in the market.

### Key Pillars Where Socket Goes Beyond Supabase
- **True Self-Hosted Multi-Tenancy**: Create, isolate, and switch between multiple Organizations and Projects from the breadcrumb header switcher, backed by `_socket_metadata`, per-project schema isolation, scoped HS256 JWTs, dynamic PostgREST/Table Editor routing, and full Organization RBAC + member invitations.
- **Bencho.dev Design System**: High-contrast monochrome dark/light aesthetic (`#000000` / `#FFFFFF` / `#141414`), smooth corner circular-reveal theme toggle, full-radius pill CTAs (`9999px`), flat `24–28px` cards, zero "Upgrade from Free" upsell clutter, and interactive 3D eye-tracking bot avatar.
- **Bare-Metal Compute & Interactive Infrastructure Topology**:
  - Live VPS/server resource telemetry (`/api/platform/infrastructure/server-resources.ts`).
  - Draggable multi-region `InfrastructureDiagramCanvas.tsx` (Primary + Read Replicas + `+ Add Location`, theme-aware latency pills, connector edges, Reset View, copy controls).
  - Interactive pan/zoom `RegionalWorldMap.tsx` showing live server location.
  - **Multi-Node Compute & Remote Worker Clustering Engine** (`gateways/compute/socket-worker.sh`, no-root agent, heartbeat ingestion, distributed task dispatcher).
- **Hybrid-Cloud Gateways (cPanel / Shared Hosting Bridge)**:
  - Drop-in PHP S3-compatible storage gateway (`gateways/storage/socket-storage.php`) + Studio S3 Gateway manager (`pages/project/[ref]/storage/s3.tsx`) with SigV4 presigned URLs and live remote file browser.
  - Remote MySQL/cPanel connector via `mysql_fdw` with foreign schema auto-sync and live table/data explorer.
- **Full Self-Hosted Database Branching**: Sandbox schemas, `BranchDropdown` in top navigation breadcrumbs, and custom domain preview environment routing.
- **Native AI, RAG & Visual Workflows**:
  - Integrated Sources, RAG Knowledge Bases (`pgvector`, hybrid dense + sparse vectors, GraphIndex), Autonomous AI Agents, Orchestrations, and Runs.
  - StackAI/Opal-inspired infinite canvas **Workflows** (draggable Bencho expandable action cards, multiple Webhook/Response nodes, `Cmd+K` pill search).
  - **Project Copilot** (draggable physics avatar ball with surface collisions, Gemini-inspired speech-to-text chat tray, page-aware tutorial engine).
- **Full 10-Page Self-Hosted Observability Suite** (unlocked where Supabase hides Product reports, API Gateway, Database Connections, and Custom Reports in self-hosted mode):
  - Overview (`index.tsx`)
  - Database (`database.tsx` — Memory usage, Memory commitment, CPU usage, Network throughput, Database Size + Large Objects; all 4 time-series charts have interactive hover crosshairs, dynamic headline updates, gradient area fills, `Asia/Dhaka` popovers, and `(-o-)` marker toggle buttons)
  - Query Performance (`query-performance.tsx`) & Query Insights (`query-insights.tsx`)
  - API Gateway (`api-overview.tsx`)
  - Database Connections (`connections.tsx` — live sessions, filter pills, root-blocker filter)
  - Data API (`postgrest.tsx`), Auth (`auth.tsx`), Edge Functions (`edge-functions.tsx`), Storage (`storage.tsx`), Realtime (`realtime.tsx`)
  - Custom Reports (`[id].tsx`)
- **Zero-Lock-In Database Import/Export & Migrations**: Bencho dropzone for `.SQL`, `.DUMP`, and `.CSV`, direct Supabase/Powabase/MySQL migration using native Node `net` socket + `pg-meta` (zero external CLI dependency), plus full Database Migrations history view.

---

## 3. Stack Architecture

### The 12 Docker Services (`docker-compose.yml`)

| Service | Pinned Image | Role |
| --- | --- | --- |
| `studio` | `ghcr.io/saaduddinsony/powabase-studio:latest` | Socket Studio Next.js dashboard (Bencho UI + multi-tenancy) |
| `project-api` | `ghcr.io/powabase-ai/powabase-ai:0.4.0` | AI backend API (agents, knowledge bases, vector search, orchestrations) |
| `project-worker` | `ghcr.io/powabase-ai/powabase-ai:0.4.0` | Background worker (ingestion, chunking, embeddings) |
| `redis` | `redis:7-alpine` | Cache and Celery task broker |
| `kong` | `kong:2.8.1` | Central API gateway on port `8000` |
| `auth` | `supabase/gotrue:v2.184.0` | GoTrue authentication, JWT, OAuth, MFA |
| `rest` | `postgrest/postgrest:v14.1` | Auto-generated REST API directly over PostgreSQL |
| `storage` | `supabase/storage-api:v1.33.0` | Bucket-based object storage with presigned URLs |
| `imgproxy` | `darthsim/imgproxy:v3.30.1` | Dynamic image resizing and WebP conversion |
| `meta` | `supabase/postgres-meta:v0.95.1` | Schema introspection and Table Editor backplane |
| `realtime` | `supabase/realtime:v2.65.3` | WebSocket CDC broadcasts |
| `db` | `supabase/postgres:15.8.1.085` | PostgreSQL 15 with `pgvector` and `_socket_metadata` |

**Persistent Docker Volumes**: `default_db-data`, `default_db-config`, `default_sparse-indexes`, `default_studio-snippets`.

### The 15 `_socket_metadata` Tables (`frontend/apps/studio/lib/api/self-hosted/metadata.ts`)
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

### Deployment Tooling & Templates
- **1-Line Installer**: `install.sh` (verifies Docker, generates keys, starts the 12-service stack)
- **Key Generator**: `gen-keys.py`
- **Dokploy Template**: `templates/dokploy.json`
- **Coolify Template**: `templates/coolify.yaml`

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

### Verified Live Audit Status
Visually verified in Chrome on a live production Dokploy deployment with **0 console errors and 0 network errors** across:
- Project Home (`/project/default`)
- Table Editor, SQL Editor, Database Import/Export, Database Migrations (`/project/default/database/migrations`)
- Auth, Storage, Realtime Inspector (`/project/default/realtime/inspector`), Realtime Settings (`/project/default/realtime/settings`)
- Agents, Compute & Disk
- Full 10-page Observability Suite (including populated Overview metrics and interactive Database charts)

---

## 5. Known Pitfalls & Architectural Rules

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
6. **Repository test suite**:
   Run `pytest tests/` from the repo root to validate compose pinning, env/compose parity, key generation, licensing, README quickstart, disabled features, self-host wiring, and detemplated volumes.
7. **Dashboard login is enforced in Studio, not only in Kong**:
   `frontend/apps/studio/proxy.ts` checks `DASHBOARD_USERNAME` / `DASHBOARD_PASSWORD` on every Studio route except the ones listed in `lib/api/self-hosted/dashboard-auth.ts` (`/mcp`, compute worker callbacks, the worker script and the health check). Kong forwards the login (`hide_credentials: false`), so `docker-compose.yml`, `volumes/api/kong.yml` and the Studio image must be updated together. Bump `KONG_CONFIG_REVISION` when `kong.yml` changes, and never use backticks or `$` in it: the Kong entrypoint passes the file through the shell.
8. **`/mcp` authentication**:
   MCP clients send the service role key or a full-scope personal access token as `Authorization: Bearer`. The anon key is rejected.
9. **Organization slugs**:
   Slugs are editable. The first organization (`id = 1`) always answers to `default-org-slug` as well, so old links, invite links and scripts keep working. Look organizations up through the helpers in `metadata.ts` instead of comparing with the literal slug.

---

## 6. Key File Map (Paths Relative to Repo Root)

- **Metadata & Self-Hosted Backend Engine**:
  - `frontend/apps/studio/lib/api/self-hosted/metadata.ts` (15 `_socket_metadata` tables, HS256 JWT signing, org/project/branch/RBAC/gateway/compute CRUD)
  - `frontend/apps/studio/lib/api/self-hosted/query.ts`, `settings.ts`, `migrations.ts`, `logs.ts`, `lints.ts`, `generate-types.ts`, `mcp.ts`
  - `frontend/apps/studio/lib/api/apiHelpers.ts` (`pg-meta` header stripping)
- **Platform API Routes (`frontend/apps/studio/pages/api/platform/`)**:
  - `database/[ref]/observability-stats.ts`, `backups.ts`, `export.ts`, `import.ts`, `migrate.ts`, `pooling.ts`
  - `infrastructure/server-resources.ts`
  - `notifications/index.ts`
  - `projects/[ref]/infra-monitoring.ts`, `connection.ts`, `settings.ts`, `run-lints.ts`
  - `organizations/`, `auth/[ref]/`, `storage/[ref]/`, `pg-meta/[ref]/`, `project-api/[ref]/`
- **Observability Pages (`frontend/apps/studio/pages/project/[ref]/observability/`)**:
  - `index.tsx`, `database.tsx`, `connections.tsx`, `api-overview.tsx`, `query-performance.tsx`, `query-insights.tsx`, `postgrest.tsx`, `auth.tsx`, `edge-functions.tsx`, `storage.tsx`, `realtime.tsx`, `[id].tsx`
- **Project Home & Infrastructure UI (`frontend/apps/studio/components/interfaces/ProjectHome/`)**:
  - `InfrastructureDiagramCanvas.tsx`, `RegionalWorldMap.tsx`, `SupabaseProjectOverview.tsx`, `Home.tsx`, `OverviewStats.tsx`, `AdvisorSection.tsx`, `ServiceStatus.tsx`, `ServerLightGrid.tsx`
- **Hybrid Gateways**:
  - `gateways/compute/socket-worker.sh` (no-root remote compute worker agent)
  - `gateways/storage/socket-storage.php` (drop-in PHP S3-compatible gateway for cPanel/shared hosting)
- **Docker, CI & Templates**:
  - `docker-compose.yml`, `.env.example`, `install.sh`, `gen-keys.py`, `smoke-test.sh` (DESTRUCTIVE — never run on prod)
  - `.github/workflows/build-studio.yml`
  - `templates/dokploy.json`, `templates/coolify.yaml`
- **Tests (`tests/`)**:
  - `test_compose_pinned.py`, `test_env_compose_parity.py`, `test_gen_keys.py`, `test_licensing.py`, `test_readme_quickstart.py`, `test_studio_disabled_features.py`, `test_studio_self_host_wiring.py`, `test_volumes_detemplated.py`

---

## 7. Active Plan & Future Roadmap

### Phase 1 — Build & Deploy Hygiene
- Ensure HEAD (`f83aa72`) and subsequent commits are built and published into `ghcr.io/saaduddinsony/powabase-studio:latest` via `build-studio.yml` or local/host builds.
- Keep `pytest tests/` passing across all 8 test files.
- Align `NEXT_PUBLIC_DISABLED_FEATURES` in `.github/workflows/build-studio.yml` with the intended Project Copilot availability (currently disables `ai:project_copilot` in CI builds).

### Phase 2 — Real Telemetry Pipelines & Automated Backups
- Wire real service metrics/log streams (Kong, PostgREST, GoTrue, Storage, Realtime) via a lightweight Postgres ring-buffer or Vector/Logflare sidecar into `api-overview`, `postgrest`, `auth`, `edge-functions`, `storage`, and `realtime` observability pages.
- Persist Custom Observability Reports (`observability/[id].tsx`) into `_socket_metadata` instead of ephemeral state.
- Implement real scheduled `pg_dump` backups (local persistent volume + optional remote S3 Gateway upload) backed by `/api/platform/database/[ref]/backups.ts` and `database/backups/scheduled.tsx`.

### Phase 3 — Multi-Tenancy & Branching Automation
- Automate dynamic Kong/Traefik routing for branch custom domains (`updateSocketBranchDomain`) and per-project isolated PostgREST endpoints without manual restarts.
- Add schema diff and dry-run SQL merge/promote workflows from sandbox branches into `public` (`main`).

### Phase 4 — Distributed Compute & Gateway Hardening
- Add mTLS/HMAC request signing, auto-reconnect backoff, live streaming task logs, and cron/queue execution to `gateways/compute/socket-worker.sh`.
- Add multipart uploads, bucket policies, and signed URL expiry enforcement to `gateways/storage/socket-storage.php`.
- Extend the `mysql_fdw` connector to bidirectional sync and additional foreign data wrappers.

### Phase 5 — Ecosystem Readiness & End-to-End QA
- Expand automated end-to-end SDK verification across `@supabase/supabase-js` client flows: GoTrue Auth signup/login, PostgREST CRUD with RLS, Realtime subscriptions, private Storage bucket signed URLs, and Postgres RPC execution.
- Continuously validate one-click deployment templates (`install.sh`, `templates/dokploy.json`, `templates/coolify.yaml`) on clean Linux hosts.
- Expand contributor documentation, API reference guides, and versioned release packaging for the open-source community.
