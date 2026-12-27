// Short-lived database logins for `supabase db push`, `db pull` and `db diff`.
//
// The CLI asks the management API for a login instead of asking the user for the database
// password. Socket creates a role that expires after an hour and remembers which token asked,
// so that revoking the token also ends the logins made with it.

import crypto from 'node:crypto'

import { getProjectStack, getSocketProjects } from '../metadata'
import { hasOwnStack, runWithProjectStack } from '../project-stack'
import { executeQuery } from '../query'
import { assertReadOnlyAccess } from '../read-only-access'

export const LOGIN_ROLE_TTL_SECONDS = 3600

// The CLI recognises its temporary logins by this prefix and switches to "postgres" after
// connecting, so that what a migration creates belongs to postgres and not to the login.
const PREFIX = 'cli_login_'
const marker = (tokenId: number) => `socket access token ${tokenId}`

/** Ends the sessions of the named logins and removes them. Owned objects go to postgres. */
const dropRolesSql = (where: string) => `
  DO $socket$
  DECLARE login record;
  BEGIN
    FOR login IN
      SELECT r.rolname FROM pg_roles r
      WHERE r.rolname LIKE 'cli\\_login\\_%' AND (${where})
    LOOP
      BEGIN
        PERFORM pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename = login.rolname;
        EXECUTE format('REASSIGN OWNED BY %I TO postgres', login.rolname);
        EXECUTE format('DROP OWNED BY %I', login.rolname);
        EXECUTE format('DROP ROLE %I', login.rolname);
      EXCEPTION WHEN OTHERS THEN
        -- Still in use or already gone. It can no longer sign in once expired, and the
        -- next clean-up tries again.
        NULL;
      END;
    END LOOP;
  END
  $socket$;
`

/** Creates a login in the current project's database. Run inside the project's stack. */
export async function createLoginRole({
  tokenId,
  readOnly,
}: {
  tokenId: number
  readOnly: boolean
}) {
  if (readOnly) await assertReadOnlyAccess()
  const role = `${PREFIX}${crypto.randomBytes(8).toString('hex')}`
  const password = crypto.randomBytes(24).toString('hex')
  // Both are generated here from hex digits, so they are safe inside the statement
  const { error } = await executeQuery({
    query: `
      ${dropRolesSql('r.rolvaliduntil < now()')}
      CREATE ROLE ${role} LOGIN PASSWORD '${password}'
        VALID UNTIL '${new Date(Date.now() + LOGIN_ROLE_TTL_SECONDS * 1000).toISOString()}'
        IN ROLE ${readOnly ? 'pg_read_all_data' : 'postgres'};
      ${readOnly ? `ALTER ROLE ${role} SET default_transaction_read_only = on;` : ''}
      COMMENT ON ROLE ${role} IS '${marker(tokenId)}';
    `,
  })
  if (error) throw error
  return { role, password, ttl_seconds: LOGIN_ROLE_TTL_SECONDS }
}

/** Removes the logins a token created in the current project's database. */
export async function dropLoginRolesOfToken(tokenId: number) {
  const { error } = await executeQuery({
    query: dropRolesSql(
      `shobj_description(r.oid, 'pg_authid') = '${marker(Number(tokenId))}' OR r.rolvaliduntil < now()`
    ),
  })
  if (error) throw error
}

/**
 * Ends every database login a token created, in every running project. Called when the
 * token is deleted. A project that cannot be reached is skipped: its logins expire within
 * the hour anyway.
 */
export async function dropLoginRolesEverywhere(tokenId: number) {
  const projects = await getSocketProjects().catch(() => [])
  await Promise.all(
    projects
      .filter((project) => project.ref === 'default' || hasOwnStack(project))
      .filter((project) => project.status !== 'INACTIVE' && project.status !== 'PAUSING')
      .map(async (project) => {
        try {
          const stack = await getProjectStack(project.ref)
          await runWithProjectStack(stack, () => dropLoginRolesOfToken(tokenId))
        } catch (error) {
          console.warn(
            `Could not remove the database logins of a deleted token in ${project.ref}:`,
            error
          )
        }
      })
  )
}
