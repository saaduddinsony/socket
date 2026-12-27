---
name: connect-socket
description: Use when the user wants to connect Claude to their Socket server, when Socket's tools are missing from the conversation, or when the connection answers with an error such as 401, 403, 404 or 503. Covers Claude Code, the Claude apps on the web, desktop and phone, access tokens, and switching between read only and writing.
---

# Connect Claude to a Socket server

A Socket server belongs to the user, so there is no shared address. Two things are
needed, and both come from the user's own Socket dashboard:

1. **The MCP address of the project.** In the dashboard, open the project, choose
   **Connect**, then **MCP**. It is `https://<server>/mcp` for the first project and
   `https://<server>/projects/<ID>/mcp` for any other.
2. **An access token.** In the dashboard, open **Account**, then **Access Tokens**, and
   create one. Read only is the default level and enough to start. A token can be limited
   to chosen projects. It starts with `sbp_` and is shown once.

Never ask the user to paste the token into the conversation, and never write it into a
file of their project. They type it into the field that asks for it. If a token does show
up in the conversation, do not repeat it, and suggest deleting it in the dashboard and
creating a new one.

## In Claude Code

The plugin asks for both values when it is switched on, and keeps the token in Claude
Code's credential store. To enter or change them later, run `/plugin`, choose this plugin
and open its options. `/mcp` shows whether the `socket` server is connected.

One plugin connects one project. For a second project, the user adds its address by hand
(the token is typed by the user, not by you):

```bash
claude mcp add --transport http socket-shop "https://<server>/projects/<ID>/mcp" \
  --header "Authorization: Bearer <access token>"
```

## In the Claude apps (web, desktop, phone)

The Claude apps do not ask for a plugin's settings, so there the plugin brings the
skills and the user adds the server once as a custom connector. A connector added on the
web is also there in the desktop and phone apps.

Build this link with the user's MCP address, percent-encoded, and give it to them:

```text
https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Socket&connectorUrl=<encoded MCP address>
```

In the dialog that opens they check the address, choose **API key** as the way to sign
in, and enter the access token. Where the dialog asks which header to send it in, either
of these works: `Authorization` with the `Bearer` prefix, or `x-api-key` with the token
alone. If the dialog has no **API key** choice, they add a request header named
`Authorization` with the value `Bearer <access token>`.

Claude's servers make the connection, so the Socket server must be reachable from the
internet over HTTPS on port 443. A server on a home network or behind a VPN works with
Claude Code on the same network, but not with the Claude apps.

On a Team or Enterprise plan an Owner adds the connector for the organization, and
everyone then shares that one token. Suggest a read-only token limited to the projects
the team works on.

## Read only, or allowed to write

The server only reads unless both are true: the address ends in `?read_only=false`, and
the token's level is "read and write" or "full access". Keep the read-only address as
the everyday one. When the user asks for a change to the database, say what will change
and let them decide to switch.

## When it does not connect

| Answer | Meaning | What to do |
| --- | --- | --- |
| 401 | No token, a wrong one, or one that was deleted | Create a new token and enter it again |
| 403 with "read only" | The address asks to write, the token may not | Remove `?read_only=false`, or use a token that may write |
| 403 otherwise | The token may not read this project's database | Use a token with at least the read-only level |
| 404 on `/projects/<ID>/mcp` | Wrong project ID, a token limited to other projects, or a Socket version from before projects had their own MCP address | Check the ID in the dashboard and the token's projects, then update Socket |
| 503 | The project is paused | Resume it in the dashboard |
| No answer at all | The server cannot be reached from where Claude runs | Check the address, HTTPS and the firewall |

To check the address without Claude, the user can run this in a terminal. `401` means the
server is there and wants a token:

```bash
curl -s -o /dev/null -w "%{http_code}\n" -X POST "https://<server>/mcp"
```
