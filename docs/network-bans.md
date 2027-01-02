# Network bans

An administrator or owner can ban an IP address or range from a project's public API. The ban is
enforced at the gateway, which turns the address away before it reaches the project's services.

## What a ban covers

A ban covers the project's own public API — REST, auth, storage, functions and Realtime — on every
address the project answers at, including its read-replica copies, and the first (default) project
as much as any other.

A ban never covers:

- the dashboard,
- `/mcp`,
- the management API.

This is deliberate and does not change: a mistaken ban can always be undone from the dashboard,
and tools that manage the server keep working.

## The real client address

The gateway decides by the real client address. Behind a proxy (Dokploy, Coolify, or your own) the
real address is in `X-Forwarded-For`, which the gateway trusts only from the proxy addresses in
`SOCKET_TRUSTED_IPS` (the private ranges by default). A forged `X-Forwarded-For` from somewhere
else is not believed, so an outsider cannot use it to slip past a ban or to get someone else
banned. Behind Cloudflare, set `SOCKET_TRUSTED_IPS` to Cloudflare's ranges and `SOCKET_REAL_IP_HEADER`
to `CF-Connecting-IP`.

An IPv4 ban also covers the address in its IPv4-mapped IPv6 form (`::ffff:a.b.c.d`), which is how an
IPv4 client appears on a dual-stack listener.

## What cannot be banned

The validator refuses a range that would wall the gateway off from its own services: loopback,
private and inner ranges, and the proxy addresses in `SOCKET_TRUSTED_IPS`. It also refuses banning
every address. A range that includes the address you are connecting from is allowed but flagged.

## The CLI and the management API

The Supabase CLI reads and removes bans through the management API
(`POST /v1/projects/{ref}/network-bans/retrieve`, `DELETE /v1/projects/{ref}/network-bans`). Adding
a ban is done from the dashboard, under Settings > General. Every ban and unban is recorded in the activity log.
