# Replacing a signing secret

Every project has a secret that signs the tokens of its users and its first two API keys, `anon`
and `service_role`. Whoever has it, or the `service_role` key, can read and change everything in
the project. Replace it when it may have been seen by someone who should not have it.

**Settings > JWT Keys**, for owners and administrators. It is not there yet for a project on a
joined server: the page says so, and its keys stay as they are.

Users, sessions, files and passwords stay. Keys that start with `sb_` go on working, because they
are not made with the secret.

## Three steps

| Step | New tokens are signed with | What works | Who notices |
|---|---|---|---|
| 1. Prepare new keys | the old secret | old and new keys | nobody |
| 2. Sign with the new secret | the new secret | old and new keys | nobody |
| 3. End the old keys | the new secret | new keys only | whatever still uses the old ones |

After step 1, press **Show keys** and put the new keys into your apps and servers. After step 2 the
page shows when something last came with an old key, and which functions, triggers and scheduled
jobs of your database hold one. Socket does not change your SQL. Take step 3 when nothing is left.

The services of the project start again at each step, a few seconds each.

**Undo** goes one step back at any time. After step 3 the old keys can be accepted again for 7
days. After that they are erased.

## When the secret got out

**Replace at once** takes all three steps in one go. Then:

- Apps and servers with the old `anon` or `service_role` key stop until they have the new one.
- People who are signed in are refused until their app renews the session. The Supabase client
  libraries do that by themselves, within the hour or when the app is opened again.
- Links to private files stop working if they were made before links had a key of their own.
  Step 1 gives them one, so links made from then on survive.

## What to know

- **`.env` does not change.** It keeps the secret the server was installed with, and the
  dashboard's keys win over it, also after an update or a redeploy. If you run your own tools with
  the keys from `.env`, give them the new ones.
- **Going back to an older version of Socket** is safe until step 3. An older version does not
  know about replaced secrets: the first project would start with the one in `.env` again. Put the
  new secret and keys into `.env` before you go back.
- **Backups**: a restore on the same server never brings an ended key back. On another server the
  keys come with the backup, if that server can open it. A restore of a backup from before step 1
  takes the links' own key away again: links made since then stop working.
- **Your own servers that check tokens** with the secret (instead of asking Auth) need the new one
  before step 2. A token names the key that signed it in the `kid` of its header; tokens from
  before the first replacement have none.
- **SQL that signs tokens** with `current_setting('app.settings.jwt_secret')` gets the secret in
  use through the API.
- **Read copies and other projects**: read copies follow their project. Projects of the older kind
  that share the first project's database share its keys too.
- After a restart in the middle of a replacement, Realtime of the first project can refuse new
  connections with the new keys for up to a minute.

## How it is kept

The keys are sealed with a key of the server in `signing.json`, next to the backups, with a copy in
Socket's own database for the backups. Each step is in the audit log, without the keys.

## Sign-in tokens (a key pair)

By default a project signs the tokens of its users with its secret, which only the project's own
services hold. Switch on **sign-in tokens** and the project also signs them with a public and
private key pair (ES256). Another server can then check a user's token with the public address,
without any secret of yours, and apps that use your project as their login receive the ID tokens of
OpenID Connect. The `anon` and `service_role` keys go on being signed with the secret.

**Settings > JWT Keys > Sign-in tokens**, for owners and administrators.

| Action | What signs the tokens of users | What is accepted |
|---|---|---|
| On | the key pair | the key pair and the secret |
| Off | the secret again | the secret, and the key pair for 7 days |
| End | the secret | the secret only |

Pressed **On** the first time, every service of the project first learns the public key, and only
then does Auth sign with it, so no one is signed out. Pressed again, it starts a new pair and keeps
the old one accepted for 7 days, the longest a sign-in token lives. **Off** returns to the secret,
and the public key stays accepted for 7 days so tokens already out keep working. **End** stops the
earlier pairs at once; use it if a private key may have got out, and people with such a token sign
in again. **Undo** goes one step back, as for the secret.

The public key is at **`/auth/v1/.well-known/jwks.json`**. Hand that address to another server; it
needs nothing else. A project that never switches this on is unchanged.
