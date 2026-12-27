-- One of everything an app can keep in a Socket database, for the test that moves a project
-- from Postgres 15 to 17. Run as `postgres`, the login apps and the SQL editor have.
\set ON_ERROR_STOP on
create schema shop;
create extension if not exists citext with schema extensions;
create extension if not exists hstore with schema extensions;
create extension if not exists ltree with schema extensions;
create extension if not exists pg_trgm with schema extensions;
create extension if not exists btree_gist with schema extensions;
create extension if not exists postgis with schema extensions;
create extension if not exists pg_cron;
create extension if not exists pgmq;
create extension if not exists vector with schema extensions;

create type shop.state as enum ('new', 'paid', 'sent');
create domain shop.email as extensions.citext check (value ~ '@');
create type shop.address as (street text, city text);

create table shop.customers (
  id bigint generated always as identity (start with 1000) primary key,
  email shop.email unique,
  name text not null,
  home shop.address,
  tags text[] default '{}',
  extra jsonb default '{}',
  settings extensions.hstore,
  place extensions.geography(point),
  path extensions.ltree,
  born date,
  lower_name text generated always as (lower(name)) stored,
  created_at timestamptz not null default now()
);
create table shop.orders (
  id uuid primary key default gen_random_uuid(),
  customer_id bigint not null references shop.customers on delete cascade deferrable initially deferred,
  state shop.state not null default 'new',
  total numeric(12, 2) not null check (total >= 0),
  weight double precision,
  placed_at timestamptz not null,
  during tstzrange
) ;
create table shop.events (id bigserial, at timestamptz not null, body text) partition by range (at);
create table shop.events_2025 partition of shop.events for values from ('2025-01-01') to ('2026-01-01');
create table shop.events_rest partition of shop.events default;
create unlogged table shop.cache (k text primary key, v bytea);
create table shop.embeddings (id int primary key, v vector(3));

insert into shop.customers (email, name, home, tags, extra, settings, place, path, born)
select 'user' || i || '@example.com', (array['Zoë','Ångström','résumé','Ünal','বাংলা','中文','emoji 😀','O''Brien','tab	in','back\slash'])[1 + i % 10] || ' ' || i,
       row('Street ' || i, 'City')::shop.address, array['a', null, 'c' || i], jsonb_build_object('n', i, 'deep', jsonb_build_array(1, null, 'x')),
       extensions.hstore('k', i::text), extensions.st_point(i % 180, i % 90)::extensions.geography, ('top.child' || i)::extensions.ltree, date '1990-01-01' + i
from generate_series(1, 5000) i;
insert into shop.orders (customer_id, state, total, weight, placed_at, during)
select 1000 + i % 5000, (array['new','paid','sent'])[1 + i % 3]::shop.state, i / 7.0, sqrt(i)::float8, timestamptz '2025-06-01 12:00+06' + i * interval '1 minute',
       tstzrange(timestamptz '2025-06-01' + i * interval '1 hour', timestamptz '2025-06-01' + (i + 1) * interval '1 hour')
from generate_series(1, 40000) i;
insert into shop.orders (customer_id, total, weight, placed_at) values (1001, 0, 'NaN', 'infinity'), (1002, 0, '-Infinity', '-infinity');
insert into shop.events (at, body) select timestamptz '2024-12-01' + i * interval '3 hours', repeat('x', i % 300) from generate_series(1, 5000) i;
insert into shop.cache select i::text, decode(md5(i::text), 'hex') from generate_series(1, 100) i;
insert into shop.embeddings select i, format('[%s,%s,%s]', i, i / 3.0, -i)::vector from generate_series(1, 300) i;

create index on shop.customers using gin (name extensions.gin_trgm_ops);
create index on shop.customers using gist (place);
create index on shop.orders (state) where state <> 'sent';
create index on shop.embeddings using hnsw (v vector_l2_ops);
create statistics shop.order_stats on customer_id, state from shop.orders;
create materialized view shop.per_state as select state, count(*) n, sum(total) total from shop.orders group by state;
create unique index on shop.per_state (state);
create view shop.big with (security_invoker = on) as select * from shop.orders where total > 1000;
comment on table shop.customers is 'People; with a '' quote';

create function shop.touch() returns trigger language plpgsql as $$ begin new.extra := new.extra || '{"touched": true}'; return new; end $$;
create trigger touch before update on shop.customers for each row execute function shop.touch();
create function shop.total(bigint) returns numeric language sql stable security definer set search_path = '' as 'select sum(total) from shop.orders where customer_id = $1';
create procedure shop.nothing() language plpgsql as $$ begin commit; end $$;

alter table shop.customers enable row level security;
alter table shop.orders enable row level security;
create policy own on shop.customers for select to authenticated using ((select auth.uid())::text = extra ->> 'owner');
create policy everyone on shop.orders for select to anon, authenticated using (state = 'sent');
grant usage on schema shop to anon, authenticated;
grant select on all tables in schema shop to anon, authenticated;
alter default privileges in schema shop grant select on tables to authenticated;

-- A login an operator made for a reporting tool, with a password and settings of its own
create role reporting login password 'Report-password-42' connection limit 7;
create role reporting_group;
grant reporting_group to reporting;
grant usage on schema shop to reporting_group;
grant select on shop.orders to reporting_group;
alter role reporting set statement_timeout = '7s';
alter role reporting set search_path = shop, public;
alter role reporting in database postgres set work_mem = '5MB';

create publication shop_changes for table shop.orders where (total > 100) with (publish = 'insert');
alter publication supabase_realtime add table shop.orders;

select vault.create_secret('the vault still opens ✓', 'stripe', 'a description');
select cron.schedule('nightly', '7 3 * * *', 'select 1');
select cron.schedule('never', '7 3 30 2 *', $$select net.http_post('http://localhost:9/', '{}')$$);
select cron.unschedule(cron.schedule('gone', '* * * * *', 'select 2'));
select pgmq.create('emails');
select pgmq.create_unlogged('pings');
select pgmq.send('emails', jsonb_build_object('to', i)) from generate_series(1, 50) i;
select pgmq.read('emails', 3600, 5) is not null from generate_series(1, 1);
select pgmq.archive('emails', 9::bigint);
select pgmq.send('pings', '{"p":1}');

create table public.notes (id serial primary key, note text);
insert into public.notes (note) select 'note ' || i from generate_series(1, 100) i;
create trigger notes_hook after insert on public.notes for each row
  execute function supabase_functions.http_request('http://localhost:9/hook', 'POST', '{"Content-type":"application/json"}', '{}', '1000');
select lo_from_bytea(424242, 'a large object');
create function shop.watched() returns event_trigger language plpgsql as $$ begin null; end $$;
create event trigger shop_watch on ddl_command_end when tag in ('CREATE TABLE') execute function shop.watched();
