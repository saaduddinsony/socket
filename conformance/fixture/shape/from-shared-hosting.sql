create schema if not exists conf_shape;

grant usage on schema conf_shape to anon, authenticated, service_role;

set check_function_bodies = off;

create function conf_shape.f_definer() returns bigint language sql stable security definer set search_path = '' as 'select count(*) from conf_shape.closed';

create function conf_shape.f_invoker() returns bigint language sql stable set search_path = '' as 'select count(*) from conf_shape.closed';

create function conf_shape.f_shut() returns bigint language sql stable security definer set search_path = '' as 'select count(*) from conf_shape.closed';
revoke execute on function conf_shape.f_shut() from public, anon, authenticated;

create table conf_shape.closed (
  id integer not null,
  secret text,
  constraint closed_pkey primary key (id)
);

create table conf_shape.cols (
  id integer not null,
  seen text,
  hidden text,
  constraint cols_pkey primary key (id)
);

create table conf_shape.forced (
  id integer not null,
  constraint forced_pkey primary key (id)
);

create table conf_shape.open_one (
  id integer not null,
  constraint open_one_pkey primary key (id)
);

create view conf_shape.v_plain with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_true with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_on with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_one with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_bare with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_off with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_barrier with (security_invoker = true) as select id from conf_shape.closed;

create view conf_shape.v_check with (security_invoker = true) as select id from conf_shape.closed where id < 100;

create view conf_shape.v_over with (security_invoker = true) as select id from conf_shape.v_true;

create view conf_shape.v_over_inv with (security_invoker = true) as select id from conf_shape.v_plain;

create materialized view conf_shape.m_all as select id from conf_shape.closed;

alter table conf_shape.closed enable row level security;

revoke all on conf_shape.closed from anon, authenticated;

grant all on conf_shape.closed to service_role;

grant select, insert, update, delete on conf_shape.closed to anon;

grant select, insert, update, delete on conf_shape.closed to authenticated;

alter table conf_shape.cols enable row level security;

revoke all on conf_shape.cols from anon, authenticated;

grant all on conf_shape.cols to service_role;

grant select, insert, update, delete on conf_shape.cols to authenticated;

grant select (id, seen) on conf_shape.cols to anon;

alter table conf_shape.forced enable row level security;

revoke all on conf_shape.forced from anon, authenticated;

grant all on conf_shape.forced to service_role;

grant select, insert, update, delete on conf_shape.forced to anon;

grant select, insert, update, delete on conf_shape.forced to authenticated;

revoke all on conf_shape.m_all from anon, authenticated;

grant all on conf_shape.m_all to service_role;

-- It shows every row to everybody who may read it, and here it did not. Say who may: grant select on ... to ...

alter table conf_shape.open_one enable row level security;

revoke all on conf_shape.open_one from anon, authenticated;

grant all on conf_shape.open_one to service_role;

grant select, insert, update, delete on conf_shape.open_one to anon;

grant select, insert, update, delete on conf_shape.open_one to authenticated;

revoke all on conf_shape.v_bare from anon, authenticated;

grant all on conf_shape.v_bare to service_role;

grant select on conf_shape.v_bare to anon;

grant select on conf_shape.v_bare to authenticated;

revoke all on conf_shape.v_barrier from anon, authenticated;

grant all on conf_shape.v_barrier to service_role;

grant select on conf_shape.v_barrier to anon;

grant select on conf_shape.v_barrier to authenticated;

revoke all on conf_shape.v_check from anon, authenticated;

grant all on conf_shape.v_check to service_role;

grant select on conf_shape.v_check to anon;

grant select on conf_shape.v_check to authenticated;

revoke all on conf_shape.v_off from anon, authenticated;

grant all on conf_shape.v_off to service_role;

grant select on conf_shape.v_off to anon;

grant select on conf_shape.v_off to authenticated;

revoke all on conf_shape.v_on from anon, authenticated;

grant all on conf_shape.v_on to service_role;

grant select on conf_shape.v_on to anon;

grant select on conf_shape.v_on to authenticated;

revoke all on conf_shape.v_one from anon, authenticated;

grant all on conf_shape.v_one to service_role;

grant select on conf_shape.v_one to anon;

grant select on conf_shape.v_one to authenticated;

revoke all on conf_shape.v_over from anon, authenticated;

grant all on conf_shape.v_over to service_role;

grant select on conf_shape.v_over to anon;

grant select on conf_shape.v_over to authenticated;

revoke all on conf_shape.v_over_inv from anon, authenticated;

grant all on conf_shape.v_over_inv to service_role;

grant select on conf_shape.v_over_inv to anon;

grant select on conf_shape.v_over_inv to authenticated;

revoke all on conf_shape.v_plain from anon, authenticated;

grant all on conf_shape.v_plain to service_role;

grant select on conf_shape.v_plain to anon;

grant select on conf_shape.v_plain to authenticated;

revoke all on conf_shape.v_true from anon, authenticated;

grant all on conf_shape.v_true to service_role;

grant select on conf_shape.v_true to anon;

grant select on conf_shape.v_true to authenticated;

create policy first on conf_shape.closed
  as permissive for select to authenticated
  using (id = 1);

create policy "all" on conf_shape.cols
  as permissive for select to public
  using (true);
alter default privileges in schema "conf_shape" revoke all on tables from anon, authenticated;
alter default privileges in schema "conf_shape" revoke execute on functions from public, anon, authenticated;
alter default privileges in schema "conf_shape" grant select, insert, update, delete on tables to authenticated;
