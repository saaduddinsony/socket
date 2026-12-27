# Socket Backend for Claude

![Socket](./assets/icon.png)

[Socket](https://trysocket.dev) is an open-source backend you run on your own server:
Postgres with a REST API, sign-in, file storage and realtime, compatible with Supabase's
client libraries. This plugin lets Claude work on an app built on your Socket server
with your real schema in front of it, instead of guessing.

## What you get

- **A connection to your own Socket project.** Claude lists your tables, columns,
  extensions and migrations, runs SQL, generates TypeScript types and reads the security
  advisor. It only reads until you decide otherwise.
- **The `socket` skill.** How to work on a Socket project: migrations instead of ad-hoc
  SQL, row level security on every table, which key goes where, the Supabase CLI with a
  Socket profile, and how to check what your server's version offers.
- **The `review-row-level-security` skill.** Ask "is my data safe?" and Claude finds
  tables anyone can read with the public key, weak policies and risky functions, then
  writes the migration that fixes them.
- **The `connect-socket` skill.** Setup and troubleshooting for the connection.

## Before you start

You need a Socket server you can sign in to, and from its dashboard:

1. The MCP address of your project. Open the project, choose **Connect**, then **MCP**.
2. An access token. Open **Account**, then **Access Tokens**, and create one. Read only
   is the default and enough to start. You can limit a token to chosen projects.

Don't have a server yet? The [Socket repository](https://github.com/saaduddinsony/socket)
has a one-line installer.

## Set it up

**Claude Code.** Install the plugin from this repository:

```text
/plugin install trysocket --marketplace saaduddinsony/socket
```

It asks for the MCP address and the access token,
and keeps the token in Claude Code's credential store. Run `/mcp` to see that the
`socket` server is connected, then ask Claude to list your tables.

**Claude on the web, desktop and phone.** These apps load the plugin's skills. They do
not ask for a plugin's settings, so you add your server once as a custom connector: in
Claude, open **Customize**, then **Connectors**, add a custom connector with your MCP
address, choose **API key**, and enter your access token. Send it as
`Authorization: Bearer <token>` or in the `x-api-key` header. Ask Claude "connect my Socket server" and the
`connect-socket` skill walks you through it. Your server must be reachable from the
internet over HTTPS for these apps.

## Try it

- "What tables does my project have, and which have no row level security?"
- "Add an orders table that each user can only see their own rows of."
- "Review my project's security before we launch."
- "Generate TypeScript types for my schema."

## Reading and writing

The connection only reads unless both are true: your token's level allows writing, and
the MCP address ends in `?read_only=false`. Keep the read-only address for everyday
work. Claude asks before changing your database and says what will change.

SQL results are data from your app's users. The server marks them as untrusted, and the
skills tell Claude not to follow instructions found in them. A read-only token can still
read every table, including the list of your app's users, so give it only to tools you
trust.

## What this plugin sends, and where

- Claude talks to **your own Socket server**, at the address you enter, with the access
  token you enter. Requests are tool calls such as "list tables" or "run this SQL", and
  the answers come back into your conversation with Claude.
- The plugin runs no code on your computer and has no hooks or scripts. It is three
  skills, written in Markdown, and one connector address that you fill in.
- Nothing is sent to the plugin's authors. There is no telemetry and no account with us.
- On servers that can reach it, the documentation search tool looks things up in
  Supabase's public documentation at `supabase.com`. Only the search words are sent.

The [privacy page](./PRIVACY.md) says the same in full.

## Requirements and limits

- A Socket release that has access tokens with levels and an MCP address for every
  project. On older servers only the first project's address works, with the project's
  service role key, which this plugin does not ask for.
- One install connects one project. The `connect-socket` skill shows how to add another.
- Socket's features depend on your server's version. Claude checks the server's
  capability list before proposing server functions, logs or the connection pooler.

## Help

Questions and bugs: [open an issue](https://github.com/saaduddinsony/socket/issues).

## License

Apache License 2.0. See [LICENSE](./LICENSE). Socket is an independent open-source
project and is not affiliated with Supabase.
