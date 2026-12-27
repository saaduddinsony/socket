# Privacy: Socket Backend plugin for Claude

This page describes what the Socket Backend plugin for Claude does with data. It covers
the plugin only. Your Socket server is yours: what it stores and who can reach it is
decided by whoever runs it.

## What the plugin is

Three skills written in Markdown and one connector entry whose address you fill in. It
contains no program, hook or script, and it does not run anything on your computer.

## What data moves, and where

- **Between Claude and your Socket server.** When you connect a project, Claude sends
  tool calls to the address you entered, with the access token you entered. Tool calls
  can read your database's structure and rows, and can change them if you allowed
  writing. The answers return to your conversation with Claude.
- **To Supabase's public documentation.** The connector's documentation search tool,
  where your server offers it, sends the search words to `supabase.com`. It sends
  nothing from your database.
- **To the plugin's authors: nothing.** The plugin has no telemetry, no analytics and no
  account. We do not receive your address, your token, your prompts or your data.

## Where your settings are kept

- In Claude Code, the address is saved in your Claude Code settings and the access token
  in Claude Code's credential store, on your computer.
- In the Claude apps, a custom connector's address and token are stored by Anthropic for
  your account.

## Anthropic

Your conversations with Claude, including what the connector returns into them, are
handled by Anthropic under the terms and privacy policy of your Claude plan.

## How to stop

Remove the plugin or the connector in Claude, and delete the access token in your Socket
dashboard under Account, Access Tokens. A deleted token stops working at once.

## Contact

Open an issue at https://github.com/saaduddinsony/socket/issues. Please do not put
secrets or personal data in an issue.
