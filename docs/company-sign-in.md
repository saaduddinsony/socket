# Company sign-in (dashboard)

A self-hosted Socket dashboard can trust one company identity provider (Google Workspace,
Microsoft Entra, Okta, Auth0, a self-hosted Keycloak, and the like) so that people sign in with
their company account. Only an owner sets it up, and the shared username and password keep working
whatever is configured, so nobody is ever locked out by the provider.

An email domain rule grants a role (Read-only or Developer) to people whose verified address is in
that domain. Higher roles are given by invitation, never by a rule. For a provider anyone can sign
up at (Google, Microsoft across tenants) the rule must also name the organization, and the
provider's own proof of it must match, so a stranger with a look-alike address cannot claim a role.

## Setting it up

Two things are needed: one environment variable on the server, and the provider details entered by
an owner on the dashboard.

`SOCKET_COMPANY_SIGN_IN_ALLOWED_HOST` is only needed when your provider runs on a **private name
inside your network** (for example a self-hosted Keycloak at `keycloak.corp.internal`). It names
that one host so the dashboard may fetch its OpenID discovery document and signing keys; with it
empty, public providers (Okta, Google, Entra and the like) still work, and private provider names
are refused. Set it in `.env` (see `.env.example`) and restart, so it reaches the Studio container
through `docker-compose.yml`.

The rest is set by an owner, under Authentication in the dashboard settings (owners only; every
change is written to the audit log):

- the provider's **issuer** URL, **client id**, and **client secret**. The secret is stored
  encrypted and never shown again after it is saved; to change it, enter a new one.
- the **redirect (callback) address** to copy into the provider — the dashboard shows the exact
  value to register.
- the **domain rules**: for each verified email domain, the role it grants (Read-only or
  Developer). Higher roles are by invitation only.
- a **"try it"** button that runs one real sign-in round-trip and reports what came back, without
  changing who can sign in, so a misconfigured provider never locks the team out.

You can paste either the issuer or the full `/.well-known/openid-configuration` URL; the dashboard
reads the issuer from it. The issuer is stored exactly as the provider publishes it in its discovery
document, including a trailing slash where the provider uses one.

## Provider notes

- **Auth0** publishes its issuer with a trailing slash (`https://your-tenant.auth0.com/`) and stamps
  it that way into every token. Enter it as Auth0 shows it; the dashboard keeps it verbatim so the
  token's issuer matches.
- **Microsoft Entra** does not send an `email_verified` claim. Turn on the `xms_edov` optional claim
  on your app registration so the dashboard can tell a verified company address from an unverified
  one; it is read only for Microsoft's issuer. Use your own tenant's issuer
  (`https://login.microsoftonline.com/<your-tenant-id>/v2.0`), not `/common`: the tenant is the
  company boundary, and `/common` publishes a placeholder issuer that cannot be matched.
- **Okta** and some others leave the address out of the ID token when an access token is issued. The
  dashboard then reads it from the provider's userinfo endpoint, and accepts it only for the same
  person the ID token named and only as verified as userinfo itself reports.

## Administrator and owner logins

By default, company sign-in signs in only people at the Read-only or Developer level a domain rule
grants. Someone who already holds Administrator or Owner signs in with their password instead, so
taking over the provider cannot by itself open an owner's dashboard. An owner can turn on
"let company sign-in open owner and admin logins" when they want those roles to use the company
provider too. The callback is also rate-limited per address, so a flood of guessed or replayed codes
from one source is capped.

## Removed people

When an owner or administrator removes someone, that address is recorded so company sign-in will
not let them back in on their own through a domain rule. Points worth knowing:

- Removing yourself blocks your address too. That is intended: to return, you are invited again,
  which clears the block. (Signing in again with the shared username and password is unaffected.)
- The block matches the exact address, lower-cased. A spelling variant of the same address — a
  different alias, a plus-tag, a different local part — counts as a different address and is not
  blocked. Block or re-invite each address you mean.
- Accepting an invitation to an address clears its block, so an owner can always choose to bring a
  person back.
- While company sign-in is set up, the block must be recorded for a removal to go through; if it
  cannot be written, the removal fails with a message rather than quietly leaving a way back in.
  Where company sign-in was never set up, there is nothing to block and a removal is unaffected.

## Which login each provider account opens, and backups

A company login opens only for the provider account bound to it. The binding is made on the first
sign-in: the first account to sign in with a login's address takes that login, and a different
account with the same address afterwards waits for an owner to let it in or turn it away on this
page. This, the waiting list, and the blocks on removed accounts all live in Studio's keys volume —
the same place as the provider's client secret — deliberately out of SQL, so that database access on
a project cannot forge a binding or clear a block. The members themselves live in the database.

Because the two live in different places, **back up, restore and move the keys volume together with
the database.** If the database is restored onto a host whose keys volume does not carry this file,
every company login is unbound again, and the first provider account to sign in with a member's
address would take that login. When a provider is set but the file is missing, the Company sign-in
page shows a warning; restore the keys volume alongside the database, or remove and re-add each
affected member so they bind again on their next sign-in. (The same volume holds the removed-address
list, so losing it also forgets who was removed.)
