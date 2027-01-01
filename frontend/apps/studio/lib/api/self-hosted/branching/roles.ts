// The roles a project's own objects name: as their owner, in a grant or in a rule. A branch is a
// server of its own and starts with Socket's roles only, so it needs the others before its tables
// arrive. Like the roles of a restored backup they can't sign in, and keep no password.

const literal = (value: string) => `'${value.replace(/'/g, "''")}'`

export type NamedRole = { name: string; inherit: boolean; owns: boolean; creates: boolean }

export const NAMED_ROLES_SQL = `
  select r.rolname::text as name, r.rolinherit as inherit, bool_or(d.deptype = 'o') as owns,
    has_schema_privilege(r.oid, 'public', 'create') as creates
  from pg_catalog.pg_shdepend d
  join pg_catalog.pg_roles r on r.oid = d.refobjid
  where d.refclassid = 'pg_catalog.pg_authid'::regclass
    and d.dbid = (select oid from pg_catalog.pg_database where datname = current_database())
    and r.rolname !~ '^(pg_|cli_login_)'
  group by r.oid, 1, 2
  order by 1`

/** SQL that makes the ones a database lacks. The owner of the project can use those that own something. */
export const missingRolesSql = (roles: NamedRole[]) =>
  roles.length === 0
    ? ''
    : `do $socket$ declare missing record; begin
  for missing in
    select * from (values ${roles.map((role) => `(${literal(role.name)}, ${role.inherit}, ${role.owns}, ${role.creates})`).join(', ')}) v (name, inherit, owns, creates)
    where not exists (select from pg_catalog.pg_roles where rolname = v.name)
  loop
    execute format('create role %I nologin %s', missing.name, case when missing.inherit then 'inherit' else 'noinherit' end);
    if missing.owns then
      execute format('grant %I to postgres%s', missing.name,
        case when current_setting('server_version_num')::int >= 160000 then ' with inherit true, set true' end);
    end if;
    -- A table can only go to a role that may make one there, and a dump says so at its end
    if missing.creates and has_schema_privilege('public', 'create with grant option') then
      execute format('grant create on schema public to %I', missing.name);
    end if;
  end loop;
end $socket$;`
