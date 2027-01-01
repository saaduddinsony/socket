-- What a Socket project needs from Postgres besides its tables: who is asking, and the functions
-- that policies, triggers and jobs of a Supabase project call.
--
-- A shared host gives one ordinary user, who owns every table and can make no roles. So the role
-- of a request is a setting, and policies ask for it. This file runs after every update of Socket,
-- so everything in it can run again.

create schema if not exists extensions;
create schema if not exists auth;
create schema if not exists ai;
create schema if not exists storage;
create schema if not exists realtime;
create schema if not exists cron;
create schema if not exists net;
create schema if not exists vault;
create schema if not exists supabase_functions;
create schema if not exists supabase_migrations;

-- Nobody set a role: that is the owner, at work in the database. A function that runs with the
-- rights of its owner carries the name of this mark.
create or replace function socket.owner() returns boolean language sql stable parallel safe as $$
  select coalesce(pg_catalog.current_setting('socket.role', true), '') in ('', 'service_role')
    or pg_catalog.current_setting('application_name') = 'socket:definer'
$$;

create or replace function socket.who(roles text[]) returns boolean language sql stable parallel safe as $$
  select pg_catalog.current_setting('socket.role', true) = any (roles)
$$;

-- Runs what somebody wrote who may only look: one statement that gives rows. In here nothing ends the
-- transaction. The statement comes as a value, so none can hide behind it.
create or replace function socket.look(statement text) returns refcursor language plpgsql as $$
declare
  rows refcursor := 'socket_look';
begin
  open rows no scroll for execute statement;
  return rows;
end
$$;

-- For rules that only narrow: true for everybody they are not about
create or replace function socket.past(roles text[]) returns boolean language sql stable parallel safe as $$
  select socket.owner() or not coalesce(pg_catalog.current_setting('socket.role', true) = any (roles), false)
$$;

-- Statements about roles inside a DO block are noted down here and done after the block
create or replace function socket.instead(statement text) returns text language plpgsql as $$
begin
  if statement ~* '^\s*(grant|revoke|(create|alter|drop)\s+(policy|role|user(?!\s+mapping)|extension)|alter\s+default\s+privileges)\M' then
    insert into pg_temp.socket_later (sql) values (statement);
    return 'select 1';
  end if;
  return statement;
end
$$;

create or replace function auth.jwt() returns jsonb language sql stable as $$
  select coalesce(nullif(pg_catalog.current_setting('request.jwt.claim', true), ''), nullif(pg_catalog.current_setting('request.jwt.claims', true), ''))::jsonb
$$;

create or replace function auth.uid() returns uuid language sql stable as $$
  select coalesce(nullif(pg_catalog.current_setting('request.jwt.claim.sub', true), ''), nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub')::uuid
$$;

create or replace function auth.role() returns text language sql stable as $$
  select coalesce(nullif(pg_catalog.current_setting('request.jwt.claim.role', true), ''), nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'role')::text
$$;

create or replace function auth.email() returns text language sql stable as $$
  select coalesce(nullif(pg_catalog.current_setting('request.jwt.claim.email', true), ''), nullif(pg_catalog.current_setting('request.jwt.claims', true), '')::jsonb ->> 'email')::text
$$;

create or replace function storage.foldername(name text) returns text[] language sql immutable as $$
  select (pg_catalog.string_to_array(name, '/'))[1:pg_catalog.array_length(pg_catalog.string_to_array(name, '/'), 1) - 1]
$$;

create or replace function storage.filename(name text) returns text language sql immutable as $$
  select (pg_catalog.string_to_array(name, '/'))[pg_catalog.array_length(pg_catalog.string_to_array(name, '/'), 1)]
$$;

create or replace function storage.extension(name text) returns text language sql immutable as $$
  select pg_catalog.reverse(pg_catalog.split_part(pg_catalog.reverse(storage.filename(name)), '.', 1))
$$;

create or replace function realtime.topic() returns text language sql stable as $$
  select nullif(pg_catalog.current_setting('realtime.topic', true), '')::text
$$;

-- After the tables

create or replace function realtime.send(payload jsonb, event text, topic text, private boolean default true) returns void
language plpgsql set search_path = '' as $$
begin
  insert into realtime.messages (topic, extension, payload, event, private, persisted, expires_at)
  values (send.topic, 'broadcast', send.payload, send.event, send.private, true, now() + interval '3 days');
end
$$;

create or replace function realtime.broadcast_changes(topic_name text, event_name text, operation text, table_name text, table_schema text, new record, old record, level text default 'ROW') returns void
language plpgsql set search_path = '' as $$
begin
  perform realtime.send(jsonb_build_object('schema', table_schema, 'table', table_name, 'operation', operation, 'record', to_jsonb(new), 'old_record', to_jsonb(old)), event_name, topic_name, true);
end
$$;

-- Writes down a change of a table that announces its changes. The arguments are its key.
create or replace function socket.announce() returns trigger
language plpgsql security definer set application_name = 'socket:definer' set search_path = '' as $$
begin
  insert into realtime.changes (schema_name, table_name, type, record, old_record)
  values (tg_table_schema, tg_table_name, tg_op,
    case when tg_op <> 'DELETE' then to_jsonb(new) end,
    case when tg_op <> 'INSERT' then (select coalesce(jsonb_object_agg(e.key, e.value), '{}') from jsonb_each(to_jsonb(old)) as e where e.key = any (tg_argv)) end);
  return null;
end
$$;

create or replace function cron.schedule(job_name text, schedule text, command text) returns bigint
language plpgsql set search_path = '' as $$
declare
  made bigint;
begin
  if schedule !~* '^\s*(\d+\s+seconds?|@\w+|(\S+\s+){4}\S+)\s*$' then
    raise exception 'invalid schedule: %', schedule using errcode = '22023';
  end if;
  delete from cron.job as j where j.jobname = job_name;
  insert into cron.job (jobname, schedule, command, active) values (job_name, schedule.schedule, schedule.command, true) returning jobid into made;
  return made;
end
$$;

create or replace function cron.schedule(schedule text, command text) returns bigint
language sql set search_path = '' as $$ select cron.schedule(null, $1, $2) $$;

create or replace function cron.unschedule(job_id bigint) returns boolean
language plpgsql set search_path = '' as $$
begin
  delete from cron.job as j where j.jobid = job_id;
  if not found then
    raise exception 'could not find valid entry for job ''%''', job_id;
  end if;
  return true;
end
$$;

create or replace function cron.unschedule(job_name text) returns boolean
language plpgsql set search_path = '' as $$
begin
  delete from cron.job as j where j.jobname = job_name;
  if not found then
    raise exception 'could not find valid entry for job ''%''', job_name;
  end if;
  return true;
end
$$;

create or replace function cron.alter_job(job_id bigint, schedule text default null, command text default null, database text default null, username text default null, active boolean default null) returns void
language plpgsql set search_path = '' as $$
begin
  update cron.job as j set schedule = coalesce(alter_job.schedule, j.schedule), command = coalesce(alter_job.command, j.command), active = coalesce(alter_job.active, j.active) where j.jobid = job_id;
  if not found then
    raise exception 'Job % does not exist or you don''t own it', job_id;
  end if;
end
$$;

create or replace function net.http_post(url text, body jsonb default '{}', params jsonb default '{}', headers jsonb default '{"Content-Type": "application/json"}', timeout_milliseconds integer default 5000) returns bigint
language sql security definer set application_name = 'socket:definer' set search_path = '' as $$
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values ('POST', $1 || (select coalesce('?' || string_agg(e.key || '=' || e.value, '&'), '') from jsonb_each_text($3) as e), $4, $2::text, $5) returning id
$$;

create or replace function net.http_get(url text, params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
language sql security definer set application_name = 'socket:definer' set search_path = '' as $$
  insert into net.http_request_queue (method, url, headers, timeout_milliseconds)
  values ('GET', $1 || (select coalesce('?' || string_agg(e.key || '=' || e.value, '&'), '') from jsonb_each_text($2) as e), $3, $4) returning id
$$;

create or replace function net.http_delete(url text, params jsonb default '{}', headers jsonb default '{}', timeout_milliseconds integer default 5000) returns bigint
language sql security definer set application_name = 'socket:definer' set search_path = '' as $$
  insert into net.http_request_queue (method, url, headers, timeout_milliseconds)
  values ('DELETE', $1 || (select coalesce('?' || string_agg(e.key || '=' || e.value, '&'), '') from jsonb_each_text($2) as e), $3, $4) returning id
$$;

-- Database webhooks: url, method, headers, params, timeout
create or replace function supabase_functions.http_request() returns trigger
language plpgsql security definer set application_name = 'socket:definer' set search_path = '' as $$
begin
  insert into net.http_request_queue (method, url, headers, body, timeout_milliseconds)
  values (upper(coalesce(nullif(tg_argv[1], ''), 'POST')), tg_argv[0], coalesce(nullif(tg_argv[2], ''), '{}')::jsonb,
    jsonb_build_object('type', tg_op, 'table', tg_table_name, 'schema', tg_table_schema,
      'record', case when tg_op <> 'DELETE' then to_jsonb(new) end, 'old_record', case when tg_op <> 'INSERT' then to_jsonb(old) end)::text,
    coalesce(nullif(tg_argv[4], '')::integer, 5000));
  return null;
end
$$;

-- Secrets, sealed with a key that is not in the database. They need the extension pgcrypto.
create or replace function vault.seal(secret text) returns text
language plpgsql set search_path = extensions, public as $$
begin
  return encode(pgp_sym_encrypt(secret, current_setting('socket.vault')), 'base64');
exception when undefined_function then
  raise exception 'Secrets need the extension pgcrypto, which this database does not have' using errcode = '0A000';
end
$$;

create or replace function vault.create_secret(new_secret text, new_name text default null, new_description text default '', new_key_id uuid default null) returns uuid
language plpgsql set search_path = extensions, public as $$
declare
  made uuid;
begin
  insert into vault.secrets (name, description, secret)
  values (new_name, coalesce(new_description, ''), vault.seal(new_secret)) returning id into made;
  return made;
end
$$;

create or replace function vault.update_secret(secret_id uuid, new_secret text default null, new_name text default null, new_description text default null, new_key_id uuid default null) returns void
language plpgsql set search_path = extensions, public as $$
begin
  update vault.secrets as s set name = coalesce(new_name, s.name), description = coalesce(new_description, s.description), updated_at = now(),
    secret = case when new_secret is null then s.secret else vault.seal(new_secret) end
  where s.id = secret_id;
end
$$;

create or replace function vault.open(secret text) returns text
language plpgsql stable set search_path = extensions, public as $$
begin
  return pgp_sym_decrypt(decode(secret, 'base64'), current_setting('socket.vault'));
end
$$;

create or replace view vault.decrypted_secrets as
  select id, name, description, secret, vault.open(secret) as decrypted_secret, null::uuid as key_id, created_at, updated_at from vault.secrets;
