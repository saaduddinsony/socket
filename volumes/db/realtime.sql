\set pguser `echo "$POSTGRES_USER"`

create schema if not exists _realtime;
-- Realtime works with these tables as a superuser, so nobody else may own the schema
alter schema _realtime owner to supabase_admin;
