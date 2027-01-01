# Notebooks

A notebook is one page of queries, charts and notes. It keeps the questions, not the
answers: open it next month, press **Run all**, and it reads the data of that day.

Open **Notebooks** in the sidebar of a project.

## Queries only read

A query in a notebook runs under a short-lived, read-only database login scoped to the
project's own data, so it can read but not write and cannot reach credential or session
data. Running somebody's notebook again can never change your data. Turn on **Allow changes** on the page to run its queries
with the same rights as the SQL Editor. The switch is off again the next time the page is
opened.

- A query shows at most 1000 rows. When there were more, it says so.
- A query that takes longer than about 55 seconds is given up.
- **Run all** goes from top to bottom and stops at the first query that fails.
- Cmd/Ctrl + Enter runs the query you are in, or only the part you selected.

## Ask

**Ask** writes queries from a question in plain words. It needs an `OPENAI_API_KEY` in the
settings of your install. The question, the notebook, and the names of your tables and
columns are sent to OpenAI. Rows are not. You see the SQL before it goes into the notebook,
and nothing runs by itself.

## The file

**Download as a file** gives a Markdown file, so a notebook can live in your repository and
be reviewed like code. **Import a file** reads it back. Any Markdown file with `sql` blocks
works, and a `.sql` file becomes a notebook with one query.

````markdown
---
socket_notebook: 1
name: "Sign-ups"
description: "Looked at every Monday"
---

New people per day. A drop on a weekday is worth a look.

```sql {"title":"Per day","view":"chart","chart":{"type":"line","x":"day","y":["people"]}}
select created_at::date as day, count(*) as people
from auth.users
group by 1
order by 1
```
````

| Part | Meaning |
| --- | --- |
| `name`, `description` | Optional. Without a name, the file name is used |
| A `sql` block | A query |
| `title` | Name of the query |
| `view` | `table` (the default) or `chart` |
| `chart.type` | `line`, `bar` or `area` |
| `chart.x`, `chart.y` | A result column along the bottom, and up to three with numbers to draw |
| `chart.stacked` | `true` puts bars or areas on top of each other |
| Everything else | Notes, in Markdown |

A block that starts with `sql example` is shown as part of a note and is not a query. A line
with only `<!-- cell -->` separates two notes that follow each other.

## Where notebooks are kept

In `_socket_metadata.notebooks` in the default database, for every project. They are in the
backups of the default database, and an update or redeploy does not touch them.

## API

With the dashboard's own sign-in, under `/api/platform/projects/<project>/notebooks`:

| Request | Does |
| --- | --- |
| `GET /` | Lists the notebooks |
| `POST /` | Creates one from `name`, `description` and `cells` |
| `GET /<id>` | Reads one |
| `PATCH /<id>` | Saves. Send the `version` you read; 409 means somebody saved in between |
| `DELETE /<id>` | Deletes it |
| `POST /run` | Runs `sql`, and with `allow_changes: true` lets it change data |
| `POST /ask` | Proposes cells for a `question`. Saves and runs nothing |
