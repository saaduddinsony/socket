-- Run in a project's database just before pg_dump reads it. Run as often as you like.
--
-- The tables of message queues belong to the extension pgmq, and pg_dump leaves out whatever
-- belongs to an extension: a backup would hold neither the queues nor their messages, and
-- could not be restored. So the tables are taken out of the extension. Nothing else about
-- them changes, and pgmq works with them as before.
set default_transaction_read_only = off;
set lock_timeout = '10s';
begin;
do $socket$
declare
  item record;
  script text;
  queues oid := (select oid from pg_extension where extname = 'pgmq');
begin
  if queues is null then return; end if;
  -- pgmq's own drop_queue() expects the tables in the extension. The database image has one
  -- that does not mind, and puts it in place when the extension is created from the dashboard.
  if not exists (
    select from pg_proc where proname = 'drop_queue' and pronamespace = 'pgmq'::regnamespace
      and prosrc ~ 'NEW CONDITIONAL CHECK'
  ) then
    script := pg_read_file(
      '/etc/postgresql-custom/extension-custom-scripts/pgmq/after-create.sql', true);
    if script is null then return; end if;
    execute script;
  end if;
  for item in
    select c.oid::regclass as name, c.relkind = 'S' as is_sequence
      from pg_depend d join pg_class c on c.oid = d.objid
     where d.classid = 'pg_class'::regclass and d.refclassid = 'pg_extension'::regclass
       and d.refobjid = queues and d.deptype = 'e'
       and c.relkind in ('r', 'p', 'S') and c.relname ~ '^[qa]_'
  loop
    execute format('alter extension pgmq drop %s %s',
                   case when item.is_sequence then 'sequence' else 'table' end, item.name);
  end loop;
  -- The list of queues stays in the extension, and its rows are marked as worth keeping
  update pg_extension
     set extconfig = coalesce(extconfig, '{}') || 'pgmq.meta'::regclass::oid,
         extcondition = coalesce(extcondition, '{}') || ''::text
   where oid = queues and to_regclass('pgmq.meta') is not null
     and not coalesce('pgmq.meta'::regclass::oid = any (extconfig), false);
end $socket$;
commit;
