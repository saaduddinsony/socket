-- Run in a database that was just filled from a backup, before anyone uses it. It adds what
-- pgmq keeps about message queues and the backup may lack. Changes nothing where there is
-- nothing to add.
do $socket$
declare
  item record;
begin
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
