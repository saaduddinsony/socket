#!/usr/bin/env bash
# Asks the AI service of a started stack a question about a PDF and checks that the answer
# names the right page. A stand-in answers for OpenAI, so no key is needed and nothing
# leaves the machine (ai/tests/support/stand_in_model.py).
#
#   tests/stack/ai.sh               in the folder with docker-compose.yml and .env
#
# It runs a second copy of the AI service, with the settings of the first, that talks to the
# stand-in and has a queue of its own. It uploads files, so it is for a throwaway install only.
# NEVER run it on a server that holds real data.
set -euo pipefail

[ "${SOCKET_STACK_CHECK:-}" = throwaway ] ||
  { echo "Set SOCKET_STACK_CHECK=throwaway to confirm this install holds no real data." >&2; exit 1; }

here=$(cd "$(dirname "$0")/../.." && pwd)
work=$(mktemp -d)
names="stack-check-model stack-check-ai stack-check-ai-worker"
trap 'docker rm -f $names >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

step() { printf '\n== %s\n' "$*"; }
fail() {
  echo "FAILED: $*" >&2
  for name in $names; do echo "--- $name"; docker logs --tail 40 "$name" 2>&1 | sed -E 's/eyJ[A-Za-z0-9_.-]+/[key]/g'; done >&2
  exit 1
}
json() { python3 -c "import json,sys; d=json.load(sys.stdin); print($1)"; }
service=$(sed -n 's/^SERVICE_ROLE_KEY=//p' .env | tail -n 1)
run_key="stack-check-key-$RANDOM$RANDOM$RANDOM"

step "Start a copy of the AI service with a stand-in for OpenAI"
image=$(docker inspect -f '{{.Config.Image}}' default-project-api)
docker rm -f $names >/dev/null 2>&1 || true
docker run -d --name stack-check-model --network default-internal \
  -v "$here/ai/tests/support/stand_in_model.py:/stand_in_model.py:ro" \
  "$image" python /stand_in_model.py 8080 >/dev/null
for role in api worker; do
  source=default-project-$role
  name=stack-check-ai; [ $role = api ] || name=stack-check-ai-worker
  docker inspect -f '{{json .Config.Env}}' "$source" |
    python3 -c 'import json,sys; print("\n".join(e for e in json.load(sys.stdin) if "\n" not in e))' >"$work/env"
  # Database 7 of the queue: the stack's own worker must not take these jobs
  mapfile -t command < <(docker inspect -f '{{json .Config.Cmd}}' "$source" | python3 -c 'import json,sys; print("\n".join(json.load(sys.stdin)))')
  docker run -d --name "$name" --network default-internal --env-file "$work/env" \
    -e SOCKET_AI_SKIP_BACKUP=yes \
    -e CELERY_BROKER_URL=redis://redis-internal:6379/7 -e CELERY_RESULT_BACKEND=redis://redis-internal:6379/7 \
    -e OPENAI_API_KEY=stack-check-project-key -e OPENAI_API_BASE=http://stack-check-model:8080/v1 \
    -e OPENAI_BASE_URL=http://stack-check-model:8080/v1 \
    "$image" "${command[@]}" >/dev/null
  docker network connect default-network "$name"
done
ai() { # method, path, curl arguments
  local method=$1 path=$2
  shift 2
  docker exec stack-check-ai curl -sS -m 120 -X "$method" -H "Authorization: Bearer $service" "$@" "http://localhost:5000/api$path"
}
post() { ai POST "$1" -H 'Content-Type: application/json' -d "$2"; }
for attempt in $(seq 60); do
  docker exec stack-check-ai curl -sf http://localhost:5000/health >/dev/null 2>&1 && break
  [ "$attempt" -lt 60 ] || fail "the copy of the AI service did not start"
  sleep 2
done
echo "$image answers"

step "A PDF is read, cut into passages and indexed"
python3 - "$work/handbook.pdf" "$run_key" <<'PY'
import sys

PAGES = [
    ["Returns", "A customer may return a blender within 30 days of delivery.", "The receipt must be in the box."],
    ["Shipping", "Parcels leave the warehouse in Dhaka every morning at 9.", "Islands take two more days."],
    ["Warranty", "Every blender has a warranty of 24 months.", "The motor has a warranty of 60 months."],
]
objects = ["<< /Type /Catalog /Pages 2 0 R >>", None, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>"]
kids = []
for lines in PAGES:
    text = "BT /F1 14 Tf 72 720 Td 24 TL " + " ".join(f"({line}) Tj T*" for line in lines) + " ET"
    objects.append(f"<< /Length {len(text)} >>\nstream\n{text}\nendstream")
    content = len(objects)
    objects.append(f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents {content} 0 R "
                   "/Resources << /Font << /F1 3 0 R >> >> >>")
    kids.append(f"{len(objects)} 0 R")
objects[1] = f"<< /Type /Pages /Count {len(kids)} /Kids [{' '.join(kids)}] >>"
# A file that is already there is refused, so one that a failed run left behind must differ
out, offsets = f"%PDF-1.4\n%{hash(sys.argv[2])}\n".encode(), []
for number, body in enumerate(objects, 1):
    offsets.append(len(out))
    out += f"{number} 0 obj\n{body}\nendobj\n".encode()
start = len(out)
out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
out += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets)
out += f"trailer << /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF\n".encode()
open(sys.argv[1], "wb").write(out)
PY
docker cp -q "$work/handbook.pdf" stack-check-ai:/tmp/handbook.pdf
source_id=$(ai POST /sources/upload -F file=@/tmp/handbook.pdf | json 'd["id"]') || fail "the upload was refused"
for attempt in $(seq 60); do
  state=$(ai GET "/sources/$source_id" | json 'd["extraction_status"]')
  [ "$state" = extracted ] && break
  case $state in failed | cancelled) fail "reading the PDF: $(ai GET "/sources/$source_id")" ;; esac
  [ "$attempt" -lt 60 ] || fail "the PDF is still $state"
  sleep 2
done
kb=$(post /knowledge-bases '{"name":"Stack check","indexing_config":{"strategy":"chunk_embed","embedding_model":"text-embedding-3-small"},"retrieval_config":{"method":"vector_search","top_k":5}}' | json 'd["id"]') ||
  fail "making a knowledge base"
post "/knowledge-bases/$kb/sources" "{\"source_id\":\"$source_id\"}" >"$work/added"
for attempt in $(seq 60); do
  state=$(ai GET "/knowledge-bases/$kb/sources" | json 'd["items"][0]["index_status"]' 2>/dev/null || true)
  [ "$state" = indexed ] && break
  [ "$state" != failed ] || fail "indexing: $(ai GET "/knowledge-bases/$kb/sources")"
  [ "$attempt" -lt 60 ] || fail "the PDF is still '$state': $(cat "$work/added")"
  sleep 2
done
echo "read and indexed"

step "The answer cites the page, alone and in an orchestration, with a key of the run"
agent=$(post /agents '{"name":"Stack check","model":"gpt-4o-mini","system_prompt":"You are helpful."}' | json 'd["id"]')
orchestration=$(post /orchestrations '{"name":"Stack check","strategy":"supervisor","orchestrator_config":{"model":"gpt-4o"}}' | json 'd["id"]')
post "/orchestrations/$orchestration/entities" "{\"entity_type\":\"agent\",\"entity_ref_id\":\"$agent\",\"role_description\":\"knows the handbook\"}" >/dev/null
question="{\"message\":\"How long is the warranty of the motor?\",\"citations_enabled\":true,\"runtime_knowledge_bases\":[{\"id\":\"$kb\"}],\"provider_keys\":{\"openai\":\"$run_key\"}}"
for target in "agents/$agent" "orchestrations/$orchestration"; do
  post "/$target/run/stream" "$question" >"$work/answer"
  sed -n 's/^data: //p' "$work/answer" | python3 -c '
import json, sys
done = [e for e in map(json.loads, filter(str.strip, sys.stdin)) if e.get("event") == "complete"][-1]
[cited] = done["citations"]
assert "60 months" in done["content"], done["content"]
assert cited["page"] == 3 and cited["page_exact"] is True, cited
print(done["content"], "-> page", cited["page"])' || fail "${target%/*}: $(tail -c 1500 "$work/answer")"
  ! grep -qF "$run_key" "$work/answer" || fail "the key of the run came back in the answer"
done
docker exec stack-check-ai curl -sS http://stack-check-model:8080/seen >"$work/seen"
[ "$(json 'sorted({c["key"] for c in d if c["kind"] == "chat"})' <"$work/seen")" = "['$run_key']" ] || fail "the run used another key"
for name in stack-check-ai stack-check-ai-worker; do
  ! docker logs "$name" 2>&1 | grep -qF "$run_key" || fail "the key of the run is in the log of $name"
done
docker exec default-db pg_dump -U postgres --data-only postgres >"$work/dump" 2>/dev/null || fail "could not read the database"
grep -q 'warranty of 60 months' "$work/dump" || fail "the database does not hold the run"
! grep -qF "$run_key" "$work/dump" || fail "the key of the run is in the database"
echo "the key of the run was used, and is in no answer, log or table"

step "The dashboard passes a run on as it happens"
# A browser asks for compressed answers. A compressed stream reaches it only when the run is
# over, so a run that waits for an approval would never show its question. The run itself
# fails, because the key is made up, but what counts here is how its answer is sent.
env_value() { sed -n "s/^$1=//p" .env | tail -n 1; }
base=${SOCKET_URL:-http://localhost:8000}
login=$(python3 -c 'import json,sys; print(json.dumps({"username": sys.argv[1], "password": sys.argv[2]}))' \
  "$(env_value DASHBOARD_USERNAME)" "$(env_value DASHBOARD_PASSWORD)")
curl -sSf -o /dev/null -c "$work/cookies" -H 'Content-Type: application/json' -d "$login" "$base/api/self-hosted/sign-in" || fail "sign-in"
curl -sS -N -m 20 -o /dev/null -D "$work/headers" -b "$work/cookies" -H "Origin: $base" -H 'Accept-Encoding: gzip, br' \
  -H 'Content-Type: application/json' -d '{"message":"hello","provider_keys":{"openai":"stack-check-made-up-key"}}' \
  "$base/api/platform/project-api/default/agents/$agent/run/stream" || true
grep -qi '^content-type: text/event-stream' "$work/headers" || fail "it does not stream a run: $(cat "$work/headers")"
! grep -qi '^content-encoding' "$work/headers" || fail "it compresses a run, so a question would not show"
echo "not compressed, and not held back"

step "Deleting an agent that may read tables takes the agent and its login, and nothing else"
sql() { docker exec default-db psql -X -U postgres -qtAc "$1"; }
login_of() { echo "powabase_agent_${1//-/}"; }
has_login() { sql "select count(*) from pg_roles where rolname = '$(login_of "$1")'"; }
reads() { sql "select has_table_privilege('$(login_of "$1")', 'public.stack_check_shelf', 'select')"; }
sql "create table public.stack_check_shelf (id int); insert into public.stack_check_shelf values (1), (2), (3)"
tables=$(sql "select string_agg(oid::text, ',' order by oid) from pg_class where relkind in ('r', 'p', 'v', 'S')")
for who in reader stays; do
  made=$(post /agents "{\"name\":\"Reads tables, $who\",\"model\":\"gpt-4o-mini\",\"system_prompt\":\"-\"}" | json 'd["id"]')
  post "/agents/$made/tools" '{"tool_type":"builtin","tool_name":"database_query","config_override":{"schemas":{"public":["stack_check_shelf"]}}}' >/dev/null
  [ "$(has_login "$made") $(reads "$made")" = "1 t" ] || fail "the agent has no login for its tables"
  printf -v "$who" %s "$made"
done
# A conversation that somebody had with it
sql "insert into ai.agent_sessions (id, session_id, agent_id) values (gen_random_uuid(), 'sess_shelf', '$reader');
  insert into ai.agent_runs (id, run_id, session_id) select gen_random_uuid(), 'run_shelf', id from ai.agent_sessions where session_id = 'sess_shelf'"
answer=$(ai DELETE "/agents/$reader")
[ "$(has_login "$reader") $(sql "select count(*) from ai.agents where id = '$reader'")" = "0 0" ] || fail "the agent or its login is still there: $answer"
[ "$(sql "select count(*) from public.stack_check_shelf")" = 3 ] || fail "rows of its table are gone"
[ "$(sql "select string_agg(oid::text, ',' order by oid) from pg_class where relkind in ('r', 'p', 'v', 'S')")" = "$tables" ] || fail "a table is gone or new"
[ "$(has_login "$stays") $(reads "$stays")" = "1 t" ] || fail "another agent can no longer read the table"
[ "$(sql "select count(*) from ai.agent_runs where run_id = 'run_shelf'")" = 1 ] || fail "its saved run is gone"
ai DELETE "/agents/$stays" >/dev/null
[ "$(has_login "$stays")" = 0 ] || fail "the login of the second agent is still there"
sql "delete from ai.agent_sessions where session_id = 'sess_shelf'; drop table public.stack_check_shelf"
echo "gone, with its login. The table, the other agent and the saved run are as they were"

step "Clean up"
ai DELETE "/orchestrations/$orchestration" >/dev/null
ai DELETE "/agents/$agent" >/dev/null
ai DELETE "/knowledge-bases/$kb" >/dev/null
ai DELETE "/sources/$source_id" >/dev/null
printf '\nThe AI service answers with the page it read.\n'
