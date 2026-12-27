# Sign in with Socket

Claude and other AI tools can connect to a Socket project without a key to copy. You give
the tool your project's MCP address. It opens your Socket dashboard in the browser, you
sign in as you always do, and a page asks whether to let the tool in. That is all.

Keys keep working exactly as before. An access token or the service role key in an
`Authorization: Bearer` header is still accepted at the same address. See
[supabase-cli.md](supabase-cli.md) for tokens.

## What you need

- **Socket 0.14.0 or newer.** Older versions gave a connected app more rights in the database
  than this page says. Update before you connect an app or hand out a token. The version is
  under Settings, Updates.
- A dashboard login (`DASHBOARD_USERNAME` and `DASHBOARD_PASSWORD`), which every install has.
- **HTTPS.** Your Socket address must start with `https://`, and `API_EXTERNAL_URL` in
  `.env` must say so. Sign-in hands out tokens, so Socket does not offer it over plain
  HTTP. The one exception is `http://localhost`, for trying it on your own computer. An
  install on plain HTTP still works with keys.

Nothing else: no new service, no new setting, and nothing to register with Anthropic.

## Connecting Claude

The address is `https://your-domain/mcp` for the first project and
`https://your-domain/projects/<project-id>/mcp` for any other.

- **Claude on the web, desktop or phone:** Settings, Connectors, Add custom connector.
  Paste the address and leave the other fields empty. Claude sends you to your dashboard.
- **Claude Code:** `claude mcp add --transport http socket https://your-domain/mcp`, then
  run `/mcp` inside Claude Code and choose to authenticate.

On the page that opens, check three things before you press Allow:

1. **The app.** For Claude it says "Recognised". For anything else it says that Socket
   cannot confirm who made the app, because it cannot.
2. **Where you go after allowing.** For Claude this is `claude.ai`. For Claude Code and
   other programs on your computer it is `localhost`, with a note, because any program on
   your computer could be the one asking. Only continue if you started this yourself.
3. **The project and what the app may do.**

## What a connected app may do

- **It reads only.** It can read every table of the project and all the data in them,
  including the accounts of your app's users. It cannot change anything.
- **Writing needs two things:** the address you gave the tool ends in `?read_only=false`,
  and you choose "Read and write" on the consent page. "Read only" is selected unless you
  change it. With writing, the app can change and delete data and tables. Its
  SQL runs as `postgres`, the owner of the project's database, which is not a superuser: it cannot
  reach the server, Socket's own records or another project.
- **One project.** A connection is for the project in the address. Its token is refused at
  every other project and at the management API (`/v1`).
- **It never sees a key.** The app gets a token that works for one hour and a second one to
  renew it. Each renewal replaces both.

## Ending a connection

Open **Account, Access Tokens** in the dashboard. **Connected apps** lists every app that
is connected, the project, whether it may write, who approved it and when it was last used.
**Disconnect** stops it with its next request.

A connection also ends by itself:

- after 30 days without use;
- when the dashboard password (or the server's JWT secret) changes, which ends all of them;
- when a renewal token turns up a second time more than a minute after it was used, which
  means there is a copy of it somewhere.

## Who can approve

Whoever can sign in to the dashboard. Nobody else: the keys of a project and the token of a
person who signed in to an app built on Socket do not open the consent page, and they are
no key for the MCP address either. (The sign-in options under Authentication are for the
users of your apps. They are a different thing and give no access to the dashboard.)

## For other tools

Sign-in follows the MCP authorization specification (OAuth 2.1), so tools other than Claude
can use it too.

| | |
| --- | --- |
| Where to sign in | `GET /.well-known/oauth-protected-resource/mcp` (or `/projects/<id>/mcp`), also named in the `WWW-Authenticate` header of the `401` the MCP address answers without a key |
| Server description | `GET /.well-known/oauth-authorization-server` |
| Flow | Authorization code with PKCE. Only `S256`. Public clients only, no client secret |
| Naming the app | A Client ID Metadata Document (an HTTPS address as `client_id`), or dynamic client registration at the `registration_endpoint` |
| Return addresses | Compared letter by letter with what the app declared. For `http://localhost` and `http://127.0.0.1` the port is ignored. Plain `http://` to anywhere else is refused |
| Scopes | `database:read`, `database:write`. The `401` names the ones that fit the address |
| `resource` | The MCP address. It decides the project |
| Tokens | Access token: one hour. Refresh token: replaced on every use |
| Ending it | `revocation_endpoint` (RFC 7009), with any token of the connection |

When an app names itself by an address, Socket fetches that address once an hour. It only
fetches `https://` addresses on the standard port whose name resolves to public internet
addresses, never follows a redirect, and reads at most 64 KB. A copy of Claude's own two
descriptions ships with Socket, so a server without internet access can still sign Claude
in.

An app can register itself without a login. That gives it an ID and nothing else: a person
still has to approve it. Registrations are limited to 10 an hour per caller. Socket keeps
500 of them: one that was never approved is removed after a day, or sooner when room is
needed. An app that Socket does not recognise cannot show the name of one it does, such as
Claude: the consent page then shows the app's address, or "An app".

Besides the tables, a connection can read the project's logs, its address and its public
key. The consent page says so.

Socket ties a connection to the dashboard login that approved it. It does this with a
random number kept in a small file in Studio's own storage, not in the database, so
neither the database nor a backup of it holds anything the dashboard password could be
worked out from.

If a cache or a proxy you do not control sits in front of the server, set
`SOCKET_SIGN_IN_URL` in `.env` to the server's public address. Sign-in then uses only that
address, whatever a request says.

## Listing in Claude's directory

You do not need a directory listing to use this: adding the address as a custom connector
works today. A listing where every user has an address of their own can only be published
once Anthropic has given it the Verified label, which is a review Anthropic runs.
