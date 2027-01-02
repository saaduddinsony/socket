# Operator API

For whoever runs a Socket server and wants a program of their own to look after the
organizations on it: make one for each team, limit what it may use, suspend it, and read what
it used. It is off until you set a token in `.env`:

```
SOCKET_OPERATOR_TOKEN=<32 characters or more, for example from: openssl rand -hex 32>
```

Run `docker compose up -d` afterwards. Every request goes to `/api/operator/…` of the dashboard
with `Authorization: Bearer <token>`. A program on the same server best asks
`http://default-studio:3001` on the stack's network. Whoever has the token can suspend and
delete organizations, so keep it on the server. The API never answers with keys, passwords or
data of a project.

| Request | What it does |
| --- | --- |
| `GET /organizations` | All organizations with their limits, members and projects |
| `POST /organizations` | `{ "name", "email", "limits"? }`. Makes one and answers `invitation.path`: put your dashboard's address in front and send it to the owner, who chooses a password there |
| `GET /organizations/{slug}` | One of them, with its open invitations |
| `PATCH /organizations/{slug}` | `{ "name"?, "limits"? }`. A limit that you leave out stays, `null` lifts it |
| `DELETE /organizations/{slug}` | Only when it has no projects |
| `POST /organizations/{slug}/invitations` | `{ "email" }`. A new link for an owner |
| `POST /organizations/{slug}/suspend` | `{ "message"? }`. Stops its projects and keeps their data |
| `POST /organizations/{slug}/resume` | Starts the projects that ran before |
| `DELETE /projects/{id}` | As in the dashboard: the data is kept for 7 days |
| `GET /usage?from=2027-01-01&to=2027-01-31` | What each project used on each day (UTC), from the day the token is set |

Each project in an answer has `separate`: `true` when every one of its containers is on
[networks of its own](project-networks.md) and on no other, `false` when one is not, and `null`
when its server could not be asked. Socket reads it from Docker for each request, so it says how
things are and not what is set in `.env`. While a project moves over it is `false`. It is always
`false` for the first project, which is on the network of Socket's own services.

The organization that runs the server has no limits and cannot be suspended or deleted.

## Limits

| Limit | Meaning |
| --- | --- |
| `projects` | Projects and branches with their own stack |
| `members` | People, open invitations included |
| `databaseMb` | The size of each project's database |
| `cpus` | Processor cores that each container of a project may use at most |
| `memoryMb` | What each project's database may use. Each of its other services may use half of it, 256 MB at least |

Socket looks once a minute. A database above `databaseMb` takes no new data: the Data API, the
SQL editor and functions read on, and signing in and files go on as before. To make room, delete
in the SQL editor with `set transaction read write; delete from …;`, or raise the limit. Below
95% of the limit it opens by itself. The limit keeps honest projects in size. Somebody who owns a
database can lift it there for a minute, which shows in the usage.

The AI assistants of the dashboard, and the AI service of each project, ask with the keys that
the server was given in `.env`. With `SOCKET_ASSISTANT=server` the assistants are only for the
organization that runs the server, and the AI service of every project but the first one starts
without those keys: people save their own in their project. An AI service that runs already
changes when it is switched off and on, or updated.

## Usage

One entry for each project and day: `requests`, `bytes_in` and `bytes_out` through the gateway,
`database_bytes` (the largest size of the day), `files_bytes`, `monthly_users` (who signed in
within 30 days) and `minutes` in which it ran. The last three are measured once an hour or a
minute, so the day of today still grows. Days are kept for 400 days, also after a project is
deleted. Calls to functions are not counted.
