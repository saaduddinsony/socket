<?php

namespace Socket\Core\Db;

use PDO;
use PDOException;
use PDOStatement;

/**
 * One database connection, MySQL, MariaDB or Postgres, spoken to in the same way.
 *
 * Names are always written in double quotes: MySQL is told to read them so (ANSI_QUOTES).
 * Values only ever travel as parameters.
 */
final class Db
{
    public readonly string $driver;

    public readonly bool $mysql;

    public readonly bool $maria;

    public readonly string $version;

    /** The collation that tells "a" from "A" and "a" from "a " */
    public readonly string $collation;

    private int $depth = 0;

    /** The open transaction only reads */
    public bool $reading = false;

    /** Whether the vault stays shut, also for a query with the owner's rights: somebody who may only look asked */
    public bool $veiled = false;

    /** @var ?list<string> the only tables a query of somebody else's may read, as "schema.name", or null */
    public ?array $only = null;

    /** @var list<callable> */
    private array $afterCommit = [];

    public function __construct(public readonly PDO $pdo)
    {
        $this->driver = $pdo->getAttribute(PDO::ATTR_DRIVER_NAME);
        $pdo->setAttribute(PDO::ATTR_ERRMODE, PDO::ERRMODE_EXCEPTION);
        $pdo->setAttribute(PDO::ATTR_DEFAULT_FETCH_MODE, PDO::FETCH_ASSOC);
        $this->mysql = $this->driver === 'mysql';
        if ($this->mysql) {
            $pdo->setAttribute(PDO::ATTR_EMULATE_PREPARES, false);
            $pdo->setAttribute(PDO::ATTR_STRINGIFY_FETCHES, false);
            $raw = (string) $pdo->query('select version()')->fetchColumn();
            $this->maria = stripos($raw, 'mariadb') !== false;
            $this->version = preg_match('/(\d+\.\d+(\.\d+)?)/', preg_replace('/^5\.5\.5-/', '', $raw), $m) ? $m[1] : $raw;
            $this->collation = $this->maria ? 'utf8mb4_nopad_bin' : 'utf8mb4_0900_bin';
            $pdo->exec("set names utf8mb4 collate {$this->collation}");
            $pdo->exec("set session sql_mode = 'ANSI_QUOTES,STRICT_ALL_TABLES,STRICT_TRANS_TABLES,NO_ZERO_DATE,NO_ZERO_IN_DATE,ERROR_FOR_DIVISION_BY_ZERO,NO_ENGINE_SUBSTITUTION', time_zone = '+00:00', group_concat_max_len = 1073741824");
            $pdo->exec('set session transaction isolation level read committed');
            $pdo->exec('set session '.($this->maria ? 'max_recursive_iterations' : 'cte_max_recursion_depth').' = 1000000');
        } else {
            $this->maria = false;
            $this->version = preg_match('/^[\d.]+/', (string) $pdo->getAttribute(PDO::ATTR_SERVER_VERSION), $m) ? $m[0] : '';
            $this->collation = '';
            $pdo->exec("set time zone 'UTC'; set client_encoding = 'UTF8'; set standard_conforming_strings = on; set datestyle = 'ISO, YMD'; set intervalstyle = 'postgres'; set bytea_output = 'hex'; set search_path = public, extensions; set application_name = 'socket'; set jit = off");
        }
    }

    public static function connect(array $config): self
    {
        $options = [PDO::ATTR_TIMEOUT => 10, PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION];
        $port = (int) ($config['port'] ?? 0);
        // A ";" would let one field of the installer's form set another
        foreach (['host', 'database', 'socket'] as $field) {
            if (preg_match('/[;\0\r\n]/', (string) ($config[$field] ?? ''))) {
                throw new DbError("The {$field} of the database holds a character that is not allowed", '08001');
            }
        }
        if ($config['driver'] === 'mysql') {
            $dsn = 'mysql:'.(! empty($config['socket']) ? "unix_socket={$config['socket']}" : 'host='.$config['host'].($port ? ";port={$port}" : ''))
                .";dbname={$config['database']};charset=utf8mb4";
            $options[PDO::MYSQL_ATTR_FOUND_ROWS] = true;
            $options[PDO::MYSQL_ATTR_MULTI_STATEMENTS] = false;
            $options[PDO::MYSQL_ATTR_LOCAL_INFILE] = false;
        } elseif ($config['driver'] === 'pgsql') {
            $dsn = 'pgsql:host='.$config['host'].($port ? ";port={$port}" : '').";dbname={$config['database']}";
        } else {
            throw new DbError('The database is MySQL, MariaDB or Postgres', '08001');
        }
        try {
            return new self(new PDO($dsn, $config['username'] ?? null, $config['password'] ?? null, $options));
        } catch (PDOException $error) {
            throw new DbError($error->getMessage(), '08001', native: $error->getCode(), previous: $error);
        }
    }

    public static function quote(string $name): string
    {
        return '"'.str_replace('"', '""', $name).'"';
    }

    /** A value inside SQL text. Only for places that take no parameter, such as a column's default. */
    public function literal(string $value): string
    {
        return $this->pdo->quote($value);
    }

    // ------------------------------------------------------------------ running

    public function run(string $sql, array $params = []): PDOStatement
    {
        // MySQL loses rows, or stops, where it merges the items of a list with the query around them
        if ($this->mysql && ! $this->maria && str_contains($sql, 'json_table(')) {
            $this->pdo->exec("set optimizer_switch = 'semijoin=off,derived_merge=off'");
            try {
                return $this->execute($sql, $params);
            } finally {
                $this->pdo->exec("set optimizer_switch = 'semijoin=default,derived_merge=default'");
            }
        }

        return $this->execute($sql, $params);
    }

    private function execute(string $sql, array $params): PDOStatement
    {
        try {
            if ($params === []) {
                return $this->pdo->query($sql);
            }
            $statement = $this->pdo->prepare($sql);
            foreach (array_values($params) as $index => $value) {
                $statement->bindValue($index + 1, $value instanceof Bytes ? $value->value : $value, match (true) {
                    is_int($value) => PDO::PARAM_INT,
                    is_bool($value) => $this->mysql ? PDO::PARAM_INT : PDO::PARAM_BOOL,
                    $value === null => PDO::PARAM_NULL,
                    $value instanceof Bytes => PDO::PARAM_LOB,
                    default => PDO::PARAM_STR,
                });
            }
            if (! $statement->execute()) {
                throw new DbError('The database did not take a statement', 'XX000');
            }

            return $statement;
        } catch (PDOException $error) {
            throw Errors::from($error, $this);
        }
    }

    /** The number that MySQL gave the row that was just added */
    public function lastId(): int
    {
        return (int) $this->pdo->lastInsertId();
    }

    /** Runs one statement as it is written, on Postgres, where "?" is an operator too */
    public function raw(string $sql): PDOStatement
    {
        try {
            $statement = $this->pdo->prepare($sql, [PDO::ATTR_EMULATE_PREPARES => true]);
            $statement->execute();

            return $statement;
        } catch (PDOException $error) {
            throw Errors::from($error, $this);
        }
    }

    public function all(string $sql, array $params = []): array
    {
        return $this->run($sql, $params)->fetchAll();
    }

    public function one(string $sql, array $params = []): ?array
    {
        $statement = $this->run($sql, $params);
        $row = $statement->fetch();
        $statement->closeCursor();

        return $row === false ? null : $row;
    }

    public function value(string $sql, array $params = []): mixed
    {
        $row = $this->one($sql, $params);

        return $row === null ? null : reset($row);
    }

    public function column(string $sql, array $params = []): array
    {
        return $this->run($sql, $params)->fetchAll(PDO::FETCH_COLUMN);
    }

    /** Runs a statement and answers how many rows it matched */
    public function exec(string $sql, array $params = []): int
    {
        return $this->run($sql, $params)->rowCount();
    }

    // ------------------------------------------------------------------ transactions

    public function inTransaction(): bool
    {
        return $this->depth > 0;
    }

    /**
     * All of it, or none. Inside another transaction it is a savepoint. A deadlock is tried
     * again, because the database has already undone everything.
     */
    public function transaction(callable $work, int $attempts = 3): mixed
    {
        while (true) {
            $level = $this->depth;
            $point = "socket_{$level}";
            $level === 0 ? $this->pdo->beginTransaction() : $this->pdo->exec("savepoint {$point}");
            $this->depth++;
            try {
                $result = $work($this);
                $this->depth--;
                if ($level === 0) {
                    // MySQL ends a transaction by itself when a table is changed
                    if ($this->pdo->inTransaction()) {
                        $this->pdo->commit();
                    }
                    $callbacks = $this->afterCommit;
                    $this->afterCommit = [];
                    foreach ($callbacks as $callback) {
                        $callback();
                    }
                } else {
                    // … and its savepoints with it
                    (! $this->mysql || $this->pdo->inTransaction()) && $this->pdo->exec("release savepoint {$point}");
                }

                return $result;
            } catch (\Throwable $error) {
                $this->depth = $level;
                try {
                    if ($level === 0) {
                        $this->afterCommit = [];
                        if ($this->pdo->inTransaction()) {
                            $this->pdo->rollBack();
                        }
                    } else {
                        $this->pdo->exec("rollback to savepoint {$point}");
                    }
                } catch (PDOException) {
                    // The transaction is already gone, as after a deadlock
                }
                if ($level === 0 && --$attempts > 0 && $error instanceof DbError && in_array($error->sqlstate, ['40001', '40P01'], true)) {
                    usleep(random_int(5_000, 50_000));

                    continue;
                }
                throw $error;
            }
        }
    }

    /** Runs once the data is really there. At once when no transaction is open. */
    public function afterCommit(callable $callback): void
    {
        $this->depth === 0 ? $callback() : $this->afterCommit[] = $callback;
    }

    /** True for at most one process at a time. The lock goes with the connection. */
    private const LOCK = "concat('socket:', left(sha2(concat(database(), '/', ?), 256), 40))";

    public function lock(string $name, int $wait = 0): bool
    {
        if ($this->mysql) {
            // The names are shared by everybody on the database server, so ours holds the database's
            return (int) $this->value('select get_lock('.self::LOCK.', ?)', [$name, $wait]) === 1;
        }
        $deadline = microtime(true) + $wait;
        do {
            if ($this->value("select pg_try_advisory_lock(hashtext('socket:' || ?))", [$name])) {
                return true;
            }
            if ($wait > 0) {
                usleep(200_000);
            }
        } while (microtime(true) < $deadline);

        return false;
    }

    public function unlock(string $name): void
    {
        $this->run($this->mysql ? 'select release_lock('.self::LOCK.')' : "select pg_advisory_unlock(hashtext('socket:' || ?))", [$name])->closeCursor();
    }
}
