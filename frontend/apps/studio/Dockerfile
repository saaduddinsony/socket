# To be run in the root of the turbo monorepo
# NOTE: It's highly recommended to use the new builder, Buildkit. https://docs.docker.com/build/buildkit/
## USAGE:
# Build:        docker build . -f apps/studio/Dockerfile --target production -t studio:latest
# Run:          docker run -p 3000:3000 supabase/studio
# Deploy:       docker push supabase/studio:latest
# Clean build:
#    docker builder prune
#    docker build . -f apps/studio/Dockerfile --target production -t studio:latest --no-cache

FROM node:22-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"

# Fixes issues with Sentry CLI and SSL certificates during build
# TODO: Git is added because it's needed to build libpg, remove it once they publish a binary on the S3 bucket
RUN apt-get update -qq && \
  apt-get install -y --no-install-recommends \
  git \
  python3 \
  ca-certificates \
  build-essential && \
  rm -rf /var/lib/apt/lists/* && \
  update-ca-certificates

RUN npm install -g pnpm@10.24.0

WORKDIR /app

# Prune unneeded dependencies with turbo (from apps/ for example)
FROM base AS turbo
COPY . .

RUN pnpm dlx turbo@2.9.3 prune studio --docker

# Install dev dependencies (only if needed)
FROM base AS deps
COPY --from=turbo /app/out/json ./
COPY --from=turbo /app/out/pnpm-lock.yaml ./
COPY ./patches/ ./patches

# No need to clean cache because production uses standalone build
RUN pnpm install --frozen-lockfile

# dev contains dependencies and source code not compiled
FROM deps AS dev
COPY --from=turbo /app/out/full ./
ENTRYPOINT ["docker-entrypoint.sh"]
EXPOSE 8082
CMD ["pnpm", "dev:studio"]

# Compile Next.js
FROM dev AS builder

# Build-time env vars (NEXT_PUBLIC_* are baked into the bundle)
ARG NEXT_PUBLIC_IS_PLATFORM=false
ARG NEXT_PUBLIC_ENVIRONMENT=local
ARG NEXT_PUBLIC_API_URL=http://localhost:8000/api
ARG NEXT_PUBLIC_GOTRUE_URL=http://localhost:8000/auth/v1
ARG NEXT_PUBLIC_SITE_URL=
ARG NEXT_PUBLIC_HCAPTCHA_SITE_KEY=10000000-ffff-ffff-ffff-000000000001
# Whether the FE renders/executes the hCaptcha widget. CI wires this from the
# same HCAPTCHA_ENABLED var that toggles GoTrue's server-side verification.
# Baked at build time (GoTrue reads it at deploy time), so flips are not atomic
# — bring the server-side verification up before turning this on, and turn this
# off before taking the server config down. Ships disabled.
ARG NEXT_PUBLIC_HCAPTCHA_ENABLED=false
# Whether the FE renders the "Continue with Google" button. Baked at build time
# while the auth server reads its provider config at deploy time, so flips are
# not atomic — bring the server config up before turning this on, and turn this
# off before taking the server config down. Ships disabled.
ARG NEXT_PUBLIC_GOOGLE_AUTH_ENABLED=false
ARG NEXT_PUBLIC_MCP_URL=
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_GA_MEASUREMENT_ID=
ARG NEXT_PUBLIC_REDDIT_PIXEL_ID=
ARG NEXT_PUBLIC_GOOGLE_ADS_ID=
# Microsoft Clarity project id. Unlike the analytics ids above (which CI injects
# and which default empty/off), this defaults to our project so app.powabase.ai
# tracks without extra build-arg wiring; override per-deployment. lib/clarity.tsx
# still host-gates the script to app.powabase.ai regardless of this value.
ARG NEXT_PUBLIC_CLARITY_ID=x418r07bor
# Google Tag Manager container id. Hosted builds inject this from a production
# environment variable and hard-fail when it is empty, like GA/Reddit; it
# defaults empty/off here for local and self-hosted builds.
ARG NEXT_PUBLIC_GTM_ID=
ARG NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL=
ARG NEXT_PUBLIC_GOOGLE_ADS_PAID_LABEL=
# Upstream Supabase self-host feature-disable knob: comma-separated feature
# keys (e.g. "billing:all,credits:enabled"), read by
# apps/studio/data/profile/profile-query.ts's getProfile() only when
# !IS_PLATFORM, merged into profile.disabled_features. Does NOT touch that
# shared JSON, so this is safe to override per-deployment.
#
# Self-host Socket builds enable Project Copilot with self-hosted LLM keys and accidental deletion safeguards.
ARG NEXT_PUBLIC_DISABLED_FEATURES=billing:all,billing:plan_picker,credits:enabled
# Per-project subdomain base: each project is served at `<ref>.${PROJECT_DOMAIN_BASE}`.
# csp.js reads this while the build evaluates next.config.js headers(), so the
# CSP allow-list for the per-project hosts (Storage uploads, Realtime WS) is fixed
# at image-build time. Override it for a deployment whose projects live under a
# different domain; setting the same variable at runtime cannot change the CSP.
ARG PROJECT_DOMAIN_BASE=p.powabase.ai

ENV NEXT_PUBLIC_IS_PLATFORM=$NEXT_PUBLIC_IS_PLATFORM
ENV NEXT_PUBLIC_ENVIRONMENT=$NEXT_PUBLIC_ENVIRONMENT
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_PUBLIC_GOTRUE_URL=$NEXT_PUBLIC_GOTRUE_URL
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
ENV NEXT_PUBLIC_HCAPTCHA_SITE_KEY=$NEXT_PUBLIC_HCAPTCHA_SITE_KEY
ENV NEXT_PUBLIC_HCAPTCHA_ENABLED=$NEXT_PUBLIC_HCAPTCHA_ENABLED
ENV NEXT_PUBLIC_GOOGLE_AUTH_ENABLED=$NEXT_PUBLIC_GOOGLE_AUTH_ENABLED
ENV NEXT_PUBLIC_MCP_URL=$NEXT_PUBLIC_MCP_URL
ENV NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY
ENV NEXT_PUBLIC_GA_MEASUREMENT_ID=$NEXT_PUBLIC_GA_MEASUREMENT_ID
ENV NEXT_PUBLIC_GTM_ID=$NEXT_PUBLIC_GTM_ID
ENV NEXT_PUBLIC_REDDIT_PIXEL_ID=$NEXT_PUBLIC_REDDIT_PIXEL_ID
ENV NEXT_PUBLIC_GOOGLE_ADS_ID=$NEXT_PUBLIC_GOOGLE_ADS_ID
ENV NEXT_PUBLIC_CLARITY_ID=$NEXT_PUBLIC_CLARITY_ID
ENV NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL=$NEXT_PUBLIC_GOOGLE_ADS_SIGNUP_LABEL
ENV NEXT_PUBLIC_GOOGLE_ADS_PAID_LABEL=$NEXT_PUBLIC_GOOGLE_ADS_PAID_LABEL
ENV NEXT_PUBLIC_DISABLED_FEATURES=$NEXT_PUBLIC_DISABLED_FEATURES
ENV PROJECT_DOMAIN_BASE=$PROJECT_DOMAIN_BASE
ENV SENTRY_IGNORE_API_RESOLUTION_ERROR=1
ENV SKIP_ASSET_UPLOAD=1
ENV NEXT_TELEMETRY_DISABLED=1

RUN pnpm --filter studio exec next build

# WAL-G saves every change of a database, for going back to a minute. Postgres 15's image has
# it and that of 17 does not, so Socket carries a copy, with the few libraries it needs, and
# puts it beside a database on 17 when that is switched on (provisioner/backup/job.mjs).
FROM supabase/postgres:15.8.1.085 AS wal-g
RUN set -eu; mkdir -p /out/lib; cp -L /usr/local/bin/wal-g /out/wal-g; \
  ldd /usr/local/bin/wal-g | grep -oE '/[^ ]+' | sort -u | while read -r file; do \
    cp -Lf "$file" /out/lib/; done; \
  ln -s "$(basename "$(ls /out/lib/ld-linux*)")" /out/lib/loader; \
  /out/lib/loader --library-path /out/lib /out/wal-g --version

# Copy only compiled code and dependencies. Not from `base`, which holds compilers
# that the running container has no use for. Debian trixie has the PostgreSQL 17
# client tools, which export, import and backups need; they work with older servers.
# PgBouncer and openssl are for the connection pooler (provisioner/pooler.sh), which the
# project helper starts from this same image when a project turns its pooler on.
FROM node:22-trixie-slim AS production

RUN apt-get update -qq && \
  apt-get install -y --no-install-recommends ca-certificates postgresql-client-17 pgbouncer openssl && \
  rm -rf /var/lib/apt/lists/* && \
  pg_dump --version && \
  pgbouncer --version

WORKDIR /app

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs

COPY --from=builder /app/apps/studio/public ./apps/studio/public
COPY --from=builder /app/apps/studio/.next/standalone ./
COPY --from=builder /app/apps/studio/.next/static ./apps/studio/.next/static
# The project helper: plain Node, no dependencies. It runs as its own service from this image.
COPY --from=builder /app/apps/studio/provisioner ./apps/studio/provisioner
# The scripts of the functions service (supabase/edge-runtime). They do not run in this
# image; the compose file and the project helper copy them into that service.
COPY --from=builder /app/apps/studio/functions-runtime ./apps/studio/functions-runtime
# The links between servers: the main server's side (cluster/hub.mjs) and the agent a
# joined server runs (cluster/node.mjs). Plain Node as well.
COPY --from=builder /app/apps/studio/cluster ./apps/studio/cluster
# Docker Compose as one program, for the updater (provisioner/update.mjs). It restarts the
# services with the same tool that started them. Studio itself never runs it.
COPY --from=docker/compose-bin:v5.8.1 /docker-compose /usr/local/bin/docker-compose

COPY --from=wal-g /out ./wal-g

# SQL Editor saved queries persist to the filesystem (SNIPPETS_MANAGEMENT_FOLDER).
# Pre-create the dir so the chown below makes it writable by the runtime user; a
# named volume mounted here then inherits that ownership on first mount (a fresh
# volume would otherwise be root-owned → EACCES / 500 on the first save).
# The same goes for the backups and the Auth settings.
RUN mkdir -p /app/snippets /app/backups /app/auth-config /app/service-config /app/project-keys /app/cluster-data /app/cluster-token

# The pooler keeps its certificate here, in a volume of its own (same ownership rule as above).
RUN mkdir -p /var/lib/socket-pooler && chown nextjs:nodejs /var/lib/socket-pooler

RUN chown -R nextjs:nodejs /app
USER nextjs

# The release this image belongs to, e.g. 1.2.3. Empty for a build that is not a release.
# Last, so that a new version number does not rebuild the layers above.
ARG SOCKET_VERSION=
ENV SOCKET_VERSION=$SOCKET_VERSION

EXPOSE 3001
ENV HOSTNAME="0.0.0.0"
ENV PORT=3001
ENV SNIPPETS_MANAGEMENT_FOLDER=/app/snippets
HEALTHCHECK --interval=5s --timeout=5s --retries=3 CMD node -e "fetch('http://localhost:3001/api/get-utc-time').then((r) => {if (r.status !== 200) throw new Error(r.status)})"
CMD ["node", "apps/studio/server.js"]
