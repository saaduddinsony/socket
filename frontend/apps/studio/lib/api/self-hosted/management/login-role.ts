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

/** Who asks for SQL that only reads: an access token, an app somebody signed in to, or a key */
export type Caller = { token: number } | { app: number | string } | 'key'

export const callerMarker = (caller: Caller) => {
  if (caller === 'key') return 'socket key'
  return 'token' in caller ? marker(Number(caller.token)) : `socket app ${Number(caller.app)}`
}

// Supabase's Postgres loads a library into every session that lets a login add extensions and
// more, whatever its rights are. A login that only reads goes without it. Only a superuser can
// set this for a login, and the login cannot take it back. The value has to name a library, and
// this one is part of the server already.
const ONLY_READS = (role: string) => `
      ALTER ROLE ${role} SET default_transaction_read_only = on;
      ALTER ROLE ${role} SET session_preload_libraries = 'plpgsql';`

const newLogin = () => ({
  // Both are made of hex digits, so they are safe inside a statement
  role: `${PREFIX}${crypto.randomBytes(8).toString('hex')}`,
  password: crypto.randomBytes(24).toString('hex'),
})
const inAnHour = () => new Date(Date.now() + LOGIN_ROLE_TTL_SECONDS * 1000).toISOString()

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
  const { role, password } = newLogin()
  const { error } = await executeQuery({
    query: `
      ${dropRolesSql('r.rolvaliduntil < now()')}
      CREATE ROLE ${role} LOGIN PASSWORD '${password}'
        VALID UNTIL '${inAnHour()}'
        IN ROLE ${readOnly ? 'pg_read_all_data' : 'postgres'};
      ${readOnly ? ONLY_READS(role) : ''}
      COMMENT ON ROLE ${role} IS '${marker(tokenId)}';
    `,
  })
  if (error) throw error
  return { role, password, ttl_seconds: LOGIN_ROLE_TTL_SECONDS }
}

/**
 * The same kind of login for Socket itself, to run the SQL of a caller that may only read.
 * It sees what `supabase_read_only_user` sees. Nobody is told its password.
 */
export async function createReader(caller: Caller) {
  const { role, password } = newLogin()
  const { error } = await executeQuery({
    query: `
      ${dropRolesSql('r.rolvaliduntil < now()')}
      CREATE ROLE ${role} LOGIN BYPASSRLS PASSWORD '${password}' VALID UNTIL '${inAnHour()}';
      ${ONLY_READS(role)}
      COMMENT ON ROLE ${role} IS '${callerMarker(caller)}';
      DO $socket$
      DECLARE belongs record;
      BEGIN
        FOR belongs IN
          SELECT m.roleid::regrole AS name FROM pg_catalog.pg_auth_members m
          WHERE m.member = 'supabase_read_only_user'::regrole
        LOOP
          EXECUTE format('GRANT %s TO ${role}', belongs.name);
        END LOOP;
      END
      $socket$;
    `,
  })
  if (error) throw error
  return { role, password }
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
