# Changelog

> **This file is written by hand, for operators.** It is grouped by component
> and marks each entry `[config]` or `[image]` so you know whether
> `docker compose pull` is enough. Release tooling does not write here — the
> commit-derived record lives in `CHANGELOG-RELEASES.md`.

All notable changes to the Socket self-hosted stack.

Changes are grouped by component rather than by change type, and only changes
that affect a self-hosted deployment are listed here.

Image versions are **pinned by tag** in `docker-compose.yml` — a running stack
never updates itself. To move to a newer release:

```bash
git pull                # get the new docker-compose.yml pins
docker compose pull     # fetch the new images
docker compose up -d    # recreate only the changed services
```

Entries marked **[config]** additionally require a change to `docker-compose.yml`
or `.env` beyond bumping the image tag — pulling alone is not enough. Entries
marked **[image]** are picked up by the pull.

Running a service on a version other than the one pinned in this repo is
untested; the pins are validated together.

---

## Unreleased

**Projects, operators** · **[image]**

- **Fixed: a project could stay on two networks.** When Socket was stopped in the middle of moving a
  project to its own networks, the project stayed on both, and others could still reach it. The
  move is now finished after the restart. If you set `SOCKET_PROJECT_NETWORKS=own`, update.
- **Fixed: a joined server's agent on the same machine as a main Socket server** took that server's
  projects off their networks. It now leaves them alone.
- **New: `separate` for each project in the operator API.** It says whether every container of the
  project is on networks of its own and on no other, read from Docker for each request.
  [`docs/operator-api.md`](docs/operator-api.md)
- With `SOCKET_PROJECT_NETWORKS=own` Socket looks at every container of a project every ten seconds
  and moves what is not on the project's own networks. Until all of it is, the log of
  `default-provisioner` names what is where. [`docs/project-networks.md`](docs/project-networks.md)

**Projects, operators** · **[config]** · **[image]**

Each of these is off until you set it in `.env`. A server that sets nothing works as before.

- **New: networks of their own for each project** (`SOCKET_PROJECT_NETWORKS=own`). What runs in one
  project cannot reach the database or the services of another. Projects that are there move over
  while they run. [`docs/project-networks.md`](docs/project-networks.md)
- **New: an operator API** (`SOCKET_OPERATOR_TOKEN`). A program of yours makes organizations, limits
  their projects, people, database size, processor and memory, suspends and resumes them without
  touching data, and reads what each project used. [`docs/operator-api.md`](docs/operator-api.md)
- **New: your own name, logo and icon in the dashboard**, and a link in its account menu
  (`SOCKET_BRAND_*`). [`docs/branding.md`](docs/branding.md)
- **New: the AI assistants can be kept for the organization that runs the server**
  (`SOCKET_ASSISTANT=server`). Other projects then save keys of their own.

**Storage** · **[config]** · **[image]**

- **Fixed: a browser could be refused when it uploaded a file that is no Blob or form**, as
  supabase-js does with an ArrayBuffer. The gateway now allows the headers `cache-control` and
  `x-metadata`. Press Update services in the settings of every project but the first.

**Team, company sign-in for the dashboard** · **[config]** · **[image]**

- **New: people sign in to the dashboard with their company account** (OpenID Connect: Google
  Workspace, Microsoft Entra, Okta, Keycloak and the like). An owner sets it up in the dashboard, and
  the shared login keeps working. A provider on a private name inside your network is named in
  `SOCKET_COMPANY_SIGN_IN_ALLOWED_HOST`. [`docs/company-sign-in.md`](docs/company-sign-in.md)
- **New: access tokens and connected apps name who made them** and when they were last used. When
  somebody leaves the team, the dashboard lists theirs, and a remaining owner chooses what to revoke.
- **New: a webhook when somebody is invited to the organization, and when somebody leaves or is removed.**

**AI, workflows** · **[config]** · **[image]**

- **New: an approval block.** The run waits until a person says yes or no in the dashboard, or until
  the time you set is over, which counts as no. The key that signs the answers is made by itself in the volume
  `default_approval-key`, or comes from `APPROVAL_SIGNING_KEY`.
- **Changed: the headers of request and response blocks are stored encrypted**, and the editor shows
  which are set. Yours are moved by themselves. [`docs/workflow-headers.md`](docs/workflow-headers.md)

**AI, agents and documents** · **[config]** · **[image]**

- **New: an HTTP hook that stands before a call can stop it when it gives no answer.** New hooks do. Hooks
  you have go on as they are, and the agent's page switches one or all of them over.
- **New: read documents with an OlmOCR server of your own** (`OLMOCR_BASE_URL`, `OLMOCR_API_KEY`).
- **Changed: PDF files are read with pypdfium2 and pdfplumber**, both under permissive licences.
- **Changed: the AI service runs as a user of its own**, uid 10001. The files it has in volumes get
  their new owner at the first start.
- **Changed: the queue runs on Redis 8.4**, with the same file on disk. Jobs that wait stay.
  `SOCKET_QUEUE_IMAGE` names another image.
- The AI service is `0.15.0-socket.12`. A project of its own gets it with **Update services**.

**Projects** · **[config]** · **[image]**

- **New: ban an address or a range from a project's API**, under Settings > General. Behind Cloudflare
  set `SOCKET_TRUSTED_IPS` and `SOCKET_REAL_IP_HEADER`. [`docs/network-bans.md`](docs/network-bans.md)
- **New in a project's bundle: server functions, schedules and sign-in settings.** An import can say
  what it would change before it writes. Rows and users can come in without setting off triggers.
  [`docs/socket-contract.md`](docs/socket-contract.md)
- **New in the management API: buckets, the OpenAPI description, migrations and the database's
  context** can be read with an access token.
- **Fixed: a database with the PostGIS geocoder** can be restored, copied and branched.
- **Fixed: a move to Postgres 17 could break off** in 0.26.0 to 0.31.0, because a worker of pg_net
  stopped the new database while it was filled. The project went back to its old database. Update
  before you move a project.
- **Fixed: replacing a project's signing secret could be refused** with "still being changed" when
  Socket's own check of the settings ran at that moment. The step was taken back.
- **Fixed: a paused project starts** after the stack was taken down with `docker compose down` and
  started again.

**AI, workflow code blocks run in the code runner** · **[config]** · **[image]**

- **Changed: a new or changed code block of a workflow runs in the code runner**, which has no
  network and no settings. It reads the blocks before it and sets `output`, as before. To fetch or
  post, use an **API block**.
- **Code blocks that exist at the update go on as they are.** They are marked during the update,
  before the first run, and keep the old way until someone changes their code or packages. The
  editor shows the mark, and `GET /workflows/legacy-code-blocks` of the AI service lists them.
- **Set `SOCKET_WORKFLOW_CODE_LEGACY=off` in `.env` once no old code blocks are left.** That is the
  setting to end on. A new server starts with it.
- A code block may use the standard library, numpy, pandas, matplotlib, pillow, openpyxl, xlrd,
  pytz, tzdata, dateutil and six. Saving one that imports anything else, or the network, is refused
  with a word on what to change. While the code runner is switched off, a new or changed code block
  can't be saved. [`docs/workflow-code.md`](docs/workflow-code.md)

**AI, choosing a model** · **[image]**

- **New: type any model name.** The settings that name a model for agents and Copilot suggest a list
  and take any other name that your provider knows. A model that is no longer on the list keeps
  working and can be saved again. Embedding models are still chosen from the list.
- **Changed: litellm, which talks to the model providers, is 1.114.2** (was 1.103.2). Five older
  models left the suggestions: Claude Opus 4 and Sonnet 4 of May 2025, Kimi K3, Qwen3 235B and
  Mistral Large 2512 through OpenRouter. They still work when typed or already saved.
- The AI service is `0.15.0-socket.11`. A project of its own gets it with **Update services**.

**Backups** · **[image]**

- **Fixed: a backup from before a change to the AI tables can be restored.** In the first project the
  restore ended with "project-api was not ready" and put the earlier data back. In a project of its
  own the AI service answered with errors until it was started again. The same goes for `restore-backup.sh`.
- **Fixed: a backup that names a database role the server doesn't have can be restored.** It stopped
  with "role does not exist" on another server, and on the same one after a role was deleted, such as
  the login of an agent with a database tool. The role is made again, and can't sign in until you
  give it a password: `alter role my_role login password '...';`
- **Fixed: a move to Postgres 17 no longer stops at a leftover login** of the Supabase command line tool.
  The project stayed on 15 with everything in it.

**Branches** · **[image]**

- **Fixed: a project with database roles of its own can have branches**, and so can one whose agents
  have a database tool. The roles come along without a password and can't sign in.
- **Fixed: a project with a schema whose name has a space in it can have branches.** The branch
  stopped with "schema already exists".

**Imports, uploads and branches** · **[image]**, and **[config]** only for `list-open-to-api.sh`

- **Changed: a dump that names the API's roles brings its own rights.** In an import from a Supabase or
  Socket database, an uploaded dump of one and a branch, `anon`, `authenticated` and `service_role` may
  do with each table and function what they may do in the source. What you make afterwards follows the
  project's default rights, and in a branch those of its parent.
- A plain Postgres database, a dump without rights and a script written by hand are loaded as before.
- **Changed: merging a branch states the rights of what it adds**, functions included, so a new table or
  function has the same ones in the project.
- **New: `list-open-to-api.sh`** lists what a project's API can reach without a rule of yours in
  between, and changes nothing. Run it once on a project you imported, branched or loaded from a dump.

**AI, headers of MCP servers, HTTP tools and hooks** · **[image]**

- **Changed: the headers of an agent's MCP servers, HTTP tools and HTTP hooks are stored encrypted.**
  The ones you have are moved when the AI service starts, and keep working. The dashboard and the API
  show that a header is set, not its value.
- **Changed: a header belongs to the address it was saved for.** Enter it again when you change the
  address. A redirect to another address goes without it.
- **Changed: a hook whose saved header can't be read stops the call** and says which header to enter
  again.
- **New: the agent pages show which headers are set** on MCP servers, HTTP tools and hooks, and let you
  replace them. A hook can have headers in the dashboard too.
- **Fixed: an HTTP tool made in the dashboard can be called.** Its address was saved under a name that
  the AI service didn't read. Tools you already have are corrected when the AI service starts, so an
  agent that has one switched on can use it from then on.

**Read-only access** · **[image]**

- **Changed: read-only connections read a project's own tables by name.** Columns and tables that hold
  sign-in data, keys and workflow settings are closed to them, and so are views over those. Name the
  columns you need in place of `select *`. See `docs/supabase-cli.md`.
- **New: the group `socket_net_cron`** holds the right to send requests and schedule jobs (the schemas
  `net` and `cron`). Your own roles join it by themselves when a read-only connection is made. To add
  a role that you just made at once: `grant socket_net_cron to my_role;`

**Joined servers** · **[image]**

- **Fixed: the links to joined servers stay up when a connection breaks off.**

**Logs** · **[image]**

- **Changed: the database log leaves out the values of statements that set passwords or keys.** Other
  statements and errors are kept word for word. The log is read a statement at a time, so a long
  statement is treated as one.

**Sign-in tokens, and ID tokens for apps** · **[image]**

- **New: a project can sign the tokens of its users with a key pair** (ES256), next to its secret,
  under Settings, JWT Keys, Sign-in tokens. Another server then checks a user's token with the
  public address `/auth/v1/.well-known/jwks.json`, without a secret, and apps that use the project
  as their login get the ID tokens of OpenID Connect. The `anon` and `service_role` keys stay with
  the secret. Switching it on, making a new pair, off and end work like the steps for the secret,
  and nobody is signed out. A project that does not switch it on is unchanged.
- The data API, Storage, Realtime, the functions runtime and the AI service all check a user's
  token with the key pair too, each taking the algorithm from the key and never from the token.
  A third-party sign-in provider cannot publish a key under the project's own name.
- The AI service is `0.15.0-socket.6`. A project of its own gets it with **Update services**.

**Cloudflare cache** · **[image]**

- **New: clear a project's Cloudflare cache from Project Settings, General.** Connect a zone with a
  Cloudflare API token that has the Cache Purge permission, then clear the whole cache with one
  button after a change. The token is kept with the project's other service keys, out of SQL,
  access tokens and backups. It is never shown again, and only Cloudflare's own API is asked.

**AI, approving a tool** · **[image]**

- **Fixed: a double click on Approve answers one question only.** Each question of a run now has an
  id of its own, and an answer counts for the question it was given to. Apps that answer such
  questions themselves send the `approval_id` of the `approval_requested` event back.

**Code runner** · **[image]**

- **Fixed: a program that needs more memory than it may have is stopped by itself.** Its answer says
  so, and programs that run next to it keep theirs. The code runner is `1.0.1`; where it is switched
  on, the update replaces it.

**Replace a project's signing secret** · **[image]**

- **Fixed: Realtime takes every accepted key from the moment it starts.** The first project's Realtime
  now gets the list of keys with its start. A step under Settings, JWT Keys could be taken back with
  "Realtime does not take the key"; no key and no data was lost by that.

**AI, a project's own Firecrawl** · **[image]**

- **Changed: the key for Firecrawl's own address is never sent anywhere else.** A project that sets
  `FIRECRAWL_API_BASE` to another Firecrawl now gives that one its own key under Project Settings
  (Firecrawl API Key). This matters when several clients share one server.
- Code blocks in workflows are for people you trust with the server. A later release runs them in
  the code runner.
- The AI service is `0.15.0-socket.5`. A project of its own gets it with **Update services**.

**AI, addresses that agents ask** · **[config]** · **[image]**

- **Changed: agents and workflows ask public addresses only.** This covers the web request tool,
  MCP servers, webhooks of hooks, the API block of a workflow, imports from web addresses, and
  addresses you type for a reranker or for Firecrawl. A request also ends when its answer gets very
  large or takes very long. If one of them has to reach a service inside your own private network,
  set `SOCKET_AGENT_PRIVATE_ADDRESSES=on`. [`docs/ai-addresses.md`](docs/ai-addresses.md) says what
  that opens.
- **Fixed: a rule can be added to an agent's hooks in the dashboard.** The service refused the form
  that the page sent. The timeout of a webhook hook now counts too.
- The AI service is `0.15.0-socket.4`. A project of its own gets it with **Update services**.

**Merging a branch** · **[image]**

- **Fixed: a branch that drops tables which point at each other can be merged.** The foreign keys
  between them are dropped first. A merge that fails still changes nothing: it runs in one
  transaction.

**Project Copilot** · **[config]** · **[image]**

- **New: Project Copilot is a real assistant.** It answers with an AI model of your own provider
  and looks things up in the project: tables, policies, functions, buckets, logs, and the checks
  of the Advisors page. Each lookup follows the role of the person who asks. It needs the AI
  service and a key under Project Settings, LLM provider keys. Without one it says so and
  gives no answers. The prepared texts it used before are gone.
- **New: it writes changes, and you run them.** A card shows the whole SQL. Nothing runs before you
  press **Run**, and the card then shows what the database really answered. Each run is in the
  audit log.
- **New: Project Settings, Project Copilot** picks the model and decides whether Copilot may read
  rows, which then go to the provider of the model. That is off at first.
  Columns whose name says that they hold a secret stay out either way, whatever a query calls
  them. The page lists them, and you can add columns with a plain name that have to stay out.
  Log lines and database errors reach the model without the values in them.
- **Changed: a chat belongs to one person in one project**, and is stored encrypted. Chats from
  before stay with the login from `.env`.
- [`docs/project-copilot.md`](docs/project-copilot.md) says what leaves the server.
- The AI service is `0.15.0-socket.5`. A project of its own gets it with **Update services**.

**Access tokens that only read**

- **Changed: SQL of a read-only access token, of a sign-in that only reads, and of `/mcp` as it is by
  default runs under a database login of its own.** It lasts an hour, starts with `cli_login_`, and goes
  with the token. It takes one or several statements that read, as before.

**AI, deleting an agent** · **[config]** · **[image]**

- **Fixed: an agent with a database tool can be deleted.** Since 0.24.0 the dashboard answered "The
  agent could not be deleted".
- The AI service is `0.15.0-socket.3`. A project of its own gets it with **Update services**.

**Agents that run programs** · **[config]** · **[image]**

- **New: an agent can write and run a short Python or JavaScript program**: count the rows of a
  table, draw a chart, turn one file into another. Python has `numpy`, `pandas`, `matplotlib`,
  `pillow` and `openpyxl`.
- **It is off.** Switch on the **Code runner** in Project Settings, General, Services, then give an
  agent the `code_execute` tool. A server where nobody does this downloads and runs nothing new.
- **An agent asks a person before every program**, and shows all of it, with its length, the
  number of every line, and every invisible or direction-changing character as its code. This can be switched off
  for one agent, on its Tools tab.
- **Programs are closed in.** They have no network, no keys and no access to the database, and
  every one runs in a new process that ends with it. Every project has a runner of its own. A
  program gets 30 seconds and 640 MB of memory; `SOCKET_CODE_*` in `.env` changes that.
- **No sandbox is perfect.** `code-runner/README.md` says what holds a program in and what does
  not. Leave it off on a server that holds projects of people who don't know each other.
- Files that programs make, up to 20 MB in a run, are kept in a private bucket, `agent-files`,
  until you delete them. If you have a public bucket with that name, it stays as it is and the
  files go to `agent-files-private`.
- A new image, `ghcr.io/saaduddinsony/socket-code-runner`, for Intel/AMD and ARM.
- The AI service is `0.15.0-socket.2`. A project of its own gets it with **Update services**.

**The SQL and code assistants** · **[image]**

- **Fixed: they work on the project they are opened in**, for members of its organization.

**Data pipelines** · **[image]**

- **New: Issues and alerts tell of a pipeline** that cannot send its changes for five minutes,
  or that stopped and has to start over. The reason stays on the Pipelines page. One that sends
  the same changes again and again, because the destination refuses one row, counts too.

**Replace a project's signing secret** · **[config]** · **[image]**

- **New: Settings, JWT Keys** replaces the secret that signs a project's tokens and its anon and
  service_role keys, for every project on the main server. In three steps, so that nobody is locked out: the new keys
  first work next to the old ones, then they sign, and at last the old ones end. Until then every
  step can be undone, and for 7 days after it too. When a secret got out, one button does all
  three at once. See [docs/signing-secret.md](docs/signing-secret.md).
- `.env` keeps the secret the server was installed with, also after it was replaced. Do not change
  `JWT_SECRET`, `ANON_KEY` or `SERVICE_ROLE_KEY` there: the dashboard's keys win, and they stay in
  use through an update and a redeploy.
- `docker-compose.yml` has a small service `keys-init` that runs once at every start, and a volume
  for the keys. Both are needed by the Data API: update the file and the images together.
- The dashboard signs its own sessions with a key of the server, no longer with the secret of the
  first project. Nobody is signed out by the update.

**Every project gets what the first one has** · **[image]**

- **New: storage settings for every project.** The upload size limit, the S3 access key, the key
  for signed links and "Where files are kept" (an outside S3 bucket) worked on the first project
  only. Each project now has its own. A project that has none keeps running as it does; saving
  the first setting starts its Storage service again, which takes a few seconds. Each project
  needs a bucket of its own.
- **New: Realtime limits for every project** that has Realtime switched on.
- Projects on a joined server get the storage settings once Socket on that server is updated
  too. An outside bucket and Realtime are not available there yet, and the pages say so.
- For projects other than the first, the address of an outside S3 service must be public. For
  one inside your private network, set `SOCKET_PIPELINES_PRIVATE_ADDRESSES=on`.
- **New: live MySQL tables work** (Database, MySQL connections), in every project on Postgres 17.
  On Postgres 15 the page says so and offers a one-time copy. The connection to MySQL is not
  encrypted, so use it inside a private network or for data that may travel openly.
- **New: Custom Reports are saved**, in Socket's own database, and their charts show requests and
  traffic of the last 7 days. They could not be saved before.
- **New: stop a query or close a session** under Observability, Database connections, which also
  shows what holds a waiting query up.
- **New: Authentication, Audit log** lists sign-ins, sign-ups and account changes, with search.
- **Fixed: the S3 address** shown under Storage, S3 left out the project for every project but
  the first.
- **Fixed: copying a project** waits for a backup that is running. It could refuse or fail when the
  automatic backup started in the same moment.
- **Fixed: Advisors** no longer lists tables that belong to Socket and its services.
- **Fixed: links to documentation** that led nowhere, and names left over from before Socket.

**Saved queries belong to a project** · **[image]**

- **Changed: every project has its own saved queries and folders** in the SQL Editor. A branch
  works with the queries of its project.
- **Queries from before** move to the first project by themselves on a server that has no other
  project. On a server with several, nothing says where a query belongs, so they stay where they
  are, and the owners of the server get a note in the SQL Editor to put them into a project. No
  query is deleted.
- **Changed: storage gateways, remote workers and copilot chats** answer in the project they were
  made in. A worker takes the tasks of its own project. One that did the tasks of several
  projects has to be connected in each of them.

**What the Read-only role shows** · **[image]**

- **Changed: Read-only members see saved queries by name.** Opening one needs Developer.
- **Changed: running queries and triggers are listed without their text** for them: Database
  connections leaves out the SQL, and database webhooks the address and the headers. Searching
  the logs chart needs Developer, as reading the logs does.
- The same goes for Developers on the first project, where they read along like Read-only.

**Signing in to the dashboard after a restore** · **[image]**

- **Fixed: a restore could leave nobody able to sign in to the dashboard.** It happened since
  0.23.0 when the backup of the first project was older than the last change of the server's own
  login (its name, two-step sign-in, or signing out everywhere). The login now works within a
  minute after the restore, with the settings it had on the day of the backup, and its password
  is the one in `.env` as always. Projects and their data were never affected.
- A server that is in this state comes out of it with this update. On an older version, run
  `./reset-dashboard-login.sh --two-step-off server` on the server and sign in again.
- **Fixed:** the sign-in page took the password and then showed itself again. It now says what
  is wrong and what to do.

**Postgres 17** · **[config]** · **[image]**

- **New: new servers and new projects start with Postgres 17.** The version of a new project can
  be chosen in its form. Existing databases stay on 15: no update moves them.
- **New: Database, Postgres version** moves a project from 15 to 17 with all its data when you
  press the button. It first checks and says what stands in the way, makes a backup, compares
  every table, and goes back by itself when anything fails. The project does not answer for
  about a minute, longer for large databases. The old database is kept until you remove it,
  and **Go back** returns to it. Free disk space of about twice the database is needed.
- **Do not set `SOCKET_POSTGRES` on a server that has data.** It is for new servers only. If it
  does not fit the data, Socket does not start and says why, and nothing is changed.
- Postgres 17 has no `timescaledb` and no `plv8`. A project that uses one of them stays on 15,
  and the check says so.
- **Fixed: backups left out message queues** (`pgmq`). A backup now holds the queues and their
  messages. A restore of an older backup makes its queues again, empty.
- **Fixed: going back to an exact minute** could land after that minute, or fail while a
  project had an unlogged queue.
- **Changed: `restore-backup.sh`** follows the same rules as a restore from the dashboard, and
  refuses a backup from a newer Postgres version before it changes anything.

**AI, approving an agent's tool** · **[image]**

- **Fixed: a run that waits for an approval now shows its question** on the Runs page, and the
  answer reaches the run. Before, the page showed nothing until the wait was over, and the
  tool was then refused. Approving through the API was not affected.
- **Fixed: the Runs page shows an answer while it is being written**, instead of all at once at
  the end.
- **Fixed: a second question in the same run** stayed hidden after the first was answered.

**Project Copilot** · **[image]**

- **Fixed: Project Copilot said "Action Confirmed and Executed"** when it was told to delete
  something, although it never ran anything. It now says that nothing was deleted, and where
  to do it. Its texts and its settings page no longer promise more than it does: its answers
  are prepared, it uses no AI model yet, and the only thing it reads is the list of tables. The
  switch for a warning before a deletion is gone, because there was nothing to warn about.

**Copying and moving projects, custom domains, webhooks** · **[config]** · **[image]**

- **New: Copy project** (Project Settings, General). Makes a second project with the same tables
  and rows, users, files, Vault secrets, roles, server functions and sign-in settings. It has
  an address and keys of its own. Its scheduled jobs start switched off, and roles you made
  have no password in it. The project you copy keeps running. A copy needs as much disk space
  as the project and about 250 MB of memory, and counts toward `SOCKET_MAX_PROJECTS`.
  The default project cannot be copied while its files are in an outside S3 bucket.
- **New: Transfer project** moves a project to another organization of the same server. Its
  address, keys and data stay the same. The default project cannot move.
- **New: a domain for each project** (Project Settings, General). Type the name, set the DNS
  record the page shows, and use it once it works. Where ports 80 and 443 are free, Socket
  starts a small Caddy container (`default-domains`) that gets the certificates. On servers with
  the Traefik of Dokploy or Coolify it stands behind that. On any other server the page
  shows what to add to your own proxy. A domain leads to the API of its project only, never to
  the dashboard. Nothing is started, and no port is opened, on a server without a domain.
  `SOCKET_DOMAINS_ACME_EMAIL`, `SOCKET_DOMAINS_ACME_CA` and `SOCKET_DOMAINS_ACME_CA_ROOT` in
  `.env` are for another certificate authority than Let's Encrypt. The Supabase CLI's
  `domains` commands work too.
- **New: webhooks** for a project and for an organization (Settings, Webhooks). Socket tells your
  address when a project is made, changed, moved, paused, resumed or deleted, when a branch is
  made or deleted, and when a member joins or leaves. Messages are signed as the Standard
  Webhooks specification says and are sent again for up to ten hours. They only go to public
  addresses, unless `SOCKET_WEBHOOKS_ALLOW_PRIVATE=true` is in `.env`.
- **Fixed: links in the emails of a project with its own stack** led to the default project, and
  such a project sent the email texts of the default project instead of its own.
- **Fixed: the callback address shown for Google, GitHub and the others** was not the one the
  Auth service uses when the project's ID had been chosen or changed.
- **Fixed: a restore into a new project** brings the roles and the Vault key of the project
  the backup is from, so Vault secrets can be read there. It also no longer fails when the
  first scheduled backup of the new project runs at the same moment.
- **Fixed: an undo right after a restore of the default project** was refused for a few seconds.

**AI service** `ghcr.io/saaduddinsony/socket-ai:0.15.0-socket.1` · **[image]**

- **New image name.** The AI service is now built from `ai/` in this repository, for Intel/AMD
  and ARM, instead of being Powabase's image. It is the same 0.15.0 with Socket's changes, on
  the same tables: nothing is migrated, and going back works. `docker compose pull` fetches it
  once (about 0.4 GB). Nothing in `.env` changes. If your firewall lists images by name, add
  this one.
- **New: an answer names the page.** Citations of a PDF carry the exact page, and the
  dashboard shows it and opens the source there. Documents do not have to be indexed again.
- **New: citations in orchestrations**, also for what earlier answers of the conversation cited.
- **New: provider keys for one run**, from your own server. They are never stored or logged.
- **New: context mode "Automatic"** sends the picture of a page only where its text is not enough.
- **New: tools for the supervisor itself.** The dashboard had this button before, but the tools
  were ignored. They now work, and there are three built-in ones.
- **Changed: agents keep their own rules inside an orchestration.** Their temperature, limits,
  tool rules and hooks used to be ignored there. If an agent of an orchestration has a rule or
  an approval hook, it now applies: check that nobody is left waiting for an approval.
- **Changed: the answer of an orchestration is the supervisor's last one**, without what it
  said before it asked its agents.
- **Fixed:** the second passage of one page went missing from what the model read, and a
  document lost its page numbers when Storage was busy while it was indexed.
- See [docs/ai-runs.md](docs/ai-runs.md).

**Several servers** · **[config]** **[image]**

- **Added: read copies of a database.** **Database → Read copies** makes a live copy of a
  project's database on the same server or on a joined one. It has an address of its own that
  only reads, and the page shows how far behind it is. Off until you make one. While a copy
  is away the database keeps at most 1 GB of changes for it (`SOCKET_COPY_KEEP_MB`), then the
  copy is given up and made anew, so it cannot fill the disk. The first project can have
  copies on the main server only.
- **Added: backups of a project on a joined server hold its uploaded files**, and can be
  restored into a new project on the main server. Its connection pooler works too.
- **Added: Issues tells you when a joined server is out of contact**, by alert too if you set
  alerts up.
- **Fixed: the project home and the globe show the server a project is on.** They named the
  main server for every project.
- Update the main server as usual. Joined servers follow by themselves, and a joined server
  on the older version keeps its projects running until then. Guide: `docs/multi-server.md`.

**Services for every project** · **[image]**

- **New: Realtime, image resizing and AI for each project with a stack of its own.** Each one
  is a switch under Project Settings, General, Services. A new project starts with Realtime
  and image resizing on. A project made before this release has them off until you switch
  them on. AI takes about 1 GB of memory per project and is always off at first.
- **New: a project can follow the server's versions.** After an update of Socket, a project
  whose own services are older says so, and **Update services** moves them. It backs up the
  project's database first, and a version that does not start is taken back.
- **Kept apart:** image resizers are on a network of their own that no database is on, and
  each project's AI queue asks for a password.

**Storage in an S3 bucket** · **[config]** **[image]**

- **Added: the default project's files can live in an S3 bucket** (Amazon S3, Cloudflare R2,
  MinIO and others) instead of on this server: Storage, Settings, "Where files are kept".
  The dashboard tries the connection, copies every file and old version while Storage goes
  on working, stops Storage for a moment to copy the rest and to check each file, and only
  then switches. The files on this server stay until someone removes them, and the same page
  moves everything back. Nothing changes until someone uses it.
- **Backups made while the files are in a bucket hold the database only**, and say so on the
  Backups page. The bucket has to be protected at the S3 service. Older backups keep the
  files they hold: a restore puts them back, and into the bucket.
- **After a lost server**, a new one can take over its bucket: restore the database first, then
  turn on "Take over the files of a lost server" in the same form.
- **Added: signed links can have a key of their own**, which can be changed (same page).
  Changing it stops every link made with the key before it. Links from before the first key
  are signed with the JWT secret and work until they expire.
- **Changed: the gateway asks for a service's address again after one second**
  (`KONG_DNS_NOT_FOUND_TTL`). It went on answering 503 for up to 30 seconds after a service
  had been started again.

**Studio** · **[image]**

- **Added: Notebooks.** Queries, charts and notes on one page, saved per project and ready
  to run again. Queries only read unless you allow changes. Notebooks download and import
  as Markdown files. See `docs/notebooks.md`.

**Project home** · **[image]**

- **Changed: the globe is drawn with dots, in black, white and grey.** The land is a field of
  small dots on a pale or dark ball with a soft edge. The globe faces the server and swings
  slowly to both sides of it; it stays where you leave it once you turn or zoom it, and
  Space stops it. It does not move by itself when your device asks for less motion. A line
  is drawn only between servers that are joined. The photo of the Earth (267 KB) is no
  longer part of Studio, and the globe no longer needs WebGL.

**Terraform, Stripe and Vercel** · **[image]**

- **Added: Terraform works with your server, using Supabase's own provider.** It creates, renames
  and deletes projects, makes API keys, and keeps the settings of Auth, the Data API and storage
  in files. It needs an access token of the new level **Manage projects**, which runs no SQL.
  Tokens you already have gained nothing. What Socket does not have is refused with a message.
  See [docs/terraform.md](docs/terraform.md), above all before you import a project that exists.
- **Added: your Stripe data in a project's database.** Integrations, Stripe Sync Engine used to
  lead nowhere on a server of your own. It now copies your Stripe account into the project's
  `stripe` schema and keeps it current. Off until you enter a key. No new container. See
  [docs/stripe.md](docs/stripe.md).
- **Added: send a project's address and keys to an app on Vercel** as environment variables, under
  Integrations, Vercel. See [docs/vercel.md](docs/vercel.md).
- **Changed: `/v1` shows the settings a project really runs with** for the Data API and storage.
  Until now it repeated what `docker-compose.yml` starts them with.
- **Fixed: two API keys made at the same moment** could leave the gateway without either of them.
- The keys you enter for Stripe and Vercel are kept in a file in Studio's volume
  (`default_studio-snippets`), not in the database and not in backups. After a restore on another
  server, enter them again.

**Several servers** · **[config]** **[image]**

- **Added: read copies of a database.** **Database → Read copies** makes a live copy of a
  project's database on the same server or on a joined one. It has an address of its own that
  only reads, and the page shows how far behind it is. Off until you make one. While a copy
  is away the database keeps at most 1 GB of changes for it (`SOCKET_COPY_KEEP_MB`), then the
  copy is given up and made anew, so it cannot fill the disk. The first project can have
  copies on the main server only.
- **Added: backups of a project on a joined server hold its uploaded files**, and can be
  restored into a new project on the main server. Its connection pooler works too.
- **Added: Issues tells you when a joined server is out of contact**, by alert too if you set
  alerts up.
- **Fixed: the project home and the globe show the server a project is on.** They named the
  main server for every project.
- Update the main server as usual. Joined servers follow by themselves, and a joined server
  on the older version keeps its projects running until then. Guide: `docs/multi-server.md`.

**Project home** · **[image]**

- **Changed: the globe is drawn with dots, in black, white and grey.** The land is a field of
  small dots on a pale or dark ball with a soft edge. The globe faces the server and swings
  slowly to both sides of it; it stays where you leave it once you turn or zoom it, and
  Space stops it. It does not move by itself when your device asks for less motion. A line
  is drawn only between servers that are joined. The photo of the Earth (267 KB) is no
  longer part of Studio, and the globe no longer needs WebGL.

**Stack** · **[config]** **[image]**

- **Changed: the table service, image resizing and redis listen on an internal network only.**
  They bind to names on a new network, `default-internal`, shared only with the gateway,
  Studio, Storage and the AI service. Compose creates the network on the next
  `docker compose up -d`; nothing in `.env` changes. If you added a service of your own that
  calls `http://meta:8080`, `http://imgproxy:5001` or `redis:6379`, put it on
  `default-internal` and use `meta-internal`, `imgproxy-internal` and `redis-internal`.

**OpenShip** · **[image]**

- **Fixed: a redeploy on OpenShip did not update a server that is on 0.10.0.** The small
  service that OpenShip starts still showed the project helper the older token, which the
  helper of 0.10.0 refuses. A redeploy kept everything running but left the version as it
  was, and an update from an older version finished without the log of the service saying
  so. It now reads the helper's own secret. Nothing to do on the server: redeploy once in
  OpenShip after this release, or use **Settings → Updates**, which was not affected.

**Sign in with Socket** · **[image]**

- **Added: Claude and other AI tools connect by signing in, without a key to copy.** Give
  the tool your project's MCP address. It opens your dashboard, you sign in, and a page
  shows which app is asking, for which project, where you are sent afterwards and what the
  app may do. A connection reads only unless the address ends in `?read_only=false` and
  you choose "Read and write" on that page. It is for one project, its token lasts an
  hour and is renewed in the background, and it ends after 30 days without use or when the
  dashboard password changes. **Account, Access Tokens** lists the connected apps and
  disconnects them. It needs HTTPS (or `http://localhost`); an install on plain HTTP is
  unchanged. Keys in an `Authorization` header work as before. Adding your server to
  Claude as a custom connector works today and needs no directory listing. See
  [docs/sign-in-with-socket.md](docs/sign-in-with-socket.md).

**Supabase CLI and AI tools** · **[image]** · **[config]**

- **Added: the Supabase CLI works against Socket.** Studio now answers the part of the
  Supabase management API that the CLI uses, at `/v1` on your Socket address: `projects
  list`, `link`, `gen types`, `db query`, `migration list`, and `db push`, `db pull` and
  `db diff`. The dashboard shows the three setup commands under Account, Access Tokens.
  `db push`, `db pull` and `db diff` connect to Postgres directly, so they also need the
  database reachable from your computer: set the new `SOCKET_DB_PUBLIC_HOST` in `.env`
  once it is (first project only for now), or use an SSH tunnel with `--db-url`. Functions
  and secrets commands answer that Socket does not offer them yet. See
  [docs/supabase-cli.md](docs/supabase-cli.md).
- **Changed: access tokens are limited.** A new token is given one of three levels (read
  only, read and write, full access) and can be limited to chosen projects. Read only is
  the default. Tokens now look like `sbp_...`, which the Supabase CLI requires. Only a
  hash is stored, and deleting a token also removes the temporary database logins it
  made. Tokens made before this release keep working with the access they had.
- **Added: MCP for every project.** A project with its own stack has its MCP server at
  `/projects/<id>/mcp`. The first project stays at `/mcp`.
- **Changed: MCP only reads unless you ask for more.** Until now a key could write through
  `/mcp` unless the address had `?read_only=true`. Now it can only read unless the
  address has `?read_only=false`, and a read-only access token cannot write either way.
  **If an AI tool of yours writes through `/mcp`, add `?read_only=false` to its address.**
- **Added: a Claude plugin**, in its own repository
  ([socket-claude-plugin](https://github.com/saaduddinsony/socket-claude-plugin)): a connection to your own project and
  three skills that tell AI coding tools how to work with a Socket project, review row
  level security and set up the connection. In Claude Code:
  `/plugin install socket-baas --marketplace saaduddinsony/socket-claude-plugin`.
- **Fixed: MCP calls no longer fail with a 502 now and then.** About one call in six
  through the gateway landed on a connection Studio was closing.

**Realtime Replay** · **[image]**

- **Added: a Replay page under Realtime.** An app that was offline can be sent the messages
  it missed when it joins a private channel again. Realtime 2.190.20 stores the messages an
  app sends with `persist` for up to 72 hours, and every message sent from the database.
  The page sets who may join and replay, who may store, and on which channels, as row
  security policies on `realtime.messages`. It has a switch that stops apps from storing
  whatever other policies allow, lists the stored messages, and gives the code for an app.
  Nothing can be stored by an app until you save the page. The app needs
  `@supabase/supabase-js` 2.119.0 or newer. For now it covers the default project, as the
  other Realtime pages do.

**AI service** · **[config]**

- **Updated: the AI service from 0.4.0 to 0.15.0**, the last version under Apache 2.0.
  On first start it updates its own tables in the `ai` schema (about 20 seconds on a small
  install). Agents, tools, knowledge bases, sources, workflows, orchestrations, sessions
  and stored provider keys are kept.
- **New: the AI tables are saved before they change.** A new one-off service,
  `ai-backup`, writes the `ai` schema into the backups volume (folder `ai`, newest 5 kept)
  whenever a start is about to change these tables: an update from the dashboard, a
  redeploy or a plain `docker compose up -d`. The AI service and its worker wait for it.
  If the backup cannot be made they keep waiting and change nothing, and the rest of the
  server runs; the reason is in `docker logs default-ai-backup`.
  `SOCKET_AI_SKIP_BACKUP=yes` turns the wait off.
- 0.15.0 takes the service key only on its routes, and the SQL tool of an agent no
  longer reads outside the tables it was given.
- The first document indexed after the update downloads a tokenizer file from
  `openaipublic.blob.core.windows.net`. A server without outbound access needs that
  address allowed.
- The worker's health check has more time, for slow servers.
- **Going back.** The dashboard's updater puts the `ai` schema back by itself when an
  update fails. By hand, 0.4.0 does not start on the updated tables. Either undo the
  table changes with the newer image, which keeps what was added since:

  ```bash
  docker compose stop project-api project-worker
  docker compose run --rm --no-deps --entrypoint flask project-api db downgrade 0026
  # now put the files of the older release back
  docker compose up -d
  ```

  or put the saved tables back, which returns them to the moment before the update:

  ```bash
  docker compose stop project-api project-worker
  docker exec default-studio sh -c 'ls /app/backups/ai'
  docker exec default-studio node apps/studio/provisioner/restore-schemas.mjs /app/backups/ai/<file> ai
  # now put the files of the older release back
  docker compose up -d
  ```

**Project helper** · **[config]** **[image]**

- **Changed: the helper that controls Docker has a secret of its own.** Studio used to
  show it a token made from the JWT secret. That secret can be read by anyone who may run
  SQL on the default database (the dashboard's SQL editor, the service key), and the
  database can send web requests, so they could have stopped or deleted the stacks of
  other projects or started an update. The helper now writes a random secret into a new
  volume (`default_helper-secret`) that only Studio also mounts, and takes nothing else.
  Take the new `docker-compose.yml` together with the image; `docker compose up -d`
  creates the volume. A server that keeps an older compose file keeps the old token and
  the helper says so in its log.

**Storage** · **[config]** **[image]**

- **Added: old versions of files.** A bucket can keep the copy that was there when a file
  is replaced or deleted. It is off until someone turns it on for a bucket: open the
  bucket, then Edit bucket, Old versions and clean-up. Old copies are listed in the
  preview of a file, deleted files in the same panel, and both can be brought back.
  Old versions take room on the disk like any other file.
- **Added: clean-up rules.** A bucket can remove old versions a number of days after they
  were replaced, and always keep the newest few. There is no rule until someone saves
  one, the dashboard shows first what it would remove, and the current copy of a file is
  never removed.
- Take the new `docker-compose.yml` together with the image. It adds the one-time service
  `storage-prepare` and turns on Storage's background jobs, which it lists in the new
  database schema `pgboss_v12`. Stored files are not touched. Projects that have a stack
  of their own get this when they are created on this release or their containers are
  replaced; until then the panel says that it is not available for them.

**Studio** · **[image]**

- **Added: data pipelines** (Database, Pipelines). A pipeline copies tables to another
  Postgres, to ClickHouse or to a web address, and then sends every change moments after
  it happens. It goes on by itself after a restart or a lost connection. Changes that wait
  for a destination stay on the disk of your database, up to a limit you pick per pipeline.
  To send to a place inside a private network, set `SOCKET_PIPELINES_PRIVATE_ADDRESSES=on`
  and take the new `docker-compose.yml` **[config]**. See `docs/pipelines.md`.
- **Changed: tables imported from a remote MySQL server belong to the service role only.**
  Importing used to give `anon` and `authenticated` full rights on the imported tables,
  which have no row security. New imports no longer do, and the next sync of an existing
  connector takes those rights away. To offer such a table to app users, publish a view
  or a function of your own with the checks you need.

**Logs** · **[config]** and **[image]**: take the new `docker-compose.yml` together with
the Studio image and run `docker compose up -d`. The update button does both.

- **New: Observability > Logs shows what every service wrote.** Search the text, filter by
  service (API gateway, database, Auth, Data API, Storage, Realtime, AI, dashboard) and by
  level, see errors over time, watch live, and open a line to see its fields. A project
  with a stack of its own sees its own services and its own gateway requests.
- **A new service, `logs`** (VictoriaLogs, about 15 MB of memory, plus about 60 MB for the
  collector inside the project helper). Lines are deleted after `SOCKET_LOG_RETENTION_DAYS`
  (default 7) and never take more disk than `SOCKET_LOG_MAX_DISK` (default 2 GiB). They
  live in the new `default_logs-data` volume and are not part of a backup.
- **Keys, tokens and passwords are removed before a line is kept**, including every secret
  from the server's own settings. Email and IP addresses stay readable unless
  `SOCKET_LOG_HIDE_PERSONAL_DATA=true`. Only signed-in dashboard users can read logs; the
  log service has no address outside the server.
- **New: a metrics address for Grafana and Prometheus.** `GET /socket/v1/metrics` on the
  API address answers in Prometheus format: processor, memory, disk, database size and
  connections, and requests, errors and response time per service. It takes the service
  key only, as `Authorization: Bearer <service key>`.
- **New: send logs on to other tools.** Observability > Logs > "Send to other tools" takes
  an address, a format (a JSON list over HTTP, or Grafana Loki) and the headers or user
  name and password the tool wants. New lines follow every few seconds, without keys in
  them; a tool that was down gets what it missed, up to a day back. Each destination can
  be tested, paused and removed. Up to 10 per project.
- **New: Observability > Issues, with alerts.** Every minute Socket checks its services
  (stopped, unhealthy, restarting), disk, memory, database connections, backups,
  certificates, waiting updates and errors in the logs, and lists what is wrong until it is
  over. Alerts go to a webhook (Slack and Discord work as they are) or by email through the
  server's mail service: one when a problem begins, one when it ends. Without either, the
  page says that no alert can be sent. `SOCKET_HEALTH_CHECKS=off` turns the checks off.
- The MCP `get_logs` tool now answers from the same logs. `SOCKET_LOGS=off` turns
  collecting off.

**Team logins** · **[image]**

- **New: a login for each person.** An owner or administrator creates an invitation on
  the organization's Team page and passes the link on; no email service is needed. The
  invited person chooses a password and signs in with their email. Roles are Owner,
  Administrator, Developer and Read-only, per organization, and the server checks them
  on every request, whatever the page shows.
- **The login in `.env` keeps working** and is the first owner. It cannot be removed or
  demoted in the dashboard, so there is always a way in. Nobody is signed out by the
  update. Scripts that send it as a `Basic` header work as before, unless you turn on
  two-step sign-in for it.
- **New: two-step sign-in** with an authenticator app, per login, under Account >
  Security, with ten recovery codes. The form that was there before could not work and
  is replaced.
- **New: audit log.** Sign-ins, failed sign-ins, every change made through the dashboard,
  refused requests, views of a project's keys, and SQL that changes something are
  recorded with who, when and from which address, kept for 365 days. Organization
  settings > Audit Logs (owners and administrators) and Account > Audit Logs (your own).
- **New: `reset-dashboard-login.sh`** on the server lists the logins, turns two-step
  sign-in off for one, or ends sessions, for when somebody is locked out. A forgotten
  password of another person is replaced with a link from the Team page.
- **Restoring a backup keeps today's logins.** Somebody you removed after the backup stays
  out, and roles, passwords, two-step sign-in and access tokens stay as they are now. Open
  invitation links end.
- **Know the limits.** The first project shares its database with Socket itself. On it a
  Developer reads along, and changing something, running SQL or seeing keys needs
  Administrator. Projects with a stack of their own are open to their Developers. Give
  Administrator in the organization that runs the server only to people you trust with the
  server. Read-only members cannot run SQL or open rows, files and logs. Access tokens and
  "Sign in with Socket" connections carry full rights and are for owners of the first
  organization only. Roles apply to a whole organization, not to single projects.

**Gateway** · **[config]**

- **Changed: the AI routes take the service key only.** `/api/agents`, `/api/sources`,
  `/api/knowledge-bases`, `/api/workflows`, `/api/orchestrations`, `/api/tools`,
  `/api/settings`, `/api/ai-provider-keys`, `/api/database` and the other AI routes now
  answer 403 to the anon key and to a signed-in user's token. The dashboard is not
  affected. An app that called these routes from the browser must call them from its own
  server with the service key. Workflow webhooks (`/api/webhooks/...`) work as before.
  Take the new `volumes/api/kong.yml` and restart Kong; nothing else changes.
- **Changed: Realtime's management routes take the service key only.** Under
  `/realtime/v1/api`, only `/realtime/v1/api/broadcast` (sending a broadcast message over
  HTTP, which client libraries do) still answers the anon key and signed-in users.
  Realtime's settings and health routes (`/realtime/v1/api/tenants/...`) now answer 403
  to them. The update also starts Realtime again, which writes its settings afresh from
  the server's own values. Take the new `volumes/api/kong.yml` and `docker-compose.yml`
  together and run `docker compose up -d`.
- **Changed: the list of tables and functions takes the service key only.** The address
  `/rest/v1/` itself (and `/projects/<ref>/rest/v1/`) answers with a description of every
  table, column and function the caller's role can use. It now answers 403 to the anon
  key and to signed-in users. Reading and writing tables (`/rest/v1/<table>`, `/rpc/...`)
  is unchanged, and client libraries do not ask for this address. A tool that builds
  types or documents from it must use the service key.
- **Added: failed password sign-ins of app users are limited.** The gateway counts wrong
  passwords at `/auth/v1/token?grant_type=password`, for the default project and for
  projects with their own stack. After 10 failures from one address for one account in 15
  minutes it answers 429 with `Retry-After`, without asking Auth; an account stops at 50
  failures from all addresses, and an address at 200 for all accounts. A sign-in that
  works clears the count for that address and account. `SOCKET_SIGNIN_MAX_FAILURES` in
  `.env` changes the first number (the other two follow at 5 and 20 times), `0` turns the
  limit off. Behind a proxy the gateway takes the address the proxy saw (the last entry of
  `X-Forwarded-For`); behind a second proxy or a CDN every visitor shares that address, so
  the limit per account is the one that still tells people apart. Counts live in the
  gateway's memory and start at zero when it restarts.
- **Changed: new passwords of app users need 8 characters** (`GOTRUE_PASSWORD_MIN_LENGTH`,
  was 6). This applies when a user signs up or changes a password. Existing users keep
  signing in with the password they have; Auth adds a `weak_password` note to the answer.
  A value saved under Authentication in the dashboard, or set in `.env`, still wins.
- **Changed: files from Storage cannot run scripts in a browser.** Every Storage answer
  now carries `Content-Security-Policy: script-src 'none'; form-action 'none';
  object-src 'none'; base-uri 'none'` and `X-Content-Type-Options: nosniff`, for the
  default project and for projects with their own stack. Images, downloads and previews
  work as before. An SVG that relied on a script inside it no longer runs that script
  when opened directly.

**Dashboard** · **[image]**

- **Changed: wrong dashboard logins count everywhere.** Ten wrong logins from an address
  within 15 minutes lock it out, whether they are typed into the sign-in page, sent as a
  `Basic` header with a request, or sent to `/mcp`. Thirty wrong logins through the same
  gateway or proxy address lock that address out as well.
- **Changed: signing out ends the session on the server.** A copy of the session cookie
  stops working at once and stays ended after a restart.
- **Changed: only the dashboard's own pages can change things with your session.** A
  request from a page of another site, also one on the same domain, is answered with 403.
  Scripts that send the login or call the API without a browser are not affected.

**Releases** · **[config]**

- **Fixed: a deployment could pair new files with an older Studio image.** The compose
  file asked for `latest`, and a server that already held an older image under that
  name kept it. `docker-compose.yml` now names the version it was released with, and
  Docker asks the registry on every start (`SOCKET_STUDIO_PULL=missing` turns that off).
  Remove `SOCKET_STUDIO_VERSION=latest` from your `.env` if it is there.
- **Deploy from the `stable` branch.** It always points at the newest release. `main`
  can be ahead of the published image. In Dokploy, set the app's branch to `stable`.
- Builds of `main` are published as `edge`, no longer as `latest`.

**Studio** · **[image]**, and **[config]** only for the server location:

- **New: say where your server is.** Every server was shown as "Southeast Asia
  (Singapore)". Studio now says "This server" and puts no pin on the map until you set
  `SOCKET_SERVER_LOCATION` (for example `Frankfurt, Germany`) and
  `SOCKET_SERVER_COORDINATES` (`latitude,longitude`) in `.env`. Take the new
  `docker-compose.yml`, which passes both to Studio.
- **Fixed: pages of the hosted platform opened by address.** Sign-up, password reset,
  billing, usage, credits, marketplace and Vercel pages hung on a loading state or showed
  forms that cannot work on your server. They now lead to the home page.
- **Fixed: the import page explains a full backup.** Loading a full Socket backup there
  stopped with `type "aal_level" already exists`. It now says that nothing was changed
  and to use `restore-backup.sh`.
- **Fixed: "10 users (estimated)" on a project with 2 users.** A new project's users are
  counted exactly.
- **Fixed: phone layout.** Header buttons on Compute, MySQL connectors and the bucket
  lists wrap instead of running off the screen. On a phone, Project Copilot no longer opens
  over the whole page after its welcome; open it from the header.
- **Changed wording.** The migrations page no longer tells you to run `supabase link`,
  which cannot reach a Socket server; it shows `supabase db push --db-url`. Roles and
  schemas are "managed by Socket". The plan badge beside the organization name and the
  billing note on Third-Party Auth are gone.
- The image build no longer lists Project Copilot as switched off. Studio ignored that
  entry, so nothing changes: Copilot stays on.

**Uploaded files after a copy or restore** · **[config]**: take `repair-storage-files.sh`
from the repository.

- **New: `repair-storage-files.sh`.** Uploaded files that were copied to another server
  with a tool that drops extended attributes (plain `tar`, `scp`, `rsync` without `-X`)
  were listed but answered every download with "500 Internal Server Error". The script
  checks each file against the database, reports files that are missing from disk, and
  with `--fix` writes the content type and cache setting back. It never changes or
  deletes a file. `--project <project id>` does the same for a project with a stack of
  its own.

**Realtime and Storage for current supabase-js** · **[config]** and **[image]**: update
`docker-compose.yml` and the Studio image together, and **take a database backup first**.

- **Fixed: Realtime Broadcast messages were dropped.** supabase-js now connects with
  protocol 2.0.0. Realtime v2.65.3 answered a `send()` with "ok" and delivered it to
  nobody. Realtime is now v2.190.20 and needs `METRICS_JWT_SECRET`, which the compose
  file sets from `JWT_SECRET`.
- **Fixed: `storage.exists()` failed for a missing file.** Storage is now v1.112.8 and
  reads its signing secret from `AUTH_JWT_SECRET`, which the compose file sets. Studio
  sets it for each project with a stack of its own; a project created before this
  update keeps its old Storage container.
- **Going back is not a tag switch.** Both services change their own tables on first
  start. On the changed tables the old Storage does not start and the old Realtime no
  longer delivers database changes. To go back, restore the backup you took before the
  update with `restore-backup.sh`.

> **Updating a server installed before 0.9.0 on Dokploy? Copy the uploaded files first**, with
> the command under "Uploaded files" below. The deployment itself deletes them otherwise,
> before the new version can save them. Servers updated by `git pull` need nothing.

**Setting an app up again** · **[config]**

- **New: an app that was deleted and set up again finds its database.** The database
  volumes carry the app's name, so an app set up again under another name used to start
  with an empty database while the old one sat on the server unused. A new `install-guard`
  service now runs before the database: when this app has no database yet and the server
  holds the database of one older Socket app, it copies that database, its settings,
  backups and encryption key into the new app. The old volumes are only read.
- An app that already has its database is never touched, and no volume is renamed.
- It stops the start and explains itself in its log when the server holds more than one
  older database (`SOCKET_ADOPT_FROM=<app name>` picks one) or the disk has no room.
  `SOCKET_NEW_DATABASE=yes` starts empty on purpose. Both settings are optional.
- The database container is recreated once by this update, because it now waits for the
  new service.
- Still deletes data, because Docker is told to: "also delete volumes" when deleting an
  app, "Deploy with fresh volumes", `docker compose down -v`. See "What a redeploy keeps"
  in the README.

**Updates** · **[config]** · **[image]**

- **New: update Socket from the dashboard.** Settings → Updates shows the installed
  version and the newest release, and installs it with one button: it backs up the
  database, replaces `docker-compose.yml`, the gateway file and the images together,
  and goes back by itself if the new version does not start. Database, uploaded files,
  keys and `.env` secrets are not touched. See "Updating Socket" in the README.
- Releases now have a version number. `SOCKET_STUDIO_VERSION` in `.env` can be set to
  one; the updater sets it for you.
- New optional settings: `SOCKET_UPDATE_CHECK`, `SOCKET_UPDATE_REPO`,
  `SOCKET_UPDATE_MIRROR`.
- A server needs this version before the button exists: update to it by hand once.

**Uploaded files** · **[config]**: read this before you update a server that is deployed
by Dokploy or another platform that clones the repository on each deployment.

- **Fixed: a redeploy could delete every uploaded file.** Storage kept its files in
  `volumes/storage`, inside the code folder. Dokploy clears that folder on every
  deployment, also on one that fails. The database kept the file names, so the files
  were still listed but could not be opened. Files now live in the Docker volume
  `socket-storage`, outside the code folder.
- **Existing files are copied, never moved.** On each start a `storage-migrate` service
  copies what the old folder still holds into the volume, skips what is already there,
  and leaves the old folder as it is. With `git pull` and `docker compose up -d` that
  is all you need.
- **On Dokploy, copy the files before you redeploy**, because the deployment clears the
  old folder before the new version starts. This command only reads the running
  storage container and writes to the new volume:

  ```bash
  docker run --rm --volumes-from default-storage:ro -v socket-storage:/new --network none \
    --entrypoint python3 supabase/storage-api:v1.33.0 \
    -c "import shutil; shutil.copytree('/var/lib/storage', '/new', dirs_exist_ok=True)"
  ```
- The database is not affected. It is in the volume `<app name>_default_db-data`.

**Logs** · **[image]**

- **Fixed: asking for logs no longer fails with "PROJECT_ANALYTICS_URL is required".**
  Socket ships without a log service. The MCP `get_logs` tool now answers that logs are
  not available on this server, and nothing is written to the Studio log.

**Gateway** · **[config]**

- **Fixed: 502 for up to 10 minutes after a service was recreated.** The gateway kept
  the old address of a service that an update had recreated. It now looks the address
  up again within 10 seconds (`KONG_DNS_VALID_TTL`).

**Studio image for ARM servers** · **[image]**

- **Fixed: the Studio image now runs on ARM servers (linux/arm64) as well as x86.**
  Until now it was published for x86 only, so `docker compose pull` failed on an ARM
  server with "no matching manifest for linux/arm64". The `provisioner` service uses the
  same image. The other images of the stack already had both.
- **New: `tests/stack/check.sh`** runs a fresh install through sign-in, creating a
  project, a file upload, and a backup and restore, and the "Stack test" workflow runs it
  on an x86 and an ARM machine. **It creates and restores projects: never run it on a
  server with real data.** It refuses to start unless `SOCKET_STACK_CHECK=throwaway` is set.

**Backups per project** · **[image]**, and **[config]** only for `restore-backup.sh`:
pull the new Studio image. Take the new `restore-backup.sh` from the repository if you
want to restore a project from the server.

- **New: a project with a stack of its own is backed up.** It gets the same scheduled
  backups as the default project (`SOCKET_BACKUP_INTERVAL_HOURS`,
  `SOCKET_BACKUP_RETENTION_DAYS`), and its own Backups page with "Back up now" and
  downloads. A backup holds that project's database: its tables, users and settings.
  Uploaded storage files are not included, as before.
  **This needs disk space**: about the size of each project's compressed database per
  day, in the existing `db-backups` volume under `projects/<project id>/`. Paused
  projects are not backed up.
- **New: restore one project.** `./restore-backup.sh --project <project id> <backup>`
  restores a project's database and takes only that project offline while it runs. The
  previous database is kept next to it, as with the default project.
- **Fixed: `restore-backup.sh` could not read backups.** It stopped with "unsupported
  version (1.16) in file header" before changing anything, because Studio writes backups
  with a newer `pg_dump` than the database container can read. The script now lets
  Studio's own tools read the backup. **Take the new `restore-backup.sh` even if you have
  only the default project**; existing backups are fine and can be restored with it.
  A restore that fails partway now always puts the previous database back.
  Restoring the default project also brings back Socket's list of projects from that
  time, and the script says so before it starts.
- **Changed:** the create screen no longer asks you to confirm that a project has no
  backups. Deleting a project removes its backups together with its data, 7 days later,
  and the delete warning says so.
- The default project's backups are unchanged and stay where they are.

**Sign-in page** · **[config]** and **[image]**: update the Studio image first, or
together with `docker-compose.yml` and `volumes/api/kong.yml`. The gateway no longer
asks for the dashboard login. If the Studio image behind it is older than the sign-in
page, has no dashboard login set, or is down, the dashboard address answers 503 until
the image is updated. Your API, Auth and Storage addresses are not affected.

- **Added: a sign-in page for the dashboard.** It replaces the browser's login prompt.
  The username and password are still `DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD`. A
  session lasts 7 days, changing the password signs everyone out, and "Sign out" is in
  the account menu. After ten wrong attempts an address has to wait 15 minutes. Scripts
  can keep sending the login with each request.
- **Changed: importing a database file** accepts the sign-in session as well.

**Studio and gateway** · **[config]** and **[image]**: update `docker-compose.yml`,
`volumes/api/kong.yml` and the Studio image together, then run `docker compose up -d`.
Updating only some of them can lock you out of the dashboard.

- **New: every project has a stack of its own.** A project created in Studio now gets
  its own database, Auth service, Data API, storage and API keys, as containers named
  `socket-<ref>-…` on the same server. Its users, files and tables are separate from every
  other project, and its keys work only for it. Apps reach it at
  `<your API address>/projects/<ref>`. **Each project needs about 250 MB of memory**, and
  its database is limited to 512 MB. Pausing a project in Studio frees the memory and keeps
  the data. Deleting one removes its containers at once and its data after 7 days.
  **[config]** This needs the new `provisioner` service in `docker-compose.yml`, which is
  the only service with access to Docker (`/var/run/docker.sock`). Without it Studio
  explains that projects cannot be created.
  **The `provisioner` can start containers, which makes it as powerful as root on the
  server.** It has no published port, takes a fixed set of requests from Studio only, and
  runs with no extra privileges and a read-only filesystem. Leave the service out if you
  do not want projects to be created on a server.
  **[config]** `SOCKET_MAX_PROJECTS` (default 5) is how many such projects a server may
  hold; paused ones count, and 0 turns creating projects off.
  Realtime, observability, branches and the AI features still cover the default
  project only, and say so on other projects.
  Projects created before this release are not changed: their data stays in the default
  database and they work as before.

- **Security: Studio now asks for the dashboard login itself.** Until now only Kong
  did. A domain pointed directly at the `studio` container served the dashboard, its
  keys and SQL access to anyone. If yours was set up that way, point it at `kong` port
  8000 and change your database password and keys.
- **Security: compute workers must use a token issued by Studio.** Any made-up token
  used to be accepted. Download `socket-worker.sh` again on every worker: older copies
  cannot report task results any more.
- **Security: the PHP storage gateway did not check signatures.** Anyone who had seen
  one presigned link could write and delete files. Replace `socket-storage.php` on your
  hosting with the new version, keep your own keys in it, and change the secret key if
  you still use the default. Its web page now asks for the admin password.
- **Fixed: the MCP server was unreachable.** `/mcp` now works with the service role
  key or a personal access token as `Authorization: Bearer`.
- **Fixed: the Connect dialog showed keys the gateway rejects** for the default
  project. It now shows the real ones from `.env`.
- **Fixed: organization settings could not be saved**, and organizations could not be
  deleted. The organization holding the default project is protected from deletion.
- **Added: the organization slug can be changed** in the organization's settings. Links
  that use `default-org-slug` keep opening the first organization.

- **New: automatic backups.** Studio backs up the database every 24 hours and keeps
  each backup for 7 days. **This needs disk space**, about the size of the compressed
  database per day. Studio skips a backup that would leave less than 1 GB free. Set
  `SOCKET_BACKUP_INTERVAL_HOURS=0` to turn it off. `restore-backup.sh` restores one.
- **Fixed: Auth settings in Studio had no effect.** They were saved, but Auth never read
  them. They now apply within seconds, without a restart. Settings that you saved before
  this update are **not** applied, because nobody has seen them work: your `.env` stays
  in force until you change something in Studio. SMTP, email texts and sessions have
  their own pages now.
- **Fixed: exports were incomplete.** They stopped at 5,000 rows per table and left out
  keys, policies and functions. **Do not rely on an export made before this update.**
- **Fixed: imports reported success when statements had failed.** An import now either
  runs completely or changes nothing.
- **Fixed: migration from Supabase copied at most 2,000 rows per table**, without keys
  or policies, and still reported success. It now copies the whole schema.
- **Fixed: migration from MySQL only created an empty schema.** It now copies every table
  with all rows, primary keys, indexes and foreign keys from MySQL or MariaDB, and converts
  the column types. Row level security is on for the copied tables. Views, triggers and
  stored procedures are not copied.
- **Fixed: Observability showed invented numbers.** CPU, memory, disk, connections and
  API traffic are now measured once a minute and kept for 7 days. The Edge Functions
  page says that Socket does not run Edge Functions yet.
- **Fixed: deleting a branch could drop another project's branch** when both had the same
  name, because branches with the same name share one schema.
- **Fixed: storage gateways could not be edited**, and a gateway that did not answer
  showed three buckets that do not exist. Studio now shows the error.
- **Fixed: foreign MySQL tables reported success without connecting.** The Postgres image
  that Socket uses has no `mysql_fdw`, and Studio now says so.
- **Security: the API roles no longer have rights on Studio's own tables**, which hold
  storage keys. They could not reach them before either, this is a second barrier.
- **Changed: Socket starts without an `OPENAI_API_KEY`.** Only agents and knowledge bases
  need a key.
- **Changed: a server without Dokploy no longer needs a `dokploy-network`.** Set
  `SOCKET_PROXY_NETWORK=socket-proxy` and `SOCKET_PROXY_NETWORK_EXTERNAL=false` in `.env`.
  Existing installs keep using `dokploy-network` as long as you do not.
- **New: Studio images have versions.** Set `SOCKET_STUDIO_VERSION` in `.env` to stay on
  one or to go back.

## 0.1.0rc5 — 2026-07-31

**AI service** `ghcr.io/powabase-ai/powabase-ai:0.1.0rc3` · **[image]**

- **Rebuilt from current source.** The `rc2` image was built from an earlier commit than
  the repository head, so two files inside it lagged the source tree. No runtime
  behaviour changes: the image now also bundles `powabase-agentic 0.1.0rc3`, whose
  packaged library code is identical to `rc2`.

_No `docker-compose.yml` change beyond the AI service image tag._

## 0.1.0rc4 — 2026-07-31

This release moves **two** images. Besides the new Studio build, the AI service pin
advances `0.1.0rc1 → 0.1.0rc2` — that image was published on 2026-07-28, but
`docker-compose.yml` had never been pointed at it, so no self-hosted stack has been
running it. Everything in the **AI service** section below has been available to pull
for some time and is only now reachable.

**Studio** `ghcr.io/powabase-ai/powabase-studio:0.1.0rc4` · **[image]**

- **Fixed: model dropdowns were permanently disabled on self-host.** Every LLM model
  picker rendered blank and disabled, so an agent could not be created. Two stacked
  causes: `ModelSelector` and `useLLMModels` gated on a raw `!token`, which is always
  empty on self-host, and the early return skipped the `.finally()` that clears the
  loading flag; and nothing served a model catalogue off-platform. Both now use
  `hasAiAuth()`, and the catalogue is sourced from the `llm_model` choice-sets in
  `GET /api/settings`.
- **Fixed: Source download and text preview returned 401.** Three page-level fetches
  still set `Authorization: Bearer <token>` by hand, replacing the `Basic` header Kong
  expects — the same class as the rc3 fix, in the three call sites it missed.
- **Fixed: a path-traversal in the project-api proxy.** A segment such as
  `..\auth/v1/admin/users` passed the POSIX normalisation guard but folded to `/auth/`
  in the URL parser `fetch()` uses, escaping `/api/` and aiming the server-injected
  service-role key at any Kong service. The proxy now validates the resolved pathname.
- **Fixed:** "+ Add pair" in the headers editor could never add a row; the JSON schema
  editor silently discarded edits when the JSON was invalid, and Save was ungated;
  proxy error bodies rendered as `[object Object]`.

**AI service** `ghcr.io/powabase-ai/powabase-ai:0.1.0rc2` · **[image]**

The pin moves from `0.1.0rc1`, so a stack updating to this release picks up everything
below at once. The image also carries `powabase-agentic 0.1.0rc2` in place of `rc1`.

- **Fixed: orchestration runs ignored configured hooks.** Supervisor-strategy
  orchestrations never fired `OnRunStart`, `PreToolUse`, `PostToolUse`, `OnDelegation`,
  `PreResponse` or `OnRunComplete`, so hooks that worked on a single agent silently did
  nothing once the same work ran through an orchestration. Runs now emit a `hook_result`
  event recording each hook's outcome — blocked, modified or allowed — instead of leaving
  callers to infer it from side effects.
- **Fixed: a `PreResponse` hook's edit could lose the race against streaming.** A
  hook-modified answer could reach the stream's `complete` event before the modification
  was applied to the persisted content, so the caller saw the unedited text. Affected the
  single-agent path as well.
- **Fixed: hook CRUD accepted configurations that could never run.** Event and type are
  now validated, dead or unreachable configs are rejected, orchestration hooks are gated
  to the supervisor strategy, and execution is ordered by `(position, created_at)` rather
  than arbitrarily.
- **Fixed: a second workflow input mapping onto the same field was silently dropped.**
  The first mapping set the field, then the second hit the "skip if a value already
  exists" guard that exists for genuine user-typed overrides. Repeat targets now
  concatenate (newline-joined for strings, last-wins otherwise), while a real pre-set
  user value still wins over any mapping.
- **Fixed: model context windows were guessed, not resolved.** A model's real context
  window is now read from the OpenRouter registry, falling back to
  `litellm.get_model_info` and only then to a conservative default *with a warning*, so
  an unresolved model stays visible instead of being silently mis-sized.
- **Fixed: compaction was effectively inoperative whenever an image was in the history.**
  Multimodal blocks were sized with a flat proxy weight that undercounted a real base64
  image payload by roughly three orders of magnitude, so the "are we under target?"
  postcondition could pass on a still-oversized history. Blocks are now measured by
  actual payload. Compaction also runs on the same model as the real call — no separately
  configured model required — and reuses the cached history prefix instead of forcing a
  cold call.
- **Removed five obsolete compaction settings** and their now-empty category. None was
  ever read by a `get_setting()` call.

**Kong** `volumes/api/kong.yml` · **[config]** — picked up by `git pull`

- **Added the `/api/observability` route.** The observability dashboard returned a
  persistent *"Session expired"* because the route did not exist.

**Database** `volumes/db/roles.sql` · **[db-init]** — ⚠️ **not picked up by `git pull` or `docker compose pull`**

- **Fixed: MCP read-only queries failed authentication.** `supabase_read_only_user` is
  created `WITH LOGIN` by the base image but with **no password**, so the read-only
  connection string could never authenticate.

  **`[db-init]` is a third category, and it is the one that catches people.** This file is
  mounted into `/docker-entrypoint-initdb.d/`, which Postgres runs **only when
  initialising an empty data directory**. An existing deployment will never re-run it, no
  matter how many times you pull. If your stack is already running, apply it by hand:

  ```bash
  docker compose exec -T db psql -U postgres -v ON_ERROR_STOP=1 <<'SQL'
  ALTER USER supabase_read_only_user WITH PASSWORD 'REPLACE_WITH_YOUR_POSTGRES_PASSWORD';
  SQL
  ```

  Use the same value as `POSTGRES_PASSWORD` in your `.env`. Fresh installs need nothing.

---

## 0.1.0rc3 — 2026-07-21

**Studio** `ghcr.io/powabase-ai/powabase-studio:0.1.0rc3` · **[image]**

- **Fixed: every AI write and streaming path returned 401 on self-host.** Source
  upload, agent runs, copilot chat, source image/text previews and orchestration
  runs all failed with a spurious *"Session expired — please refresh the page to
  sign in again"* toast on a completely healthy deployment. Refreshing did not
  help.

  Self-host has no GoTrue session, so the browser token is empty, but nine
  hand-rolled `fetch()` calls set `Authorization: Bearer <token>` unconditionally.
  Studio is served through Kong's `dashboard` route, which uses the `basic-auth`
  plugin — the browser attaches `Authorization: Basic …` automatically, and an
  explicit `Authorization` header on a `fetch` *replaces* it, so Kong rejected the
  request. Read paths were unaffected because the shared `api()` helper already
  guarded the header.

  Platform behaviour is unchanged. No backend, `.env` or Kong change is required.

_No `docker-compose.yml` change beyond the studio image tag._

## 0.1.0rc2 — 2026-07-21

**Studio** `ghcr.io/powabase-ai/powabase-studio:0.1.0rc2` · **[image]**

- **Fixed: SQL Editor could not save queries.** `SNIPPETS_MANAGEMENT_FOLDER` was
  unset, so every snippets API call returned 500 and each query you ran silently
  failed to save. The path is now baked into the image at `/app/snippets`, and the
  directory is pre-created so a named volume mounted there inherits the correct
  ownership instead of being root-owned.
- **Fixed: a request to `http://localhost:5000` failed on every page load.** The
  platform-admin (`whoami`) check now only fires when running on the platform;
  self-host has no such endpoint.
- **Fixed: repeated 404s for billing/credits.** The wallet and credits hooks fired
  despite billing being disabled in this edition; they are now gated.
- **Fixed: `favicon/manifest.json` returned 401 on every page load.** The manifest
  link now sets `crossorigin="use-credentials"` so it is fetched with the gateway
  credentials.

**Stack** · **[config]**

- `docker-compose.yml`: added the `default_studio-snippets` named volume mounted at
  `/app/snippets`, so saved SQL Editor queries survive `docker compose up -d`
  and image bumps.
- `volumes/storage/` is now tracked in the repo. Previously Docker created it on
  first boot as a root-owned directory.
- `smoke-test.sh` now asserts the SQL-Editor snippets API does not 5xx. The
  previous dashboard check only asserted the HTML shell returned 200, which stayed
  green while the editor was broken.

**Docs**

- Quickstart uses `python3 gen-keys.py`, which is the interpreter present on
  current Ubuntu/Debian.

## 0.1.0rc1 — 2026-07-20

Initial public release: the self-hostable single-project stack — Postgres,
Auth, Storage, REST, Realtime (the Supabase data plane) plus the Powabase AI
service (sources, knowledge bases, agents, workflows), behind a single Kong
gateway on `:8000`.
