-- Message queues, with the functions that the pgmq extension is known by. Written for Socket, for
-- databases that do not have that extension. It runs on Postgres as it is, and translated on MySQL.
create schema if not exists pgmq;

create type pgmq.message_record as (
  msg_id bigint,
  read_ct integer,
  enqueued_at timestamptz,
  vt timestamptz,
  message jsonb,
  headers jsonb
);

create type pgmq.metrics_result as (
  queue_name text,
  queue_length bigint,
  newest_msg_age_sec integer,
  oldest_msg_age_sec integer,
  total_messages bigint,
  scrape_time timestamptz,
  queue_visible_length bigint
);

create table pgmq.meta (
  queue_name varchar(47) primary key,
  is_partitioned boolean not null default false,
  is_unlogged boolean not null default false,
  created_at timestamptz not null default now()
);

create function pgmq.checked(queue_name text) returns text language plpgsql immutable as $$
begin
  if queue_name is null or queue_name !~ '^[A-Za-z0-9_-]{1,47}$' then
    raise exception 'A queue name has up to 47 letters, digits, "_" and "-"' using errcode = '22023';
  end if;
  return lower(queue_name);
end $$;

create function pgmq.create(queue_name text) returns void language plpgsql as $$
declare
  name text := pgmq.checked(queue_name);
begin
  if exists (select 1 from pgmq.meta m where m.queue_name = name) then
    return;
  end if;
  execute format('create table if not exists pgmq.%I (msg_id bigint primary key generated always as identity, read_ct integer not null default 0, enqueued_at timestamptz not null default now(), vt timestamptz not null, message jsonb, headers jsonb)', 'q_' || name);
  execute format('create table if not exists pgmq.%I (msg_id bigint primary key, read_ct integer not null default 0, enqueued_at timestamptz not null default now(), archived_at timestamptz not null default now(), vt timestamptz not null, message jsonb, headers jsonb)', 'a_' || name);
  execute format('create index if not exists %I on pgmq.%I (vt)', 'q_' || name || '_vt', 'q_' || name);
  insert into pgmq.meta (queue_name) values (name);
end $$;

create function pgmq.create_unlogged(queue_name text) returns void language plpgsql as $$
begin
  perform pgmq.create(queue_name);
end $$;

create function pgmq.create_non_partitioned(queue_name text) returns void language plpgsql as $$
begin
  perform pgmq.create(queue_name);
end $$;

create function pgmq.create_partitioned(queue_name text, partition_interval text default '10000', retention_interval text default '100000') returns void language plpgsql as $$
begin
  perform pgmq.create(queue_name);
end $$;

create function pgmq.drop_queue(queue_name text) returns boolean language plpgsql as $$
declare
  name text := pgmq.checked(queue_name);
begin
  if not exists (select 1 from pgmq.meta m where m.queue_name = name) then
    return false;
  end if;
  execute format('drop table if exists pgmq.%I', 'q_' || name);
  execute format('drop table if exists pgmq.%I', 'a_' || name);
  delete from pgmq.meta m where m.queue_name = name;
  return true;
end $$;

create function pgmq.list_queues() returns table (queue_name text, is_partitioned boolean, is_unlogged boolean, created_at timestamptz) language sql stable as $$
  select m.queue_name::text, m.is_partitioned, m.is_unlogged, m.created_at from pgmq.meta m order by m.queue_name
$$;

create function pgmq.send(queue_name text, msg jsonb, delay integer default 0) returns setof bigint language plpgsql as $$
begin
  return query execute format('insert into pgmq.%I (vt, message) values (now() + make_interval(secs => $2), $1) returning msg_id', 'q_' || pgmq.checked(queue_name)) using msg, delay;
end $$;

create function pgmq.send(queue_name text, msg jsonb, headers jsonb, delay integer) returns setof bigint language plpgsql as $$
begin
  return query execute format('insert into pgmq.%I (vt, message, headers) values (now() + make_interval(secs => $2), $1, $3) returning msg_id', 'q_' || pgmq.checked(queue_name)) using msg, delay, headers;
end $$;

create function pgmq.send_batch(queue_name text, msgs jsonb[], delay integer default 0) returns setof bigint language plpgsql as $$
declare
  one jsonb;
begin
  foreach one in array msgs loop
    return query select * from pgmq.send(queue_name, one, delay);
  end loop;
end $$;

create function pgmq.read(queue_name text, vt integer, qty integer, conditional jsonb default '{}') returns setof pgmq.message_record language plpgsql as $$
declare
  one bigint;
  source text := 'q_' || pgmq.checked(queue_name);
begin
  for one in execute format('select msg_id from pgmq.%I where vt <= clock_timestamp() and message @> $1 order by msg_id limit $2 for update skip locked', source) using conditional, qty loop
    return query execute format('update pgmq.%I set vt = clock_timestamp() + make_interval(secs => $1), read_ct = read_ct + 1 where msg_id = $2 returning msg_id, read_ct, enqueued_at, vt, message, headers', source) using vt, one;
  end loop;
end $$;

create function pgmq.read_with_poll(queue_name text, vt integer, qty integer, max_poll_seconds integer default 5, poll_interval_ms integer default 100, conditional jsonb default '{}') returns setof pgmq.message_record language plpgsql as $$
declare
  one pgmq.message_record;
  stop_at timestamptz := clock_timestamp() + make_interval(secs => least(max_poll_seconds, 20));
  found_one boolean := false;
begin
  loop
    for one in select * from pgmq.read(queue_name, vt, qty, conditional) loop
      found_one := true;
      return next one;
    end loop;
    if found_one or clock_timestamp() >= stop_at then
      return;
    end if;
    perform pg_sleep(greatest(poll_interval_ms, 50) / 1000.0);
  end loop;
end $$;

create function pgmq.pop(queue_name text) returns setof pgmq.message_record language plpgsql as $$
declare
  one bigint;
  source text := 'q_' || pgmq.checked(queue_name);
begin
  for one in execute format('select msg_id from pgmq.%I where vt <= clock_timestamp() order by msg_id limit 1 for update skip locked', source) loop
    return query execute format('delete from pgmq.%I where msg_id = $1 returning msg_id, read_ct, enqueued_at, vt, message, headers', source) using one;
  end loop;
end $$;

create function pgmq.delete(queue_name text, msg_id bigint) returns boolean language plpgsql as $$
declare
  gone bigint;
begin
  execute format('delete from pgmq.%I where msg_id = $1 returning msg_id', 'q_' || pgmq.checked(queue_name)) into gone using msg_id;
  return gone is not null;
end $$;

create function pgmq.delete(queue_name text, msg_ids bigint[]) returns setof bigint language plpgsql as $$
declare
  one bigint;
begin
  foreach one in array msg_ids loop
    if pgmq.delete(queue_name, one) then
      return next one;
    end if;
  end loop;
end $$;

create function pgmq.archive(queue_name text, msg_id bigint) returns boolean language plpgsql as $$
declare
  name text := pgmq.checked(queue_name);
  moved pgmq.message_record;
begin
  execute format('delete from pgmq.%I where msg_id = $1 returning msg_id, read_ct, enqueued_at, vt, message, headers', 'q_' || name) into moved using msg_id;
  if moved.msg_id is null then
    return false;
  end if;
  execute format('insert into pgmq.%I (msg_id, read_ct, enqueued_at, vt, message, headers) values ($1, $2, $3, $4, $5, $6)', 'a_' || name) using moved.msg_id, moved.read_ct, moved.enqueued_at, moved.vt, moved.message, moved.headers;
  return true;
end $$;

create function pgmq.archive(queue_name text, msg_ids bigint[]) returns setof bigint language plpgsql as $$
declare
  one bigint;
begin
  foreach one in array msg_ids loop
    if pgmq.archive(queue_name, one) then
      return next one;
    end if;
  end loop;
end $$;

create function pgmq.set_vt(queue_name text, msg_id bigint, vt integer) returns setof pgmq.message_record language plpgsql as $$
begin
  return query execute format('update pgmq.%I set vt = clock_timestamp() + make_interval(secs => $1) where msg_id = $2 returning msg_id, read_ct, enqueued_at, vt, message, headers', 'q_' || pgmq.checked(queue_name)) using vt, msg_id;
end $$;

create function pgmq.purge_queue(queue_name text) returns bigint language plpgsql as $$
declare
  gone bigint;
begin
  execute format('delete from pgmq.%I', 'q_' || pgmq.checked(queue_name));
  get diagnostics gone = row_count;
  return gone;
end $$;

create function pgmq.metrics(queue_name text) returns setof pgmq.metrics_result language plpgsql as $$
begin
  return query execute format('select $1::text, count(*), extract(epoch from (now() - max(enqueued_at)))::integer, extract(epoch from (now() - min(enqueued_at)))::integer, coalesce(max(msg_id), 0)::bigint, now(), count(*) filter (where vt <= now()) from pgmq.%I', 'q_' || pgmq.checked(queue_name)) using queue_name;
end $$;

create function pgmq.metrics_all() returns setof pgmq.metrics_result language plpgsql as $$
declare
  one text;
begin
  for one in select m.queue_name from pgmq.meta m order by m.queue_name loop
    return query select * from pgmq.metrics(one);
  end loop;
end $$;

-- Nobody but the owner uses the queues until the dashboard's switch, or a grant, says otherwise
revoke all on all tables in schema pgmq from anon, authenticated;
revoke execute on all functions in schema pgmq from public, anon, authenticated;
alter default privileges in schema pgmq revoke all on tables from anon, authenticated;
alter default privileges in schema pgmq revoke execute on functions from public, anon, authenticated;
grant execute on function pgmq.checked(text) to public;
