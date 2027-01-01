# Runs of agents and orchestrations

What a server can send with a run, on top of the message. Every call needs the project's
service role key, so make it from your own server, never from a browser.

```
POST /api/agents/<id>/run/stream
POST /api/orchestrations/<id>/run/stream
```

## Citations with their page

`"citations_enabled": true` makes the answer carry marks such as `[1]`. The `complete` event
and the stored messages list what each mark stands for:

```json
{
  "key": "1",
  "source_id": "…",
  "source_name": "handbook.pdf",
  "page": 3,
  "pages": [3],
  "page_exact": true,
  "page_mentions": [3],
  "page_excerpts": { "3": "The motor has a warranty of 60 months." }
}
```

- `page_mentions` has one entry for every `[1]` in the answer, in order. One passage can be
  cited twice for two different pages.
- A passage can cover several pages. When it is not clear which one supports the sentence,
  `page` is `null`, `page_exact` is `false` and `pages` has all of them. Show the range then;
  the first page of it is not the answer.
- Text and Markdown files have no pages, so their citations have none of these fields.
- It works for documents that were indexed before this version. Nothing has to be indexed again.

In an orchestration all agents and the supervisor share one set of numbers. When you go on
with a `session_id`, the new answer can also cite what the last answers cited.

## Text or picture of a page

A knowledge base has a context mode, and a run can choose another one:

```json
{ "runtime_knowledge_bases": [{ "id": "…", "context_mode": "auto" }] }
```

`text` sends the extracted text, `image` a picture of every page found, and `auto` the text,
with a picture only of pages where the text is not enough: scans, charts and tables. `image`
and `auto` need a model that can read images.

An orchestration may name one knowledge base more than once, for different `agent_ids`:

```json
{
  "runtime_knowledge_bases": [
    { "id": "<kb>", "agent_ids": ["<policies>"], "source_ids": ["<handbook>"] },
    { "id": "<kb>", "agent_ids": ["<sales>"], "filter_metadata": { "type": "prices" } }
  ]
}
```

## Provider keys for one run

```json
{ "message": "…", "provider_keys": { "openai": "…", "anthropic": "…" } }
```

`openai`, `anthropic`, `google` and `openrouter`. The keys replace the project's for every
model call and search of that run. They are held in memory while it lasts, and taken out of
logs, stored runs, events and error texts. Only the service role may send them: the owner of
a key can read, at the provider, everything that was sent with it.

## Orchestrations

- An agent keeps its own model settings, step and time limits, tool rules and hooks inside an
  orchestration. An approval hook sends `approval_requested` with the `run_id` of the agent's
  own run; answer it at `POST /api/agents/runs/<run_id>/approve`.
  In the Laravel edition the event also names its question in `approval_id`: send that back with the
  answer. An answer without it counts only while the run has asked a single question.
- Events that an agent caused carry its `agent_id`, `agent_name` and `run_id`.
- The answer is the supervisor's last one.
- The supervisor can have tools itself: add an entity
  `{"entity_type": "tool", "config": {"tool_name": "web_search"}}`, or `{"tool_id": "…"}` for
  one of your own. The database tools work only for agents, because what they may touch is set
  per agent.
- `GET` and `DELETE /api/orchestrations/<id>/sessions/<session_id>` read and delete one
  conversation. Deleting answers `409` while a run of it is going.

## Agents that run programs

An agent with the `code_execute` tool can write a short Python or JavaScript program and run it.
The project's code runner has to be on (Project Settings, General, Services). It is off until
someone with access to the dashboard switches it on: no API key of the project can.

Give an agent the tool in the dashboard, or with the service key:

```bash
curl -X POST "$URL/api/agents/$AGENT/tools" -H "apikey: $SERVICE_KEY" -H "Authorization: Bearer $SERVICE_KEY" \
  -H 'Content-Type: application/json' -d '{"tool_type":"builtin","tool_name":"code_execute"}'
```

**A person is asked before every program.** The run sends `approval_requested` with the program in
`tool_input.code`, waits up to 5 minutes, and goes on without it when nobody says yes. Answer with
`POST /api/agents/runs/<run_id>/approve` and `{"approved": true}`. In a run that belongs to a
signed-in user of your app, that user can answer too. Add `"config_override": {"ask_first": false}`
to the tool to stop the question, for example for an agent that works at night.

**Files.** The model names files from Storage, which are read with the rights of whoever the run is
for. What the program writes to `/output` goes to the private bucket `agent-files`, in a folder
with a name nobody can guess, and the answer has a link that works for 24 hours. The files stay
until you delete them. If your project already has a public bucket called `agent-files`, it is not
used and not changed: the files go to `agent-files-private` and the answer says so. A run can
return 20 files and 20 MB together. A larger file is left out and named in `file_notes`.

**What the tool answers:** `status` (`ok`, `error`, `timeout`, `memory`, `output`), `stdout`,
`stderr`, `error`, `files` with `name`, `size`, `bucket`, `path` and `url`, and `seconds`.

**Before you use it:** a program can't send anything out, but an agent that also has a web tool can.
Think about whether one agent should have both. `code-runner/README.md` lists the limits and what
keeps a program in.
