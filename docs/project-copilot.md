# Project Copilot

The assistant beside every page of the dashboard. It answers questions about one project with an
AI model of your own provider, looks things up in that project, and writes changes that you run
with a press.

## Set it up

1. Switch on **AI** for the project (Project Settings, General, Services). The first project has it.
2. Add a key of Anthropic, OpenAI or Google under **Project Settings, LLM provider keys**.
3. Open Copilot with the button at the top right, or with Cmd/Ctrl + I.

**Project Settings, Project Copilot** has the model, one switch for reading rows, and the list of
columns that Copilot never reads. With **Automatic**, Copilot
takes the first model that has a key, in this order: Claude Sonnet 5.5, GPT-5.2, Gemini 2.5 Pro.
Without a model it gives no answers and says why.

## What it can look up

| | What it gets | Who can ask for it |
| --- | --- | --- |
| Tables | names, sizes, columns, keys, indexes, triggers, policies, API rights | everyone who can open Copilot |
| Database | functions, extensions, enums, storage buckets and their policies | everyone who can open Copilot |
| Logs | the newest lines of the API, Postgres, Auth, Storage and Realtime, without the values in them | developers and above |
| Checks | the security and performance checks of the Advisors page | everyone who can open Copilot |
| Rows | at most 50 rows of one `SELECT` | developers and above, and only when the switch is on |

Copilot is for developers, administrators and owners. Each lookup follows the rule of the
dashboard page that shows the same, so nobody learns more from Copilot than from the dashboard.
On the first project of a server a developer may only read, as in the rest of the dashboard, so
Copilot is for administrators and owners there.

It sees the project you are in and no other.

## What it can change

Nothing by itself. Copilot writes SQL and shows all of it on a card, with a warning when it
deletes something or opens access to more people. It runs when you press **Run**:

- It runs exactly the SQL on the card, once, as one transaction. If a part fails, all of it is
  taken back.
- The card then shows what the database answered. Copilot gets to know whether it worked, not
  what came back.
- Only the person it was written for can run it, with the role they have at that moment.
- Each run is in the audit log of the organization, with its SQL.

Copilot cannot change project settings, sign-in providers, keys, members or backups. It names
the page where you can, or starts a walkthrough.

## What leaves your server

Your question, the chat so far and what Copilot looked up go to the provider of the model, with
your own key. That can include names of tables, policies, functions, log lines and, with the
switch on, rows.

Values that look like keys, tokens or passwords are taken out of everything before that.

### Columns that hold secrets

A column whose name says that it holds a secret, such as `api_token`, `password_hash` or
`totp_seed`, never goes to the model, with the switch for rows on or off. Postgres decides that,
not the wording of a query: Copilot reads as a login of its own, `socket_copilot_reader`, which
gets a right to the other columns of the tables a query names, for that query only. So such a
column cannot be renamed, turned into JSON, joined, compared or sorted by. A query for a whole
row of such a table is refused, and Copilot then names the columns it needs.

Views and functions run with the rights of the person who made them. So a view that reads a
secret column is closed to Copilot as a whole, and it cannot call functions of your project. It
cannot read Vault, sessions, keys of model providers or Socket's own records either. Of Postgres'
own tables it reads lists, names and sizes. Definitions, settings, statistics and running queries
are closed, because they can hold the key that a webhook sends.

Under its answer you read which columns were left out.

This goes by names, so a secret in a column called `notes` is not recognized, unless it has the
shape of a known key. **Project Settings, Project Copilot** lists the columns that are kept from
Copilot in your project. Look at it before you switch on reading rows, and add what has to stay
out. Only administrators and owners can change the list.

- A column on the list is closed like one with the name of a secret. So are the same column of a
  partitioned table and its partitions, columns that Postgres computes from it, and views that
  read it.
- Copies are not found: a value that your app also writes to another column or table goes out
  from there.
- If a column on the list gets another name, or is removed, Copilot reads no rows at all until you
  have corrected the list. The page then says which one it is.
- Answers from before you added a column are no longer sent along, because they can hold values
  of it. What was sent before that stays with the provider.

### Values in logs and errors

Log lines and database errors can repeat a value: the key of a duplicate, the texts of a
statement, the filter of a request. So values are left out of them, with the switch on or off:

- Only wordings that Socket knows get through, such as `duplicate key value violates unique
  constraint "orders_email_key"`, and only names that your database has. Details, statements and
  every other text are left out, and Copilot is told so. The whole line is on the Logs page.
- A search in the logs looks only at what is left, so it cannot be used to guess a value.
- Of a change you ran, Copilot learns whether it worked and how many rows came back, not the rows.

With the switch off, answers from a time when it was on are no longer sent along.

What Copilot does get is how the database is built, and that can hold texts you wrote there
yourself: defaults, conditions of policies, names of enums, comments, and the first lines of
functions. Of a trigger it gets everything but the values handed to its function. It also gets
about how many rows a table has. What you type into the chat goes to the
provider as you typed it.

Text in your tables and logs may come from strangers, and could try to give Copilot orders. It is
told to treat all of that as information. If it is fooled anyway, it still cannot run a change
without your press, and its answers show no pictures and no links. So read the SQL before you
press **Run**.

## Chats

A chat belongs to one person in one project. Nobody else sees it in the dashboard. It is stored
encrypted in Socket's own database, and **Start a new chat** deletes the old one with its
changes. People who share one dashboard login share its chat.
