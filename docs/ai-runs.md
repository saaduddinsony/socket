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
