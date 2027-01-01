<?php

namespace Socket\Core\Backup;

use Socket\Core\Caller;
use Socket\Core\Contract\Api;
use Socket\Core\Contract\Rows;
use Socket\Core\Db\Db;
use Socket\Core\Engine\PostgresScript;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Applier;
use Socket\Core\Schema\Dump;
use Socket\Core\Schema\Values;
use Socket\Core\Storage\Disk;
use Socket\Core\Support\Json;

/**
 * One copy of a project in a folder: the tables as SQL, their rows as lines of JSON, and the
 * uploaded files. Whoever has the folder can read it without Socket.
 */
final class Copy
{
    public const FORMAT = 1;

    /** What says nothing about the project: what runs right now, what was noted along the way, and uploads whose pieces have not all come */
    private const LEFT_OUT = ['socket.logs', 'socket.traffic', 'socket.audit', 'socket.webhook_endpoints', 'socket.webhook_deliveries', 'socket.copilot_settings', 'socket.copilot_sessions', 'socket.copilot_messages', 'socket.copilot_changes', 'socket.function_logs', 'auth.attempts', 'auth.oauth_authorizations', 'cron.job_run_details', 'storage.uploads', 'storage.s3_multipart_uploads', 'storage.s3_multipart_uploads_parts', 'storage.s3_leftovers', 'ai.vector_cache'];

    /** Socket's own tables whose policies and rights belong to the app */
    private const OPEN = ['storage.objects', 'storage.buckets', 'realtime.messages'];

    public function __construct(private Project $project, private string $folder, private ?\Closure $tell = null) {}

    private function tell(string $step, array $about): void
    {
        $this->tell !== null && ($this->tell)($step, $about);
    }

    public static function manifest(string $folder): ?array
    {
        $about = json_decode((string) @file_get_contents("{$folder}/backup.json"), true);

        return is_array($about) && is_int($about['format'] ?? null) ? $about : null;
    }

    private static function mark(Project $project): string
    {
        return substr(hash('sha256', 'socket backup '.($project->config['seal_key'] ?? $project->config['jwt_secret'])), 0, 16);
    }

    /** Whether secrets in the backup, such as those of the vault, can be opened here */
    public static function isOurs(Project $project, array $about): bool
    {
        return ($about['mark'] ?? '') === self::mark($project);
    }

    // ------------------------------------------------------------------ writing

    /** @param ?\Closure(string):bool $rows says for a table whether its rows come along, for a copy of the structure. Files come only with those of storage.objects. */
    public function write(?\Closure $rows = null): array
    {
        $db = $this->project->db;
        @mkdir("{$this->folder}/rows", 0700, true);
        $about = null;
        // Every table is read as it was at one moment, while the app goes on
        $db->mysql && $db->run('set transaction isolation level repeatable read');
        $db->transaction(function () use ($db, $rows, &$about) {
            $db->mysql || $db->run('set transaction isolation level repeatable read');
            $about = $this->database($rows);
        }, 1);
        $about['files'] = $this->files($about['objects']);
        unset($about['objects']);
        $this->put('settings.json', json_encode((object) $this->project->settings, JSON_PRETTY_PRINT | Json::FLAGS));
        $about['bytes'] = array_sum(array_map(filesize(...), [...glob("{$this->folder}/rows/*") ?: [], "{$this->folder}/schema.sql.gz"]));
        // Its last file. A folder without it is a backup that did not finish.
        $this->put('backup.json', json_encode($about, JSON_PRETTY_PRINT | Json::FLAGS));

        return $about;
    }

    private function put(string $name, string $text): void
    {
        if (file_put_contents("{$this->folder}/{$name}", $text) !== strlen($text)) {
            throw new Fail(507, 'no_space', 'There is no room left on this server for a backup');
        }
        @chmod("{$this->folder}/{$name}", 0600);
    }

    private function database(?\Closure $which): array
    {
        $db = $this->project->db;
        $catalog = $this->project->catalog();
        $queues = isset($catalog->extensions['pgmq']) && ($db->mysql || ! empty($catalog->extensions['pgmq']['stands_in']));
        $schemas = [...$catalog->ownSchemas(), ...($queues ? ['pgmq'] : [])];
        $first = [];
        foreach ($catalog->extensions as $name => $item) {
            if ($name !== 'pgmq' || ! $queues) {
                $first[] = 'create extension if not exists '.Db::quote($name).(($item['schema'] ?? null) === null ? '' : ' with schema '.Db::quote($item['schema'])).';';
            }
        }
        $last = [];
        foreach (self::OPEN as $key) {
            $table = $catalog->tables[$key];
            $name = Dump::name($table['schema'], $table['name']);
            $last[] = "revoke all on {$name} from anon, authenticated;";
            foreach ($catalog->grants[$key] ?? [] as $role => $rights) {
                $rights === [] || $last[] = 'grant '.implode(', ', $rights)." on {$name} to {$role};";
            }
            foreach ($catalog->policies[$key] ?? [] as $policy) {
                $last[] = Dump::policy($table, $policy);
            }
        }
        foreach ($catalog->publication as $key) {
            $last[] = 'alter publication supabase_realtime add table '.Dump::name(...explode('.', $key, 2)).';';
        }
        $dump = new Dump($catalog);
        $this->put('schema.sql.gz', gzencode(implode("\n", $first)."\n\n".$dump->sql($schemas, afterRows: true)."\n".implode("\n", $last)."\n", 6));

        $tables = array_filter($catalog->tables, fn ($table, $key) => $table['kind'] === 'table' && ! isset($table['within']) && ! in_array($key, self::LEFT_OUT, true)
            && (in_array($table['schema'], $schemas, true) || in_array($table['schema'], ['auth', 'storage', 'cron', 'vault', 'ai', 'socket', 'supabase_migrations'], true)) && ($which === null || $which($key)), ARRAY_FILTER_USE_BOTH);
        $counts = [];
        $rows = new Rows($this->project);
        $bytes = 0;
        foreach ($tables as $key => $table) {
            $this->tell('database', ['done' => count($counts), 'total' => count($tables), 'unit' => 'tables', 'bytes' => $bytes]);
            // The part before the point names the schema, so every other sign is written as its number
            $path = "{$this->folder}/rows/".rawurlencode($key).'.ndjson.gz';
            $file = gzopen($path, 'wb6');
            $count = 0;
            foreach ($rows->pages($table) as $lines) {
                $text = implode("\n", $lines)."\n";
                if (gzwrite($file, $text) !== strlen($text)) {
                    throw new Fail(507, 'no_space', 'There is no room left on this server for a backup');
                }
                $count += count($lines);
                $bytes += strlen($text);
            }
            if (! gzclose($file)) {
                throw new Fail(507, 'no_space', 'There is no room left on this server for a backup');
            }
            $counts[$key] = $count;
        }
        $this->tell('database', ['done' => count($counts), 'total' => count($tables), 'unit' => 'tables', 'bytes' => $bytes]);
        $sequences = [];
        foreach ($db->mysql ? [] : array_keys($catalog->sequences) as $key) {
            $sequences[$key] = $db->one('select last_value, is_called from '.Dump::name(...explode('.', $key, 2)));
        }

        return [
            'format' => self::FORMAT, 'made_at' => gmdate('Y-m-d\TH:i:s\Z'), 'version' => Api::VERSION, 'ref' => $this->project->ref(), 'name' => $this->project->config['name'], 'engine' => $db->mysql ? 'mysql' : 'postgres', 'database' => $db->version, 'mark' => self::mark($this->project),
            'tables' => $counts, 'late' => $dump->late, 'sequences' => (object) $sequences,
            'catalog' => ['stored' => $catalog->stored, 'extensions' => $catalog->extensions, 'defaults' => $catalog->defaults, 'usage' => $catalog->usage, 'oids' => array_map(fn ($table) => $table['oid'], $catalog->tables)],
            'objects' => ! isset($tables['storage.objects']) ? [] : $db->all($this->project->sql("select version from {storage.objects} where place = 'disk' union select version from {storage.object_versions} where place = 'disk' and not is_delete_marker")),
            'outside' => ! isset($tables['storage.objects']) ? 0 : (int) $db->value($this->project->sql("select count(*) from {storage.objects} where place = 's3'")),
        ];
    }

    /** The files keep their place on the disk. A backup holds a second name for each, which takes no room. */
    private function files(array $objects): array
    {
        $disk = new Disk($this->project);
        $count = $bytes = $missing = 0;
        $total = count($objects);
        foreach ($objects as $index => $object) {
            $from = $disk->path($object['version']);
            $to = "{$this->folder}/files/".basename($from);
            is_dir("{$this->folder}/files") || mkdir("{$this->folder}/files", 0700);
            if (! is_file($from)) {
                $missing++;

                continue;
            }
            if (! is_file($to) && ! @link($from, $to) && ! @copy($from, $to)) {
                throw new Fail(507, 'no_space', 'There is no room left on this server for the files of the backup');
            }
            $count++;
            $bytes += (int) filesize($from);
            $index % 50 === 0 && $this->tell('files', ['done' => $index, 'total' => $total, 'unit' => 'files', 'bytes' => $bytes]);
        }
        $this->tell('files', ['done' => $count, 'total' => $total, 'unit' => 'files', 'bytes' => $bytes] + ($missing === 0 ? [] : ['note' => "{$missing} were missing on the disk already"]));

        return ['count' => $count, 'bytes' => $bytes];
    }

    // ------------------------------------------------------------------ reading

    /** Fills a project that has nothing but Socket's own empty tables */
    public function load(): void
    {
        $about = self::manifest($this->folder) ?? throw new Fail(400, 'bad_backup', 'This backup is not complete');
        $db = $this->project->db;
        if ($about['format'] > self::FORMAT) {
            throw new Fail(400, 'bad_backup', 'A newer version of Socket made this backup. Update Socket first.');
        }
        if ($about['engine'] !== ($db->mysql ? 'mysql' : 'postgres')) {
            throw new Fail(400, 'bad_backup', 'This backup is of another kind of database: '.$about['engine']);
        }
        $sql = (string) gzdecode((string) file_get_contents("{$this->folder}/schema.sql.gz"));
        $fill = function () use ($about) {
            $total = count($about['tables']);
            $done = 0;
            foreach ($about['tables'] as $key => $count) {
                $this->tell('database', ['done' => $done++, 'total' => $total, 'unit' => 'tables']);
                $found = $this->project->db->transaction(fn () => $this->rows($key), 1);
                if ($found !== $count) {
                    throw new Fail(500, 'bad_backup', "The table {$key} should have {$count} rows and has {$found}");
                }
            }
            $this->tell('database', ['done' => $total, 'total' => $total, 'unit' => 'tables']);
        };
        if ($db->mysql) {
            $applier = new Applier($this->project);
            $applier->sql($sql, false, true);
            $this->project->useCatalog(null);
            // The statements started the sequences again. Where they stood is among the rows.
            isset($about['tables']['socket.sequences']) && $db->run($this->project->sql('delete from {socket.sequences}'));
            $applier->withoutForeignKeys($fill);
        } else {
            $engine = $this->project->engine();
            (new PostgresScript($this->project, $engine))->run($sql, system: true);
            $engine->as(Caller::service(), function () use ($fill, $db, $about) {
                $keys = $db->all("select c.conname, n.nspname, r.relname from pg_constraint as c join pg_class as r on r.oid = c.conrelid join pg_namespace as n on n.oid = r.relnamespace where c.contype = 'f' and c.conparentid = 0 and not c.condeferrable");
                $change = fn (string $how) => array_map(fn ($key) => $db->raw('alter table '.Dump::name($key['nspname'], $key['relname']).' alter constraint '.Db::quote($key['conname'])." {$how}"), $keys);
                $triggers = fn (string $how) => array_map(fn ($key) => $db->raw('alter table '.Dump::name(...explode('.', $key, 2))." {$how} trigger user"), array_keys((array) $about['tables']));
                $change('deferrable initially deferred');
                $triggers('disable');
                $fill();
                foreach ($about['sequences'] as $key => $at) {
                    $db->run('select setval(?::regclass, ?::bigint, ?::boolean)', [Dump::name(...explode('.', $key, 2)), $at['last_value'], $at['is_called'] ? 'true' : 'false']);
                }
                $db->raw('set constraints all immediate');
                $change('not deferrable');
                $triggers('enable');
                foreach ($about['late'] ?? [] as $statement) {
                    $db->raw($statement);
                }
            });
        }
        // What the statements cannot say
        $catalog = $this->project->store()->load();
        foreach (['stored', 'extensions', 'defaults'] as $part) {
            $catalog->$part = $about['catalog'][$part];
        }
        $catalog->usage = $about['catalog']['usage'] ?? [];
        foreach ($about['catalog']['oids'] as $key => $number) {
            if (isset($catalog->tables[$key])) {
                $catalog->tables[$key]['oid'] = $number;
                $catalog->oid = max($catalog->oid, $number);
            }
        }
        if (! $db->mysql) {
            $catalog->print = (new \Socket\Core\Schema\Postgres($db))->print();
        }
        $this->project->store()->save($catalog);
        $this->project->useCatalog(null);
        // A backup from before package 34 holds them in the open
        (new \Socket\Core\Ai\Headers($this->project))->seal();
        (new \Socket\Core\Ai\Sealed($this->project))->seal();
        // One from before package 36 has user names with the saved queries
        (new \Socket\Core\Dashboard\Content($this->project))->claim();
        $this->bringFiles();
    }

    private function rows(string $key): int
    {
        $table = $this->project->catalog()->tables[$key] ?? throw new Fail(500, 'bad_backup', "The table {$key} was not made");
        $file = @gzopen("{$this->folder}/rows/".rawurlencode($key).'.ndjson.gz', 'rb') ?: throw new Fail(400, 'bad_backup', "The rows of {$key} are missing in this backup");
        $db = $this->project->db;
        $columns = array_filter($table['columns'], fn ($column) => $column['generated'] === null);
        $count = 0;
        try {
            $lines = [];
            $size = 0;
            while (true) {
                $line = self::line($file);
                if ($line !== null) {
                    $lines[] = $line;
                    $size += strlen($line);
                }
                if ($lines !== [] && ($line === null || $size > 2_000_000 || count($lines) >= 500)) {
                    $db->mysql ? $this->putMySql($table, $columns, $lines) : $this->putPostgres($table, $columns, $lines);
                    $count += count($lines);
                    $lines = [];
                    $size = 0;
                }
                if ($line === null) {
                    break;
                }
            }
        } finally {
            gzclose($file);
        }
        if (! $db->mysql) {
            foreach ($table['columns'] as $column) {
                if ($column['identity'] !== null) {
                    $db->run('select setval(pg_get_serial_sequence(?, ?), m.top) from (select max('.Db::quote($column['name']).') as top from '.Dump::name($table['schema'], $table['name']).') as m where m.top is not null', [Dump::name($table['schema'], $table['name']), $column['name']]);
                }
            }
        }

        return $count;
    }

    private static function line($file): ?string
    {
        $text = '';
        while (! gzeof($file)) {
            $part = gzgets($file, 1_048_576);
            if ($part === false) {
                break;
            }
            $text .= $part;
            if (str_ends_with($part, "\n")) {
                return rtrim($text, "\n");
            }
        }

        return $text === '' ? null : $text;
    }

    private function putMySql(array $table, array $columns, array $lines): void
    {
        $catalog = $this->project->catalog();
        $most = max(1, intdiv(60_000, count($columns)));
        $names = implode(', ', array_map(Db::quote(...), array_keys($columns)));
        foreach (array_chunk($lines, $most) as $part) {
            $params = [];
            foreach ($part as $line) {
                $row = Json::decode($line)->fields;
                foreach ($columns as $name => $column) {
                    $value = Values::fromJson($row[$name] ?? null, $column['type'], $catalog->enumOf($column['type']));
                    $params[] = is_bool($value) ? (int) $value : $value;
                }
            }
            $marks = '('.implode(', ', array_fill(0, count($columns), '?')).')';
            $this->project->db->run('insert into '.Db::quote($table['phys'])." ({$names}) values ".implode(', ', array_fill(0, count($part), $marks)), $params);
        }
    }

    private function putPostgres(array $table, array $columns, array $lines): void
    {
        $names = implode(', ', array_map(Db::quote(...), array_keys($columns)));
        $name = Dump::name($table['schema'], $table['name']);
        $this->project->db->run("insert into {$name} ({$names}) overriding system value select {$names} from json_populate_recordset(null::{$name}, ?::json)", ['['.implode(',', $lines).']']);
    }

    /** Files that are gone from their place come back. Those that are there stay: a file never changes under its name. */
    private function bringFiles(): void
    {
        $disk = new Disk($this->project);
        $files = glob("{$this->folder}/files/*") ?: [];
        foreach ($files as $index => $from) {
            $to = $disk->path(basename($from));
            if (! is_file($to)) {
                $disk->folder('files/'.substr(basename($from), 0, 2).'/'.substr(basename($from), 2, 2));
                if (! @link($from, $to) && ! @copy($from, $to)) {
                    throw new Fail(507, 'no_space', 'There is no room left on this server for the files of the backup');
                }
            }
            $index % 50 === 0 && $this->tell('files', ['done' => $index, 'total' => count($files), 'unit' => 'files']);
        }
        $this->tell('files', ['done' => count($files), 'total' => count($files), 'unit' => 'files']);
    }
}
