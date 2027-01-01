# Socket's AI service

The AI service (agents, knowledge bases, orchestrations, workflows) started as
[powabase-ai](https://github.com/powabase-ai/powabase-ai). Its release 0.15.0 is the last one
under Apache 2.0. Socket builds its own image on top of that release and adds features to it
here. Nothing from a later powabase-ai release is used: features that exist there are written
again for Socket from their public description, never from their code.

## Layout

| Path | What it is |
| - | - |
| `Dockerfile` | Starts from the 0.15.0 image (pinned by digest), applies the patches, copies the overlay |
| `patches/` | Changes to files of 0.15.0, as plain `git diff` output relative to the Python `site-packages` folder |
| `overlay/` | New files, in the same folder layout as `site-packages` |
| `tests/` | Unit tests that run inside the built image |

The image is published as `ghcr.io/saaduddinsony/socket-ai:<version>` for x86 and ARM by
`.github/workflows/build-ai.yml`. The version is `0.15.0-socket.<n>`; raise `<n>` in the
workflow, in `docker-compose.yml` (two services) and in the Dockerfile whenever this folder
changes.

## What Socket adds

### Citations that name the page

A chunk of a PDF often runs over a page break. With `citations_enabled`, such a chunk is given
to the model as one citable part per page, each with its own key, so `[4]` names one page.
Every citation carries:

| Field | Meaning |
| - | - |
| `page` | The page the cited text is on (first page for a range), or `null` for a source without pages |
| `page_end` | Last page when the unit runs over several pages, else `null` |
| `pages` | All pages of the unit |

They are on the `citation_registered` stream event, in `citations` of the `complete` event,
and wherever stored citations are returned. Documents indexed before this version have page
numbers but not the positions of page breaks, so their multi-page chunks are cited as a range
(`page` to `page_end`) until the source is indexed again.

### Citations through a session

A run that continues a session numbers its citations after the keys the session already used.
A marker from an earlier answer keeps its meaning, and an answer may cite an earlier unit
again. This applies to `/run/stream`. A run that is given a ready-made `context_handler_id`
starts from 1, as before.

### Orchestration runs

- `POST /api/orchestrations/{id}/run/stream` takes `citations_enabled`. All sub-agents share
  one numbering. The stream sends `citation_registered`, and `complete` carries `citations`.
  `GET /api/orchestrations/runs/{run_id}` returns `citations` (cited) and
  `citation_candidates` (everything the run found), and each assistant message of
  `GET /api/orchestrations/{id}/sessions/{session_id}/messages` carries its `citations`.
- `GET /api/orchestrations/{id}/sessions/{session_id}` returns one session.
- `DELETE /api/orchestrations/{id}/sessions/{session_id}` deletes it with its runs. It
  answers 409 while a run of the session is still going.

### Provider keys for one run

`/api/agents/{id}/run`, `/api/agents/{id}/run/stream` and
`/api/orchestrations/{id}/run/stream` take `provider_keys`:

```json
{ "message": "Hello", "provider_keys": { "openai": "sk-...", "anthropic": "sk-ant-..." } }
```

For that run a given key is used instead of the project's stored key for `openai`,
`anthropic`, `google` or `openrouter`, by the agent, the coordinator and every sub-agent.
Only the service role key may send the field. The keys are never stored and never logged.

## Changing the service

```bash
# 1. Get the 0.15.0 source out of the base image and put it under git
docker create --name ai-base ghcr.io/powabase-ai/powabase-ai:0.15.0
docker cp ai-base:/opt/venv/lib/python3.13/site-packages/agentic_project_service work/
docker cp ai-base:/opt/venv/lib/python3.13/site-packages/agentic work/
docker rm ai-base
cd work && git init && git add -A && git commit -m base

# 2. Apply what is here, then edit
for p in ../patches/*.patch; do git apply "$p"; done
cp -r ../overlay/. .

# 3. Write the patch again (changed files only; new files go to overlay/)
git diff --diff-filter=M > ../patches/0001-citations-sessions-run-keys.patch

# 4. Build and test
docker build -t socket-ai:dev ..
docker run --rm --entrypoint python -v "$PWD/../tests:/t:ro" -w /tmp socket-ai:dev \
  -m pytest -q -p no:cacheprovider /t
```
