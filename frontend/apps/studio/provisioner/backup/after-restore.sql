-- Run in a database that was just filled from a backup, before anyone uses it. It adds what a
-- newer database image has and a backup from an older one does not. Changes nothing where
-- there is nothing to add. (What the start scripts of supabase/postgres 17 do and those of 15
-- did not.)
do $socket$
declare
  item record;
  script text;
begin
  if current_setting('server_version_num')::int >= 170000 then
    -- Who may use GraphQL is set by an event trigger, which changed with its extension. It is
    -- read from the image itself, so that it fits the version that is there.
    script := pg_read_file(
      '/docker-entrypoint-initdb.d/migrations/20260421000001_rescope_pg_graphql_access_trigger.sql',
      true);
    if script is not null and to_regnamespace('extensions') is not null then
      execute script;
    end if;

    grant execute on function pg_catalog.pg_reload_conf() to postgres with grant option;

    -- Its arguments changed, so the permission in the backup did not find it
    if to_regprocedure('extensions.pg_stat_statements_reset(oid, oid, bigint, boolean)') is not null then
      grant execute on function extensions.pg_stat_statements_reset(oid, oid, bigint, boolean)
        to postgres with grant option;
    end if;

    if to_regprocedure('pgbouncer.get_auth(text)') is not null then
      alter function pgbouncer.get_auth(text) set search_path = '';
    end if;

    if to_regclass('storage.buckets') is not null and to_regclass('storage.objects') is not null then
      grant usage on schema storage to postgres with grant option;
      grant all on storage.buckets, storage.objects to postgres with grant option;
    end if;
  end if;

  -- Queues. Newer versions of pgmq keep headers with a message and expect a column for them.
  if to_regclass('pgmq.meta') is not null then
    for item in
      select c.oid::regclass as name, c.relname, c.relkind, c.relpersistence
        from pg_class c
       where c.relnamespace = 'pgmq'::regnamespace and c.relkind in ('r', 'p')
         and c.relname ~ '^[qa]_' and not c.relispartition
    loop
      if exists (select from pg_attribute where attrelid = to_regclass('pgmq.message_record')
                    and attname = 'headers') then
        execute format('alter table %s add column if not exists headers jsonb', item.name);
      end if;
      if item.relname ~ '^q_' then
        insert into pgmq.meta (queue_name, is_partitioned, is_unlogged)
        select substr(item.relname, 3), item.relkind = 'p', item.relpersistence = 'u'
         where not exists (select from pgmq.meta where lower(queue_name) = substr(item.relname, 3));
      end if;
    end loop;
  end if;
end $socket$;
