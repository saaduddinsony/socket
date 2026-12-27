/**
 * What third-party auth keeps in a project's own database. Every statement can run again.
 *
 * - `third_party_issuers`: the providers whose sign-in tokens the project accepts, with
 *   their public keys.
 * - `apply_keys()`: gives the data API the project's own keys plus those public keys, or its
 *   plain start-up settings again when no provider is left. The keys come as a
 *   parameter, so it is in no statement that the database writes down. The data API reads
 *   it from its role's settings, which every login can read: read-only SQL is off for a
 *   project with providers, see read-only-access.ts.
 * - `check_request()`: runs before every data API request. A token signed with the
 *   project's own secret, or with a key pair of the project, passes untouched. Any other token
 *   must name a listed provider, and is then treated as a signed-in user whatever role it asks
 *   for.
 *
 * A token of the project's own key pair (signing/pairs.ts) is known by the name of the key,
 * from `own_key_names`. So no provider may have a key that such a token could be checked with:
 * `apply_keys()` leaves out a provider's key with one of these names, and gives a name to a key
 * that has none, because that one could be tried for every token.
 */
export const THIRD_PARTY_AUTH_SETUP = /* SQL */ `
create schema if not exists _socket_auth;

create table if not exists _socket_auth.third_party_issuers (
  id uuid primary key default gen_random_uuid(),
  type text not null,
  issuer text not null unique,
  jwks_url text not null,
  jwks jsonb not null,
  resolved_at timestamptz not null default now(),
  inserted_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists _socket_auth.own_key_names (name text primary key);

revoke all on schema _socket_auth from public;
revoke all on all tables in schema _socket_auth from public, anon, authenticated;
grant usage on schema _socket_auth to anon, authenticated, service_role;
grant select (issuer) on _socket_auth.third_party_issuers to anon, authenticated, service_role;
grant select on _socket_auth.own_key_names to anon, authenticated, service_role;

create or replace function _socket_auth.check_request() returns void
language plpgsql
set search_path = ''
as $fn$
declare
  bearer text := current_setting('request.headers', true)::json ->> 'authorization';
  head text;
  header jsonb;
  claims jsonb;
begin
  if bearer is null or bearer !~* '^bearer +[A-Za-z0-9_-]+\\.' then
    return;
  end if;
  head := translate(split_part(regexp_replace(bearer, '^bearer +', '', 'i'), '.', 1), '-_', '+/');
  head := rpad(head, (length(head) + 3) / 4 * 4, '=');
  header := convert_from(decode(head, 'base64'), 'utf8')::jsonb;
  if header ->> 'alg' = 'HS256' or exists (
    select 1 from _socket_auth.own_key_names where name = header ->> 'kid'
  ) then
    return;
  end if;

  claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  if claims ->> 'iss' is null or not exists (
    select 1 from _socket_auth.third_party_issuers where issuer = claims ->> 'iss'
  ) then
    raise sqlstate 'PGRST' using
      message = '{"code":"SOCKET_ISSUER","message":"This sign-in token comes from a provider that this project does not accept","details":null,"hint":null}',
      detail = '{"status":401,"headers":{}}';
  end if;

  set local role authenticated;
  perform set_config('request.jwt.claims', (claims || '{"role":"authenticated"}')::text, true);
end
$fn$;

revoke all on function _socket_auth.check_request() from public;
grant execute on function _socket_auth.check_request() to anon, authenticated, service_role;

create or replace function _socket_auth.apply_keys(own_keys jsonb) returns boolean
language plpgsql
security definer
set search_path = ''
as $fn$
declare
  own_names text[];
  provider_keys jsonb;
  wanted text;
  current_keys text;
  current_check text;
begin
  select coalesce(array_agg(key ->> 'kid'), '{}') into own_names
  from jsonb_array_elements(coalesce(own_keys, '[]')) as key
  where key ->> 'kty' = 'EC' and key ->> 'kid' <> '';

  select jsonb_agg(
    case
      when own_names = '{}' or coalesce(item.key ->> 'kid', '') <> '' then item.key
      else item.key || jsonb_build_object('kid', 'provider-' || issuer.id || '-' || item.number)
    end
  ) into provider_keys
  from _socket_auth.third_party_issuers issuer,
    jsonb_array_elements(issuer.jwks -> 'keys') with ordinality as item (key, number)
  where not coalesce(item.key ->> 'kid', '') = any (own_names);

  select
    max(substring(setting from '^pgrst\\.jwt_secret=(.*)$')),
    max(substring(setting from '^pgrst\\.db_pre_request=(.*)$'))
  into current_keys, current_check
  from pg_catalog.pg_db_role_setting s
  join pg_catalog.pg_roles r on r.oid = s.setrole and r.rolname = 'authenticator',
  unnest(s.setconfig) as setting
  where s.setdatabase = 0;

  if provider_keys is null then
    if current_keys is null and current_check is null then
      return false;
    end if;
    alter role authenticator reset pgrst.jwt_secret;
    alter role authenticator reset pgrst.db_pre_request;
    notify pgrst, 'reload config';
    return true;
  end if;

  if own_keys is null or jsonb_array_length(own_keys) = 0 then
    raise exception 'The project''s own sign-in secret is missing, so provider keys cannot be added next to it';
  end if;

  wanted := jsonb_build_object('keys', own_keys || provider_keys)::text;

  delete from _socket_auth.own_key_names where name <> all (own_names);
  insert into _socket_auth.own_key_names select unnest(own_names) on conflict do nothing;

  if current_keys is not distinct from wanted
    and current_check is not distinct from '_socket_auth.check_request' then
    return false;
  end if;
  execute format('alter role authenticator set pgrst.jwt_secret = %L', wanted);
  alter role authenticator set pgrst.db_pre_request = '_socket_auth.check_request';
  notify pgrst, 'reload config';
  return true;
end
$fn$;

revoke all on function _socket_auth.apply_keys(jsonb) from public, anon, authenticated, service_role;

create or replace function _socket_auth.apply(secret text) returns boolean
language sql
security definer
set search_path = ''
as $fn$
  select _socket_auth.apply_keys(
    case when secret <> '' then jsonb_build_array(
      jsonb_build_object(
        'kty', 'oct',
        'alg', 'HS256',
        'k', rtrim(translate(replace(encode(convert_to(secret, 'utf8'), 'base64'), E'\\n', ''), '+/', '-_'), '=')
      )
    ) end
  )
$fn$;

revoke all on function _socket_auth.apply(text) from public, anon, authenticated, service_role;
`
