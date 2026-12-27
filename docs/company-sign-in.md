# Company sign-in (dashboard)

A self-hosted Socket dashboard can trust one company identity provider (Google Workspace,
Microsoft Entra, Okta, Auth0, a self-hosted Keycloak, and the like) so that people sign in with
their company account. Only an owner sets it up, and the shared username and password keep working
whatever is configured, so nobody is ever locked out by the provider.

An email domain rule grants a role (Read-only or Developer) to people whose verified address is in
that domain. Higher roles are given by invitation, never by a rule. For a provider anyone can sign
up at (Google, Microsoft across tenants) the rule must also name the organization, and the
provider's own proof of it must match, so a stranger with a look-alike address cannot claim a role.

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
