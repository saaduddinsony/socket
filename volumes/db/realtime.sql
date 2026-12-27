\set pguser `echo "$POSTGRES_USER"`

create schema if not exists _realtime;
alter schema _realtime owner to postgres;

-- GraphQL (/graphql/v1) answers in every project. The Postgres 17 image switches the
-- extension off in the step before this one; that of 15 has it on already.
create extension if not exists pg_graphql with schema graphql;
