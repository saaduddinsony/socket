#!/usr/bin/env bash
# Switches the code runner on in a started stack, sends it programs that try to get out, looks
# at the walls behind the sandbox as such a program would find them, and lets an agent run a
# program after a person said yes. A stand-in answers for the model provider.
#
#   tests/stack/code.sh             in the folder with docker-compose.yml and .env
#
# It makes a project and uploads files, so it is for a throwaway install only.
# NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

here=$(cd "$(dirname "$0")/../.." && pwd)
base=${SOCKET_URL:-http://localhost:8000}
jar=$(mktemp)
work=$(mktemp -d)
names="code-check-model code-check-ai code-check-two"
runner=socket-default-code-runner
trap 'docker rm -f $names >/dev/null 2>&1 || true; rm -rf "$jar" "$work"' EXIT

env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "FAILED: $*" >&2
  docker logs --tail 40 "$runner" >&2 2>&1 || true
  exit 1
}
studio() {
  local method=$1 path=$2 body=${3:-}
  curl -sS -b "$jar" -c "$jar" -X "$method" -w '\n%{http_code}' \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "$base$path"
}
status_of() { tail -n 1 <<<"$1"; }
body_of() { sed '$d' <<<"$1"; }
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
service=$(env_value SERVICE_ROLE_KEY)

switch_on() { # project
  local answer state
  answer=$(studio PATCH "/api/platform/projects/$1/code-runner" '{"enabled":true}')
  [ "$(status_of "$answer")" = 202 ] || fail "switching it on answered $(status_of "$answer"): $(body_of "$answer")"
  for attempt in $(seq 120); do
    answer=$(studio GET "/api/platform/projects/$1/code-runner")
    state=$(body_of "$answer" | json "d['state']")
    [ "$state" = running ] && return 0
    [ "$state" != failed ] || break
    sleep 2
  done
  fail "the code runner is $state: $(body_of "$answer")"
}
# container of the AI service, language, program: what the AI service gets back
program() {
  docker exec -i "$1" python -c '
import json, sys
from agentic_project_service.services import code_runner
print(json.dumps(code_runner.run_program(sys.argv[1], sys.stdin.read(), [], 30)))' "$2" <<<"$3"
}
# A service-role call to the default project's AI service (where the workflow engine runs).
pa() {
  local method=$1 path=$2 body=${3:-}
  docker exec -i default-project-api curl -sS -X "$method" -H "Authorization: Bearer $service" -H "apikey: $service" \
    ${body:+-H 'Content-Type: application/json' -d "$body"} "http://localhost:5000/api$path"
}

step "It is off, and only the dashboard login can switch it on"
code=$(curl -sS -o /dev/null -w '%{http_code}' -X PATCH -H 'Content-Type: application/json' -H "apikey: $service" \
  -H "Authorization: Bearer $service" -d '{"enabled":true}' "$base/api/platform/projects/default/code-runner")
[ "$code" = 401 ] || fail "a project key got $code instead of 401"
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
[ "$(status_of "$(studio POST /api/self-hosted/sign-in "$login")")" = 200 ] || fail "sign-in"
answer=$(studio GET /api/platform/projects/default/code-runner)
body_of "$answer" | json "(d['available'], d['enabled'], d['state'], d['aiOutdated'])" | grep -qx "(True, False, 'off', False)" ||
  fail "unexpected at the start: $(body_of "$answer")"
[ -z "$(docker ps -aq --filter "name=$runner")" ] || fail "its container is there before anyone asked for it"
# A file from an earlier runner may still be there, but nothing answers behind it
! docker exec default-project-api python -c "
import socket
socket.socket(socket.AF_UNIX).connect('/run/code-runner/runner.sock')" 2>/dev/null || fail "something answers on the socket file"
echo "off, closed to a project's keys"

step "Switch it on"
switch_on default
image_arch=$(docker image inspect -f '{{.Architecture}}' "$(docker inspect -f '{{.Image}}' "$runner")")
[ "$image_arch" = "$(docker version --format '{{.Server.Arch}}')" ] || fail "it runs a $image_arch image"
docker inspect -f '{{.HostConfig.NetworkMode}} {{.HostConfig.ReadonlyRootfs}} {{.HostConfig.Privileged}} {{.HostConfig.CapDrop}} {{len .HostConfig.PortBindings}} {{len .NetworkSettings.Networks}}' "$runner" |
  tee "$work/walls"
grep -qx 'none true false \[ALL\] 0 1' "$work/walls" || fail "the container is not closed off as it should be"
! docker inspect -f '{{json .Config.Env}}' "$runner" | grep -qiE 'key|secret|password|token' || fail "it was given a secret"
echo "running on $image_arch"

step "Programs that try to get out, sent the way the AI service sends them"
docker exec -i default-project-api python - <"$here/code-runner/tests/hostile.py" || fail "see above"

step "Programs that need too much memory, alone and next to good ones"
docker exec -i default-project-api python - /run/code-runner/runner.sock 20 <"$here/code-runner/tests/memory.py" || fail "see above"
# The same runner with two places, which a server's owner can ask for
image=$(docker inspect -f '{{.Config.Image}}' "$runner")
docker run -d --name code-check-two --network none --read-only --ipc none --restart unless-stopped \
  --cap-drop ALL --cap-add SETUID --cap-add SETGID --cap-add KILL --cap-add CHOWN --security-opt no-new-privileges:true \
  --memory 1536m --memory-swap 1536m --cpus 1 --pids-limit 192 -v code-check-two:/run/code-runner \
  -e CODE_RUNNER_AT_ONCE=2 -e CODE_RUNNER_PER_HOUR=10000 "$image" >/dev/null
for attempt in $(seq 30); do docker exec code-check-two test -S /run/code-runner/runner.sock && break; sleep 1; done
docker run --rm -i --network none -v code-check-two:/run/code-runner \
  --entrypoint python "$(docker inspect -f '{{.Config.Image}}' default-project-api)" - /run/code-runner/runner.sock 60 \
  <"$here/code-runner/tests/memory.py" || fail "see above"
for each in "$runner" code-check-two; do
  [ "$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$each")" = "running 0" ] || fail "$each did not stay up"
done
# The programs were stopped at their own limit, and not by the kernel at the container's
kills=$(docker exec code-check-two sh -c 'cat /sys/fs/cgroup/memory.events /sys/fs/cgroup/memory/memory.oom_control 2>/dev/null || true' | sed -n 's/^oom_kill //p')
[ "$kills" = 0 ] || fail "the kernel stopped $kills programs of code-check-two"
docker rm -f code-check-two >/dev/null
docker volume rm code-check-two >/dev/null

step "The walls behind the sandbox, for a program that broke out of it"
knock='await Deno.connect({transport: "unix", path: "/run/code-runner/runner.sock"}); Deno.exit(0)'
# It can be opened by the user of the AI service, so a refusal below is about the user
docker exec -u 10001:10001 "$runner" deno eval "$knock" >/dev/null 2>&1 || fail "the way to try the socket file does not work"
# As the user that programs run as, which `docker exec` gives the same rights
docker exec -i -u 20001:20001 -e KNOCK="$knock" "$runner" bash -s >"$work/inside" <<'INSIDE'
try() { local name=$1; shift; if timeout 5 "$@" >/dev/null 2>&1; then echo "OPEN: $name"; else echo "closed: $name"; fi; }
try "a web address" bash -c 'exec 3<>/dev/tcp/1.1.1.1/443'
try "the database" bash -c 'exec 3<>/dev/tcp/db/5432'
try "the cloud metadata address" bash -c 'exec 3<>/dev/tcp/169.254.169.254/80'
try "a name" getent hosts example.com
try "the settings of the supervisor" cat /proc/1/environ
try "the memory of the supervisor" head -c 1 /proc/1/mem
try "stopping the supervisor" kill -9 1
try "becoming root" setpriv --reuid=0 true
try "a new set of rights" unshare -Ur true
try "mounting" mount -t tmpfs none /tmp
for folder in / /tmp /var/tmp /run /run/code-runner /opt/runner /opt/runner/src /dev/shm /home /root; do
  try "writing in $folder" touch "$folder/x"
done
try "changing the runner" bash -c 'echo >>/opt/runner/src/run.js'
try "replacing the socket file" rm -f /run/code-runner/runner.sock
try "asking the runner itself" deno eval "$KNOCK"
[ "$(tail -n +3 /proc/net/dev | grep -vc 'lo:')" = 0 ] || echo "OPEN: a network card"
grep -qx 'CapEff:	0000000000000000' /proc/self/status || echo "OPEN: rights"
grep -qx 'NoNewPrivs:	1' /proc/self/status || echo "OPEN: new rights"
[ -z "$(find / -xdev -perm /6000 -type f 2>/dev/null)" ] || echo "OPEN: a program with the rights of another user"
INSIDE
cat "$work/inside"
! grep -q OPEN "$work/inside" || fail "a wall is open"
[ "$(grep -c closed "$work/inside")" -ge 20 ] || fail "not everything was tried"
docker exec default-project-api sh -c 'touch /run/code-runner/x 2>/dev/null' && fail "the AI service can write in the folder"
[ "$(docker inspect -f '{{.State.Status}} {{.RestartCount}}' "$runner")" = "running 0" ] || fail "the runner did not survive"
echo "closed on every side"

step "An agent writes a program, a person says no, then yes"
image=$(docker inspect -f '{{.Config.Image}}' default-project-api)
docker rm -f $names >/dev/null 2>&1 || true
docker run -d --name code-check-model --network default-internal \
  -v "$here/ai/tests/support/stand_in_model.py:/stand_in_model.py:ro" "$image" python /stand_in_model.py 8080 >/dev/null
docker inspect -f '{{json .Config.Env}}' default-project-api |
  python3 -c 'import json,sys; print("\n".join(e for e in json.load(sys.stdin) if "\n" not in e))' >"$work/env"
docker run -d --name code-check-ai --network default-internal --env-file "$work/env" \
  -v socket-default-code-runner:/run/code-runner:ro -e SOCKET_AI_SKIP_BACKUP=yes \
  -e OPENAI_API_KEY=code-check -e OPENAI_API_BASE=http://code-check-model:8080/v1 -e OPENAI_BASE_URL=http://code-check-model:8080/v1 \
  "$image" gunicorn --bind 0.0.0.0:5000 --workers 1 --threads 8 --worker-class gthread --timeout 120 'agentic_project_service.main:create_app()' >/dev/null
docker network connect default-network code-check-ai
ai() {
  local method=$1 path=$2
  shift 2
  docker exec -i code-check-ai curl -sS -N -m 150 -X "$method" -H "Authorization: Bearer $service" "$@" "http://localhost:5000/api$path"
}
post() { ai POST "$1" -H 'Content-Type: application/json' -d "$2"; }
for attempt in $(seq 60); do
  docker exec code-check-ai curl -sf http://localhost:5000/health >/dev/null 2>&1 && break
  [ "$attempt" -lt 60 ] || fail "the copy of the AI service did not start: $(docker logs --tail 20 code-check-ai 2>&1)"
  sleep 2
done
curl -sS -o /dev/null -X POST -H "Authorization: Bearer $service" -H "apikey: $service" -H 'Content-Type: application/json' \
  -d '{"id":"code-check","name":"code-check","public":false}' "$base/storage/v1/bucket"
printf 'city,sales\nDhaka,3\nOslo,4\n' >"$work/sales.csv"
curl -sSf -o /dev/null -X POST -H "Authorization: Bearer $service" -H "apikey: $service" -H 'Content-Type: text/csv' -H 'x-upsert: true' \
  --data-binary "@$work/sales.csv" "$base/storage/v1/object/code-check/sales.csv" || fail "uploading the table"
agent=$(post /agents '{"name":"Code check","model":"gpt-4o-mini","system_prompt":"You are helpful."}' | json 'd["id"]')
post "/agents/$agent/tools" '{"tool_type":"builtin","tool_name":"code_execute"}' >/dev/null
python3 - >"$work/question" <<'PY'
import json
code = """import pandas as pd
import matplotlib.pyplot as plt
table = pd.read_csv('sales.csv')
print('total', table.sales.sum())
table.plot.bar(x='city', y='sales')
plt.savefig('/output/sales.png')
"""
call = {"language": "python", "code": code, "files": [{"bucket": "code-check", "path": "sales.csv"}]}
print(json.dumps({"message": "use code_execute " + json.dumps(call)}))
PY
# A browser asks for compressed answers. A compressed stream would keep the question back
# until the run is over, so the dashboard has to pass a run on as it is.
# A run without a provider key ends before it streams, so there is a made-up key for this one.
sql() { docker exec -i default-db psql -U postgres -v ON_ERROR_STOP=1 -qAt; }
made_up=$(docker exec default-project-api python -c "
from agentic_project_service.services.encryption import encrypt_api_key
print(encrypt_api_key('made-up'))")
[ "$(sql <<<"select count(*) from ai.ai_provider_keys where provider = 'openai'")" = 0 ] || fail "the project has a provider key already"
sql <<<"insert into ai.ai_provider_keys (provider, api_key_encrypted) values ('openai', '$made_up')" || fail "storing a made-up key"
curl -sS -N -m 20 -o /dev/null -D "$work/headers" -b "$jar" -H "Origin: $base" -H 'Accept-Encoding: gzip, br' -H 'Content-Type: application/json' \
  -d '{"message":"hello"}' "$base/api/platform/project-api/default/agents/$agent/run/stream" || true
sql <<<"delete from ai.ai_provider_keys where provider = 'openai'"
grep -qi '^content-type: text/event-stream' "$work/headers" || fail "the dashboard does not stream a run: $(cat "$work/headers")"
! grep -qi '^content-encoding' "$work/headers" || fail "the dashboard compresses a run, so a question would not show"
echo "the dashboard passes a run on as it happens"
# Somebody who may look at the project and no more
members=/api/platform/organizations/default-org-slug/members/invitations
token=$(body_of "$(studio POST "$members" "{\"email\":\"reader-$RANDOM$RANDOM@example.com\",\"role_id\":4}")" | json 'd["token"]')
press() { # server or reader, true or false: answers the waiting run in the dashboard, prints the status
  curl -sS -o "$work/pressed" -w '%{http_code}' -b "$work/$1" -H "Origin: $base" -H 'Content-Type: application/json' \
    -d "{\"approved\":$2}" "$base/api/platform/project-api/default/agents/runs/$run/approve"
}
cp "$jar" "$work/server"
code=$(curl -sS -o /dev/null -w '%{http_code}' -c "$work/reader" -H 'Content-Type: application/json' \
  -d '{"password":"a-long-password-of-a-reader","first_name":"Reader"}' "$base$members/$token")
[ "$code" = 200 ] || fail "joining as a read-only person answered $code"
ran() { docker logs "$runner" 2>&1 | grep -c '^python' || true; }
for approved in false true; do
  before=$(docker logs "$runner" 2>&1 | grep -c '^python' || true)
  ai POST "/agents/$agent/run/stream" -H 'Content-Type: application/json' -d @- <"$work/question" >"$work/answer" &
  asking=$!
  for attempt in $(seq 60); do
    grep -q approval_requested "$work/answer" && break
    [ "$attempt" -lt 60 ] || fail "nobody was asked: $(tail -c 1500 "$work/answer")"
    sleep 1
  done
  grep approval_requested "$work/answer" | grep -q 'read_csv' || fail "the question does not show the program"
  [ "$(docker logs "$runner" 2>&1 | grep -c '^python' || true)" = "$before" ] || fail "it ran before anyone said yes"
  run=$(sed -n 's/^data: //p' "$work/answer" | python3 -c '
import json, sys
print([e["run_id"] for e in map(json.loads, filter(str.strip, sys.stdin)) if e.get("run_id")][-1])')
  code=$(press reader true)
  [ "$code" = 403 ] || fail "a read-only person who says yes gets $code: $(cat "$work/pressed")"
  sleep 3
  [ "$(ran)" = "$before" ] || fail "it ran because a read-only person said yes"
  code=$(press server "$approved")
  [ "$code" = 200 ] && grep -q resumed "$work/pressed" || fail "the answer was not taken: $code $(cat "$work/pressed")"
  press server "$approved" >/dev/null # pressed twice
  wait "$asking"
  code=$(press server true)
  [ "$code" = 404 ] || fail "an answer to a run that is over gets $code: $(cat "$work/pressed")"
  sleep 3
  after=$(docker logs "$runner" 2>&1 | grep -c '^python' || true)
  if [ "$approved" = false ]; then
    [ "$after" = "$before" ] || fail "it ran although the person said no"
    echo "said no: nothing ran"
  fi
done
[ "$after" = $((before + 1)) ] || fail "it did not run after the yes: $(tail -c 1500 "$work/answer")"
sed -n 's/^data: //p' "$work/answer" | python3 -c '
import json, re, sys
text = "".join(json.dumps(e) for e in map(json.loads, filter(str.strip, sys.stdin)))
assert "total 7" in text, text[-1500:]
print(re.search(r"https?://[^\"\\]+/storage/v1/object/sign/agent-files/[0-9a-f]{32}/sales\.png\?token=[A-Za-z0-9._-]+", text)[0])' >"$work/link" ||
  fail "no output or no link: $(tail -c 2500 "$work/answer")"
# The path of the link, at the address this check uses
path=/storage/v1$(sed 's#^.*/storage/v1##' "$work/link")
curl -sSf -o "$work/sales.png" "$base$path" || fail "the link does not open"
[ "$(head -c 4 "$work/sales.png" | tail -c 3)" = PNG ] || fail "the link is not the chart"
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/storage/v1/object/public/$(sed -E 's#.*/sign/([^?]*)\?.*#\1#' "$work/link")")
[ "$code" != 200 ] || fail "the chart is open to everyone"
echo "a read-only person is refused, and a second press runs nothing"
echo "said yes: it read the table, printed the total and drew a chart that only the link opens"

step "The largest file is kept, and never in a bucket that is public"
bucket() { # method, path, optional JSON
  curl -sS -X "$1" -H "Authorization: Bearer $service" -H "apikey: $service" ${3:+-H 'Content-Type: application/json' -d "$3"} "$base/storage/v1/bucket$2"
}
keep() { # runs a program that writes 20 MB and keeps the file as an agent's run does
  docker exec -i code-check-ai python - <<'PY'
import json
from agentic_project_service.services import code_runner
from agentic_project_service.tools.builtin import _keep_program_files
code = "open('/output/most.bin', 'wb').write(b'socket' * 3_333_333 + b'ab')"
answer = code_runner.run_program("python", code, [], 30)
kept, note = _keep_program_files(answer["files"], None)
print(json.dumps({"status": answer["status"], "files": kept, "note": note}))
PY
}
grep -q '"public":false' <<<"$(bucket GET /agent-files)" || fail "the bucket is not private: $(bucket GET /agent-files)"
# As if a person had made it for something else
bucket PUT /agent-files '{"id":"agent-files","name":"agent-files","public":true}' >/dev/null
keep >"$work/kept"
[ "$(json '(d["status"], [f["bucket"] for f in d["files"]], "agent-files-private" in (d["note"] or ""))' <"$work/kept")" = "('ok', ['agent-files-private'], True)" ] ||
  fail "a file of 20 MB: $(head -c 1000 "$work/kept")"
kept_at=$(json 'd["files"][0]["bucket"] + "/" + d["files"][0]["path"]' <"$work/kept")
code=$(curl -sS -o /dev/null -w '%{http_code}' "$base/storage/v1/object/public/$kept_at")
[ "$code" != 200 ] || fail "the file is open to everyone"
sum=$(curl -sS -H "Authorization: Bearer $service" -H "apikey: $service" "$base/storage/v1/object/$kept_at" | sha256sum | cut -d' ' -f1)
[ "$sum" = "$(python3 -c 'import hashlib; print(hashlib.sha256(b"socket" * 3_333_333 + b"ab").hexdigest())')" ] || fail "the file is not whole"
grep -q '"public":true' <<<"$(bucket GET /agent-files)" || fail "the bucket of the person was changed"
bucket PUT /agent-files-private '{"id":"agent-files-private","name":"agent-files-private","public":true}' >/dev/null
keep >"$work/kept"
[ "$(json '(d["files"], "were not kept" in (d["note"] or ""))' <"$work/kept")" = "([], True)" ] || fail "it was kept in public: $(head -c 1000 "$work/kept")"
for name in agent-files agent-files-private; do
  bucket PUT "/$name" "{\"id\":\"$name\",\"name\":\"$name\",\"public\":false}" >/dev/null
done
echo "20 MB came back whole, in a bucket of its own, and the public one stayed as it was"
ai DELETE "/agents/$agent" >/dev/null

step "A project of its own has a runner of its own"
answer=$(studio POST /api/platform/projects '{"name":"Code check","db_pass":"stack-check-Passw0rd","organization_slug":"default-org-slug"}')
[[ $(status_of "$answer") =~ ^20[01]$ ]] || fail "making a project answered $(status_of "$answer"): $(body_of "$answer")"
ref=$(body_of "$answer" | json "d['ref']")
for attempt in $(seq 90); do
  [ "$(body_of "$(studio GET "/api/platform/projects/$ref/status")" | json "d['status']")" = ACTIVE_HEALTHY ] && break
  [ "$attempt" -lt 90 ] || fail "the project does not start"
  sleep 4
done
answer=$(studio GET "/api/platform/projects/$ref/code-runner")
body_of "$answer" | grep -q 'AI service' || fail "without AI it should say what is missing: $(body_of "$answer")"
[ "$(status_of "$(studio PATCH "/api/platform/projects/$ref/services" '{"services":{"ai":true}}')")" = 202 ] || fail "switching AI on"
for attempt in $(seq 90); do
  state=$(body_of "$(studio GET "/api/platform/projects/$ref/services")" | json "[s['state'] for s in d['services'] if s['name'] == 'ai'][0]")
  [ "$state" = running ] && break
  [ "$attempt" -lt 90 ] || fail "the AI service of the project is $state"
  sleep 4
done
switch_on "$ref"
# The containers go by the project's internal name
own=$(docker ps --format '{{.Names}}' | grep -E '^socket-.+-code-runner$' | grep -v "^$runner$")
[ "$(wc -l <<<"$own")" = 1 ] || fail "expected one more code runner, found: $own"
api=${own%-code-runner}-ai-api
[ "$(program "$api" python 'print(6 * 7)' | json "(d['status'], d['stdout'])")" = "('ok', '42\n')" ] || fail "it does not run a program"
[ "$(docker inspect -f '{{(index .Mounts 0).Name}}' "$own")" != "$(docker inspect -f '{{(index .Mounts 0).Name}}' "$runner")" ] ||
  fail "two projects share a socket file"
[ "$(status_of "$(studio DELETE "/api/platform/projects/$ref")")" = 200 ] || fail "deleting the project"
for attempt in $(seq 30); do
  [ -n "$(docker ps -aq --filter "name=$own")" ] || break
  [ "$attempt" -lt 30 ] || fail "the code runner of the deleted project is still there"
  sleep 1
done
echo "its own container and its own socket file, gone with the project"

step "A workflow's code block runs in the runner"
wf=$(pa POST /workflows '{"name":"Code block check"}' | json "d['id']")
first=$(python3 -c 'import uuid; print(uuid.uuid4())')
calc=$(python3 -c 'import uuid; print(uuid.uuid4())')
graph() { # the code of its code block
  python3 - "$first" "$calc" "$1" <<'PY'
import json, sys
first, calc, code = sys.argv[1:]
print(json.dumps({"blocks": [{"id": first, "type": "starter", "config": {}},
                             {"id": calc, "type": "code", "config": {"code": code}}],
                  "edges": [{"source": first, "target": calc}]}))
PY
}
run_wf() { pa POST "/workflows/$wf/execute" '{}'; }
# It notes where it ran: the runner has neither the service's settings nor its packages
where='import os
output = [6 * 7, "JWT_SECRET" in os.environ]'
for time in first second; do # a block stays in the runner when the workflow is saved again
  saved=$(pa PUT "/workflows/$wf/graph" "$(graph "$where")")
  grep -q '"error"' <<<"$saved" && fail "saving the workflow, the $time time: $saved"
  out=$(run_wf)
  python3 -c 'import json,sys; sys.exit([42, False] not in [b.get("output", b) if isinstance(b, dict) else b for b in json.loads(sys.argv[1])["block_outputs"].values()])' "$out" ||
    fail "the code block, saved the $time time, answered: $out"
done
refused=$(pa PUT "/workflows/$wf/graph" "$(graph 'import requests
output = requests.get("https://example.com").status_code')")
grep -q 'API block' <<<"$refused" || fail "a block that imports the network was saved: $refused"
[ "$(pa GET /workflows/legacy-code-blocks '' | json "d['count']")" = 0 ] || fail "a new block is listed as an old one"
echo "ran in the runner, also when saved twice, and a block that wants the network is refused"

step "Switch it off"
[ "$(status_of "$(studio PATCH /api/platform/projects/default/code-runner '{"enabled":false}')")" = 202 ] || fail "switching it off"
off_wf=$(run_wf)
grep -qi 'switched off' <<<"$off_wf" || fail "with the runner off the workflow code block should say so: $off_wf"
echo "with the runner off, the same workflow code block says so (no night-time crash)"
pa DELETE "/workflows/$wf" >/dev/null 2>&1 || true
[ -z "$(docker ps -aq --filter "name=$runner")" ] || fail "its container is still there"
off=$(docker exec -i default-project-api python - <<'PY'
import json
from agentic_project_service.services.tool_caller import ToolCaller
from agentic_project_service.tools.builtin import code_execute_handler
print(json.loads(code_execute_handler({"language": "python", "code": "print(1)", "_caller": ToolCaller.service()}, None))["error"])
PY
)
[[ $off == *"switched off"* ]] || fail "an agent gets: $off"
echo "gone, and an agent is told that it is off"

printf '\nPrograms run, and none got out, on %s.\n' "$(uname -m)"
