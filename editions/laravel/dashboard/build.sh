#!/bin/sh
# Builds Socket's dashboard as plain files for the edition that runs on PHP.
#   ./dashboard/build.sh <where to put it>
# It works on a copy of the source, since the dashboard's own server side has no place in the files.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
out=$1
copy=${SOCKET_DASHBOARD_COPY:-$(mktemp -d)/source}
if [ ! -d "$copy/frontend" ]; then git -C "$root" worktree add --detach "$copy" HEAD; fi
(cd "$copy/frontend" && pnpm install --frozen-lockfile --prefer-offline)
rm -rf "$copy/frontend/apps/studio/pages/api" "$copy/frontend/apps/studio/app/api" "$copy/frontend/apps/studio/proxy.ts" "$copy/frontend/apps/studio/out"
base=/__socket_base__
(
  cd "$copy/frontend"
  export SOCKET_STATIC=true NEXT_PUBLIC_SOCKET_EDITION=php NEXT_PUBLIC_BASE_PATH=$base NEXT_PUBLIC_API_URL=$base/api NEXT_PUBLIC_GOTRUE_URL=$base/auth/v1
  export NEXT_PUBLIC_IS_PLATFORM=false NEXT_PUBLIC_ENVIRONMENT=local NEXT_PUBLIC_HCAPTCHA_ENABLED=false
  export NEXT_PUBLIC_DISABLED_FEATURES=billing:all,billing:plan_picker,credits:enabled,ai:project_copilot,ai:assistant,storage:analytics,storage:vectors,database:replication,database:restore_to_new_project,infrastructure:read_replicas,project_settings:custom_domains,project_settings:log_drains,integrations:vercel,integrations:wrappers
  export SKIP_ASSET_UPLOAD=1 SENTRY_IGNORE_API_RESOLUTION_ERROR=1 NEXT_TELEMETRY_DISABLED=1 NODE_OPTIONS=--max-old-space-size=8192
  pnpm --filter studio exec next build
)
npm install --prefix "$here" --no-audit --no-fund --silent
node "$here/pack.mjs" "$copy/frontend/apps/studio" "$out"
