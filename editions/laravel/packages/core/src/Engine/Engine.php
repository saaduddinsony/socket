<?php

namespace Socket\Core\Engine;

use Socket\Core\Caller;

/**
 * The database a project lives in. The APIs write their queries in Postgres SQL and hand them
 * over here. Postgres runs them as they are. On MySQL they are translated, with the access rules
 * of the caller built in.
 */
interface Engine
{
    /** Runs a query and gives each value as JSON text. @param list<string> $names the columns, in order @return list<array<string,string>> */
    public function cells(Caller $caller, string $sql, array $names): array;

    /** Whether the policies let the caller see a row with these values, whatever the row holds by now. @param string $record the row as JSON */
    public function sees(Caller $caller, array $table, string $record): bool;

    /** Runs one statement and gives plain PHP values. @return array{rows:list<array<string,mixed>>,cols:array<string,string>,count:int} */
    public function run(Caller $caller, string $sql): array;

    /**
     * Adds rows that came as JSON.
     *
     * @param  list<array<string,mixed>>  $rows  decoded JSON
     * @param  ?array{columns:?list<string>,update:bool}  $conflict
     * @param  bool  $defaults  a column a row leaves out gets its default instead of null
     * @param  bool  $keys  false when nobody asks for them: a role may add rows that it may not read
     * @return list<array> a key for each row that was written
     */
    public function insert(Caller $caller, array $table, array $rows, array $columns, ?array $conflict, bool $defaults, bool $keys = true): array;

    /** Changes the rows that match. @param string $where a condition on the alias "t", or '' @return list<array> their keys */
    public function update(Caller $caller, array $table, string $where, array $values, bool $keys = true): array;

    /** @param ?\Closure(list<array>):void $first sees the keys while the rows are still there @return int how many are gone */
    public function delete(Caller $caller, array $table, string $where, ?\Closure $first = null): int;

    /** A condition that picks rows by the keys that insert() and update() gave */
    public function byKeys(array $table, array $keys, string $alias): string;

    /** All of the work, or none of it. With $readonly the database refuses to change anything. */
    public function transaction(callable $work, bool $readonly = false): mixed;

    /** Runs a script of the owner's, changes to the schema included. @return array{results:list<array>,notes:list<string>} */
    public function script(string $sql, bool $dry = false): array;

    /**
     * One query that only reads, and only from these tables. It is for SQL that a model wrote.
     *
     * @param  list<string>  $only  "schema.name"
     * @return array{rows:list<array<string,mixed>>,cols:array<string,string>} the first rows of it
     */
    public function look(string $sql, array $only, int $most = 1000): array;

    /** Looks at the schema again, when it may have changed behind Socket's back */
    public function refresh(): bool;

    /** Puts rows in as the owner, with their own ids. @param list<array<string,mixed>> $rows as MySQL holds them, or as the JSON they came as on Postgres @return int how many are new */
    public function load(array $table, array $rows, bool $skip): int;

    /**
     * The same for several tables at once, and no trigger that somebody wrote runs. Rows with a link that
     * leads nowhere stay out and are named. Every other link has been looked up when this is done.
     *
     * @param  list<array{table:array,rows:list<array<string,mixed>>}>  $parts
     * @return array{inserted:list<int>,waiting:list<array{part:int,row:int,link:string,to:string}>}
     */
    public function loadQuietly(array $parts, bool $skip): array;

    /** Runs the work in one transaction, with the triggers that somebody wrote on these tables of Socket's off for it. @param list<string> $tables */
    public function quietly(array $tables, \Closure $work): mixed;

    /** Runs a script and then the work, both or neither. Foreign keys are not checked while rows arrive. */
    public function build(string $sql, bool $dry, \Closure $rows): void;
}
