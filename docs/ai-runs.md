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

## Workflow approvals

A workflow can hold an **approval block**: the run pauses there and waits for a person to approve
(e.g. before a block that charges a card or emails a customer). Who may answer is set on the block
(by role or by named user), checked against the person's *current* role at the moment they answer,
and a decision is accepted only through the dashboard, which signs it; the AI service will not take
an approver from a bare API call. The signing key is made once, when the server starts with this
version, in a volume that only the dashboard and the AI service read (`default_approval-key`). It is
in no database and no backup. To use a key of your own, set `APPROVAL_SIGNING_KEY` in `.env`. The AI
service of another project gets the key with **Update services**.

**Editing a workflow is a trusted action.** Whoever may edit a workflow can also remove the approval
block, or change which block runs after it. The approval gate protects a run from being *answered*
by the wrong person; it does not protect the workflow definition itself. Keep workflow-edit access
to people you trust to decide which steps need an approval at all.

**Changing the signing key stops the runs that are waiting.** A paused run's frozen state and,
once answered, its decision are signed with this key and re-checked before the run goes on. If you
change the key, or move to a server with another one, runs that are already waiting (or just answered) can no longer be verified and will
stop with a message instead of resuming; start them again after the change. New runs are unaffected.

**What an approval freezes.** The moment a run starts, it resolves its graph the same way a normal
run does and freezes the result into the signed snapshot: the input variables, and each agent
block's model, system prompt and the *ids* of its knowledge bases. When the run resumes after
approval it uses that frozen copy, so changing an agent's instructions or an input value in the
database between the approval and the resume cannot change what the approved run does; if a
referenced agent was changed to one that no longer exists, the run stops with a message rather than
running something the approver did not see. What stays live by nature is read when the block runs:
the *contents* of a knowledge base, and any database rows a block reads or writes.

**A team-of-agents block and an approval block can't be in the same workflow yet.** A team
(orchestration) block resolves each member agent's instructions, model, tools and tool addresses
live when it runs, and those can't yet be frozen the way a single agent's definition is — so a run
that paused for approval could resume into a team whose members were changed after the approver
signed. Until that is covered, a workflow that has both is refused when it is saved and when it is
started, with a plain message; put the approval and the team in separate workflows.
