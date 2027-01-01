# Workflow code blocks

A workflow can hold a **code block**: a little program that shapes the data moving between blocks.
It runs in the **code runner**, a container with no network and no settings.

## What a code block can do

- It reads the outputs of the blocks before it. Each one is a variable named after that block, with
  `-` turned into `_`, and `input_data` holds them all together.
- It sets `output` (or `result`) to whatever it wants to pass on. The value is carried as JSON, so a
  type JSON has no word for comes back as text: a `set` becomes its string (`"{1}"`) and a `date` or
  `datetime` becomes its ISO string. Return a `list` or a plain string where the next block needs one.
- It runs in the code runner: no network, no environment, a time limit, and the Python standard
  library plus **numpy, pandas, matplotlib, pillow (PIL), openpyxl, xlrd, pytz and tzdata**. A new or
  changed block that imports anything else is refused when the workflow is saved, naming the package.
- To fetch or post something, use an **API block**, which may reach the network under the address
  rules in `docs/ai-addresses.md`; the code block prepares the request and reads the reply around it.
  A new or changed block that imports `requests`, `httpx`, `socket`, `urllib.request` and the like is
  refused at save and pointed at the API block. The string and enum helpers `urllib.parse` and
  `http.HTTPStatus` reach nothing, so they are allowed.

## Code blocks from before 0.31.0

Every code block that exists when a server updates to 0.31.0 keeps the way it ran before, so no
workflow stops. It is marked during the update, before the first run, and the editor shows the mark.
A backup from before 0.31.0 is treated the same way when it is restored. A marked block moves to the
code runner as soon as someone changes its code or its packages.

**The setting to end on is `SOCKET_WORKFLOW_CODE_LEGACY=off`.** With it every code block runs in the
code runner. A new server starts with it. On a server that updated:

1. List the marked blocks, with the service role key:

   ```
   GET /workflows/legacy-code-blocks
   ```

2. Change each one: a network request moves into an API block, and a package that the runner does
   not have is replaced. Then run the workflow once.
3. When none is left, put `SOCKET_WORKFLOW_CODE_LEGACY=off` into `.env` and run
   `docker compose up -d`. Press **Update services** in every project that has an AI service of its
   own, so that it gets the setting too.

While the line is missing or empty, marked blocks keep the old way.

## When the code runner is off

A project can switch the code runner off in Project Settings. While it is off, adding or changing a
code block is refused in the workflow editor with a plain message, rather than letting the workflow
save and then fail in the night when it runs.
