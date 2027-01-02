<?php

// Empties the database of the tests. It refuses any whose name does not say that it is one.
[, $driver, $host, $port, $name, $user, $password] = $argv;
if (! str_contains($name, 'test')) {
    fwrite(STDERR, "The name of the test database has to hold the word \"test\"\n");
    exit(1);
}
$db = new PDO("{$driver}:host={$host};port={$port};dbname={$name}", $user, $password, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
if ($driver === 'mysql') {
    $db->exec('set foreign_key_checks = 0');
    foreach ($db->query('select table_name from information_schema.tables where table_schema = database()')->fetchAll(PDO::FETCH_COLUMN) as $table) {
        $db->exec("drop table `{$table}`");
    }
} else {
    foreach ($db->query('select quote_ident(datname) from pg_database where starts_with(datname, '.$db->quote("{$name}_").') and pg_has_role(datdba, \'usage\')')->fetchAll(PDO::FETCH_COLUMN) as $other) {
        for ($tries = 20; ; $tries--) {
            try {
                $db->exec("drop database {$other} with (force)");
                break;
            } catch (PDOException $error) {
                // Postgres itself may be cleaning up in there, and nobody but an administrator can stop that
                if ($tries === 0 || $error->getCode() !== '42501') {
                    throw $error;
                }
                usleep(250_000);
            }
        }
    }
    $db->exec('drop publication if exists supabase_realtime');
    foreach ($db->query("select quote_ident(nspname) from pg_namespace where nspname !~ '^(pg_|information_schema$|public$)'")->fetchAll(PDO::FETCH_COLUMN) as $schema) {
        $db->exec("drop schema {$schema} cascade");
    }
    foreach ($db->query("select quote_ident(e.extname) from pg_extension e join pg_namespace n on n.oid = e.extnamespace where n.nspname = 'public'")->fetchAll(PDO::FETCH_COLUMN) as $extension) {
        $db->exec("drop extension if exists {$extension} cascade");
    }
    foreach ($db->query("select quote_ident(tablename) from pg_tables where schemaname = 'public'")->fetchAll(PDO::FETCH_COLUMN) as $table) {
        $db->exec("drop table if exists public.{$table} cascade");
    }
    foreach ($db->query("select quote_ident(sequencename) from pg_sequences where schemaname = 'public'")->fetchAll(PDO::FETCH_COLUMN) as $sequence) {
        $db->exec("drop sequence if exists public.{$sequence} cascade");
    }
    foreach ($db->query("select p.oid::regprocedure from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'")->fetchAll(PDO::FETCH_COLUMN) as $function) {
        $db->exec("drop routine if exists {$function} cascade");
    }
    foreach ($db->query("select t.oid::regtype from pg_type t join pg_namespace n on n.oid = t.typnamespace left join pg_class c on c.oid = t.typrelid where n.nspname = 'public' and (t.typtype in ('e', 'd') or c.relkind = 'c')")->fetchAll(PDO::FETCH_COLUMN) as $type) {
        $db->exec("drop type if exists {$type} cascade");
    }
}
