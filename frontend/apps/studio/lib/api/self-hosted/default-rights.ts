// Default privileges and a loaded dump.
//
// A pg_dump states who may use each object as a set of changes from a database that grants nobody
// anything: it REVOKEs from PUBLIC and GRANTs back only the roles the source chose. Socket keeps
// default privileges on the API schemas (public and the owner's own), which grant anon and
// authenticated every new object as it is created. These helpers snapshot the loader's default
// privileges, take them away while the dump loads, so a new object carries only the grants the dump
// states, and put them back at the end, all inside the one restore transaction. The owner and
// service_role keep their own default grants throughout.

// Snapshot, into a transaction-scoped temp table, the default privileges that apply when the loading
// role (current_user) creates an object: every schema where it has them, or only `schemas` when
// given. `defaclrole = current_user` is exactly what governs the auto-grant on a newly created
// object, so this is the set that has to be suspended.
export const snapshotDefaultRights = (schemas?: string[]) =>
  `create temporary table socket_import_rights on commit drop as
  select n.nspname as schema, d.defaclobjtype as kind, rights.grantee, rights.privilege_type as privilege
  from pg_default_acl d
  join pg_namespace n on n.oid = d.defaclnamespace
  cross join lateral aclexplode(d.defaclacl) as rights
  where d.defaclrole = current_user::regrole${
    schemas && schemas.length > 0
      ? ` and n.nspname in (${schemas.map((s) => `'${s.replace(/'/g, "''")}'`).join(', ')})`
      : ''
  };`

// The ALTER DEFAULT PRIVILEGES statements that reproduce current_user's default privileges that are
// not tied to a schema, as the difference from the built-in default for each object kind. pg_dump
// with --schema leaves these out (they belong to no schema), so a branch reads them from the parent
// and applies them, to carry across a schema-less change such as REVOKE EXECUTE ON FUNCTIONS FROM
// PUBLIC. Returns one row per statement, column `stmt`; a database at the built-in default returns
// none. Run as the owner, on the source to read and on the target to apply.
export const SCHEMALESS_DEFAULT_RIGHTS_SQL = `with kinds(k, word) as (
    values ('r'::"char", 'TABLES'), ('S', 'SEQUENCES'), ('f', 'FUNCTIONS'), ('T', 'TYPES'), ('n', 'SCHEMAS')
  ),
  present as (
    select distinct d.defaclobjtype as k from pg_default_acl d
    where d.defaclnamespace = 0 and d.defaclrole = current_user::regrole
  ),
  stored as (
    select d.defaclobjtype as k, r.grantee, r.privilege_type as priv
    from pg_default_acl d cross join lateral aclexplode(d.defaclacl) r
    where d.defaclnamespace = 0 and d.defaclrole = current_user::regrole
  ),
  def as (
    -- acldefault's letter for a sequence is 's'; pg_default_acl's is 'S' (which acldefault reads as a
    -- foreign server), so map it, as pg_dump does, or the sequence default would be the wrong one.
    select p.k, r.grantee, r.privilege_type as priv
    from present p
    cross join lateral aclexplode(acldefault(case p.k when 'S' then 's' else p.k end, current_user::regrole)) r
  ),
  to_grant as (select k, grantee, priv from stored except select k, grantee, priv from def),
  to_revoke as (select k, grantee, priv from def except select k, grantee, priv from stored)
  select stmt from (
    select 1 as ord, format('alter default privileges revoke %s on %s from %s;', priv,
      (select word from kinds where k = x.k),
      case when grantee = 0 then 'public' else grantee::regrole::text end) as stmt
    from to_revoke x
    union all
    select 2 as ord, format('alter default privileges grant %s on %s to %s;', priv,
      (select word from kinds where k = x.k),
      case when grantee = 0 then 'public' else grantee::regrole::text end) as stmt
    from to_grant x
  ) s order by ord;`

const RIGHTS_KIND = `case item.kind when 'r' then 'tables' when 'S' then 'sequences' when 'f' then 'functions' when 'T' then 'types' end`
const RIGHTS_ROLE = `case item.grantee when 0 then 'public' else item.grantee::regrole::text end`

// Take the snapshotted default privileges away for every role but the loader itself and service_role,
// so a new object the dump creates carries only the grants the dump states, not Socket's defaults.
export const DEFAULT_RIGHTS_OFF = `do $rights$
declare item record;
begin
  for item in select distinct kind, schema, grantee from pg_temp.socket_import_rights
    where kind in ('r', 'S', 'f', 'T') and not (grantee <> 0 and grantee::regrole::text in (current_user, 'service_role'))
  loop
    execute format('alter default privileges in schema %I revoke all on %s from %s', item.schema, ${RIGHTS_KIND}, ${RIGHTS_ROLE});
  end loop;
end $rights$;`

// Put the snapshotted default privileges back, so objects made after the load get Socket's usual
// rights again. `skipSchemasWithCurrentAcl` leaves a schema alone when the dump itself set default
// privileges for the loader there (the dump's wishes come first); the bundle importer's replace mode
// uses it. A plain restore has no such case and restores every row.
export const restoreDefaultRights = (skipSchemasWithCurrentAcl = false) => `do $rights$
declare item record;
begin
  for item in select * from pg_temp.socket_import_rights old where kind in ('r', 'S', 'f', 'T')${
    skipSchemasWithCurrentAcl
      ? `
    and not exists (select 1 from pg_default_acl d join pg_namespace n on n.oid = d.defaclnamespace
      where n.nspname = old.schema and d.defaclrole = current_user::regrole)`
      : ''
  } loop
    execute format('alter default privileges in schema %I grant %s on %s to %s', item.schema, item.privilege, ${RIGHTS_KIND}, ${RIGHTS_ROLE});
  end loop;
end $rights$;`
