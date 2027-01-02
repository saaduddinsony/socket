# What Socket changed in the AI service

This folder started as powabase-ai 0.15.0 by Powabase AI, published under the Apache
License, Version 2.0 (`LICENSE`). Later versions of powabase-ai have another licence: no
code of them is here, and none may be added. Socket's additions were written from public
documentation and release notes. The original code came in one commit of its own, so
`git log -- ai` shows every change since.

`VERSION` is the tag of the image: the version it started from, then Socket's own count.
Raise the count with every change to this folder, together with the two places in
`docker-compose.yml`. A released tag never changes.

## 0.15.0-socket.12

Added:

- A workflow may hold an **approval block**: the run pauses there until a person answers. It runs in
  the background (execute returns 202 at once, never holding the request open) and resumes from a
  frozen, signed snapshot, so the finished blocks are not run again and an effectful block is never
  repeated. Migration **0039** adds `ai.workflow_approvals`, `workflow_executions.run_state`, and the
  statuses `awaiting_approval`/`cancelled`. Who may answer is decided at answer time from the
  decider's current roles (the initiator cannot self-approve unless the owner turned it on), and the
  decision is first-answer-wins. A deadline sweep turns overdue approvals into denials and resumes
  them; a cancel voids a waiting run. Routes (service role): execute (202), get execution state,
  decide, cancel, and `GET /workflows/approvals/pending`. The signing key comes
  from `APPROVAL_SIGNING_KEY` or the file in `APPROVAL_SIGNING_KEY_FILE` (never from the database),
  and the frozen state is bound to its run and to the decision. A cyclic graph is refused at save (the engine is a strict DAG), and an approval block in
  the same workflow as a team-of-agents block is refused for now.
- Documents can be read with an OlmOCR server of your own (`services/olmocr.py`), set for the server
  in `.env` or for a project in its settings.

Changed:

- The headers of a workflow's request and response blocks are stored encrypted, off the graph, bound
  to the address they were saved for. Migration 0038 makes the table, and the headers that exist are
  moved at the start of the service.
- An HTTP hook that stands before a call has a setting for no answer, a wrong answer or an
  error: `block` or `allow`. New hooks block. Hooks that exist keep letting the call through until
  they are switched.
- PDF files are read and drawn with pypdfium2 and pdfplumber. PyMuPDF is no longer part of the image.
  A page is drawn within a fixed size.
- The service runs as a user of its own (uid 10001). The entrypoint starts as root only to put the
  owner of the mounted files right.

## 0.15.0-socket.11

Changed:

- The headers of an agent's MCP servers, HTTP tools and HTTP hooks are stored encrypted, in a
  column of their own (`headers_encrypted`, migration 0036), with the key that provider keys use.
  `services/mcp_header_migration.py` moves the ones that exist at every start, so those of a restored
  backup too. Reading them back shows the names and that they are set.
- A header belongs to the address it was saved for. Saving another address asks for it again, and a
  redirect to another address goes without it (`services/redirect_guard.py`).
- A hook whose saved header can't be read denies the call it stands before, with a message that asks
  for the header (`services/hook_loader.py`).
- Migration 0037 gives the HTTP tools that were made in the dashboard the names of settings that the
  service reads (`endpoint`, `method`, `timeout_seconds`), so they can be called.

## 0.15.0-socket.10

## 0.15.0-socket.8

Changed:

- A new or changed workflow code block runs in the code runner (`services/code_runner.py`), a
  container with no network and no settings. Its inputs go in as a file and its `output` (or
  `result`) comes back. `services/workflow_code.py` registers Socket's own `code` block for this and
  `main.py` installs it at start, beside `outbound.install()`.
- Migration 0035 marks every code block that exists (`socket_legacy`), before the service takes its
  first run. A marked block keeps the old way while its code, `imports` and `custom_packages` stay
  the same. A mark that comes with a request does not count. `SOCKET_WORKFLOW_CODE_LEGACY=off` ends
  the old way, and `GET /workflows/legacy-code-blocks` lists the marked blocks.
- Saving a new or changed code block is refused when it imports the network or a package that the
  runner does not have, or while the runner is switched off.
- litellm is 1.114.2 (was 1.103.2), and `_litellm_compat.py` lets powabase-agentic 0.6.2 run with it.
  The settings no longer suggest `claude-opus-4-20250514`, `claude-sonnet-4-20250514`,
  `openrouter/moonshotai/kimi-k3`, `openrouter/qwen/qwen3-235b-a22b-2507` and
  `openrouter/mistralai/mistral-large-2512`. All five work when typed or already saved.
- The service writes to its log, at its start, which saved model names litellm has no price for. A
  name typed by hand can be one of them.

## 0.15.0-socket.7

- The settings that name a model for answers take any model name; the list only suggests. A saved
  model that is no longer on the list stays and can be saved again. Embedding models are still
  chosen from the list.

## 0.15.0-socket.6

- Tokens of people are checked with a project's key pairs too, when it signs with one. The
  algorithm is taken from the key, never from the token.
- Each approval question of a run has an id (`approval_id` in the `approval_requested` event). An
  answer names it and counts for that question only. An answer without an id is taken while the run
  has asked one question.

## 0.15.0-socket.5

Changed:

- The operator's `FIRECRAWL_API_KEY` is sent only to Firecrawl's own address. A project that points
  `FIRECRAWL_API_BASE` at another Firecrawl gives that one its own key in `FIRECRAWL_API_KEY_SELF`
  under Project Settings; the operator's key is never sent there. `services/firecrawl.py`.

## 0.15.0-socket.4

New:

- `services/outbound.py` decides which addresses a request may go to when a person, an agent or a
  model named them: the `http_request` tool, custom tools, MCP servers, webhooks of hooks, the API
  block of a workflow, imports from web addresses with their pictures, sitemaps and redirects,
  pictures for a model, a reranker's own address and a changed `FIRECRAWL_API_BASE`. Only `http`
  and `https`, only public addresses, with a limit on size and time.
- `SOCKET_AGENT_PRIVATE_ADDRESSES=on` adds the operator's private network.
- `GET /api/copilot/assistant/models` and `POST /api/copilot/assistant/step`, for Project
  Copilot in Socket's dashboard: one call of a model with the project's own provider key, as
  server-sent events. The dashboard keeps the conversation and runs the tools, because only it
  knows who asks and what that person may do. Service role only. An error names its kind and
  never repeats the provider's text, which can hold a key.

## 0.15.0-socket.3

Fixed:

- Deleting an agent with a database tool failed, because the service is no superuser and had not given
  itself the rights of the agent's login before it removed that login.

## 0.15.0-socket.2

New:

- `code_execute` runs programs in the project's code runner (`code-runner/`), over a socket file
  that only this project's AI service has. It takes `files` from the project's storage, read as
  the caller of the run, and keeps what a program wrote in the private bucket `agent-files`, or in
  `agent-files-private` when the project has a public one with the first name.
- An agent asks a person before every program, unless `ask_first` is `false` on the tool.
- An agent's query reaches Postgres as it was written, with its colons and percent signs.

Different from before:

- `CODE_SANDBOX_URL` and `CODE_SANDBOX_API_KEY` are gone. Socket never set them.
- A supervisor can no longer be given `code_execute`: it has no way to ask. Give it to an agent.

## 0.15.0-socket.1

New:

- Citations name the page of a PDF: `page`, `pages`, `page_exact` and one entry in
  `page_mentions` for every mark in the answer, with the sentence found there in
  `page_excerpts`. When a passage covers several pages and it
  is not clear which one supports the sentence, `page` is empty and `pages` has the range.
- `context_mode: "auto"` sends the picture of a page only when its text is not enough. A run
  can choose `text`, `image` or `auto` for a knowledge base it brings along.
- Orchestration runs take `citations_enabled`. Agents and the supervisor share one set of
  numbers, and the citations are stored with the run.
- An answer can cite again what earlier answers of the same conversation cited.
- `provider_keys` on a run: OpenAI, Anthropic, Google and OpenRouter keys for that run only.
  Service role only. Never stored, logged or sent back.
- One orchestration session can be read and deleted.
- One knowledge base can go to several agents of an orchestration with different filters.
- A supervisor can have tools of its own (an entity of type `tool`).
- Events of an orchestration say which agent caused them.

Different from before:

- Inside an orchestration an agent keeps its own temperature, token limit, fallback model,
  step and time limits, **and its own tool rules and hooks**. A rule that forbids a call
  forbids it there too, and an approval hook waits for an answer.
- The answer of an orchestration is the supervisor's last one. Before, a streamed run also
  stored what it said before asking its agents.
- When two passages of one page were found, the second one's text went missing. Fixed.
- A document keeps its page numbers when Storage is busy while it is indexed.
- Better questions for the search are written with the reasoning effort of the knowledge base.
