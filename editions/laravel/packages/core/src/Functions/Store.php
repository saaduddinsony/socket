<?php

namespace Socket\Core\Functions;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Jobs\CronLine;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Server functions: their files, secrets, schedules and logs. */
final class Store
{
    public const SLUG = '/^[A-Za-z][A-Za-z0-9_-]{0,62}$/';

    private const RESERVED = ['new', 'secrets', 'runtime', 'logs', 'status', 'items'];

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    private static function wrong(string $why): Fail
    {
        return new Fail(400, 'invalid_input', $why);
    }

    // ------------------------------------------------------------------ checks

    private static function slug(mixed $slug): string
    {
        if (! is_string($slug) || ! preg_match(self::SLUG.'D', $slug)) {
            throw self::wrong('A function name starts with a letter and has up to 63 letters, digits, "-" and "_"');
        }
        if (in_array(strtolower($slug), self::RESERVED, true)) {
            throw self::wrong("\"{$slug}\" is a name Socket uses itself. Choose another one.");
        }

        return $slug;
    }

    private static function safePath(mixed $path): bool
    {
        if (! is_string($path) || $path === '' || strlen($path) > 200) {
            return false;
        }
        foreach (explode('/', $path) as $part) {
            if (! preg_match('/^[A-Za-z0-9._@+-]+$/D', $part) || $part === '.' || $part === '..') {
                return false;
            }
        }

        return true;
    }

    private static function entrypoint(mixed $entry): string
    {
        if ($entry === null || $entry === '') {
            return 'index.ts';
        }
        if (! self::safePath($entry) || ! preg_match('/\.(ts|tsx|js|jsx|mjs|mts|php)$/D', $entry)) {
            throw self::wrong('The start file must be a TypeScript, JavaScript or PHP file');
        }

        return $entry;
    }

    /** @return array<string,string> */
    private static function files(mixed $files, string $entry): array
    {
        $files = $files instanceof \stdClass ? get_object_vars($files) : $files;
        if (! is_array($files) || $files === [] || count($files) > 100) {
            throw self::wrong($files === [] ? 'A function needs at least one file' : 'Send the files of the function, up to 100, as { "path": "content" }');
        }
        $total = 0;
        foreach ($files as $path => $content) {
            if (! self::safePath((string) $path)) {
                throw self::wrong("\"{$path}\" is not a usable file path. Use letters, digits, \".\", \"_\", \"-\" and \"/\" for folders.");
            }
            if (! is_string($content)) {
                throw self::wrong("\"{$path}\" has no text content");
            }
            if (strlen($content) > 524_288) {
                throw self::wrong("\"{$path}\" is larger than 512 KB");
            }
            $total += strlen($content);
        }
        if ($total > 4_194_304) {
            throw self::wrong('The files are larger than 4 MB together');
        }
        if (! isset($files[$entry])) {
            throw self::wrong("The start file \"{$entry}\" is not among the files");
        }

        return $files;
    }

    // ------------------------------------------------------------------ functions

    private static function show(array $row, bool $files): array
    {
        $all = Json::arrays($row['files']);

        return ['id' => $row['id'], 'slug' => $row['slug'], 'name' => $row['name'], 'verify_jwt' => (bool) $row['verify_jwt'], 'entrypoint' => $row['entrypoint'], 'version' => (int) $row['version'], 'file_count' => count($all),
            'created_at' => Time::zulu($row['created_at']), 'updated_at' => Time::zulu($row['updated_at'])] + ($files ? ['files' => (object) $all] : []);
    }

    public function all(): array
    {
        return array_map(fn ($row) => self::show($row, false), $this->own->all('socket.functions', [], 'slug'));
    }

    public function row(string $slug): ?array
    {
        return preg_match(self::SLUG.'D', $slug) ? $this->own->one('socket.functions', ['slug' => $slug]) : null;
    }

    public function get(string $slug): ?array
    {
        $row = $this->row($slug);

        return $row === null ? null : self::show($row, true);
    }

    private static function name(mixed $name, string $fallback): string
    {
        if ($name === null || $name === '') {
            return $fallback;
        }
        if (! is_string($name) || trim($name) === '' || mb_strlen($name) > 120) {
            throw self::wrong('A display name has up to 120 characters');
        }

        return trim($name);
    }

    /**
     * PHP may read all that this installation holds. So only an owner writes it, signed in to the dashboard:
     * no other person, no token and no key of a project.
     */
    private static function guard(bool $owner, string ...$entries): void
    {
        foreach ($entries as $entry) {
            if (! $owner && Runner::isPhp(['entrypoint' => $entry])) {
                throw new Fail(403, 'owner_only', 'Only an owner writes or changes functions in PHP, signed in to the dashboard, because such a function can read everything that this installation holds. Everybody else writes functions in TypeScript.');
            }
        }
    }

    /** What somebody sent, as it is kept. @return array{slug:string,name:string,verify_jwt:bool,entrypoint:string,files:array<string,string>} */
    public static function check(array $input): array
    {
        $slug = self::slug($input['slug'] ?? null);
        $entry = self::entrypoint($input['entrypoint'] ?? null);

        return ['slug' => $slug, 'name' => self::name($input['name'] ?? null, $slug), 'verify_jwt' => ($input['verify_jwt'] ?? true) !== false, 'entrypoint' => $entry, 'files' => self::files($input['files'] ?? null, $entry)];
    }

    public function create(array $input, bool $owner = false): array
    {
        $one = self::check($input);
        self::guard($owner, $one['entrypoint']);
        if ($this->row($one['slug']) !== null) {
            throw self::wrong("There is already a function \"{$one['slug']}\"");
        }
        $this->own->insert('socket.functions', ['id' => Uuid::v4(), 'files' => Json::encode((object) $one['files'])] + $one);

        return $this->get($one['slug']);
    }

    public function update(string $slug, array $input, bool $owner = false): ?array
    {
        $row = $this->row($slug);
        if ($row === null) {
            return null;
        }
        $entry = array_key_exists('entrypoint', $input) ? self::entrypoint($input['entrypoint']) : $row['entrypoint'];
        self::guard($owner, $entry, (string) $row['entrypoint']);
        $old = Json::arrays($row['files']);
        $files = array_key_exists('files', $input) || $entry !== $row['entrypoint'] ? self::files($input['files'] ?? $old, $entry) : $old;
        $changed = $files !== $old || $entry !== $row['entrypoint'];
        $this->own->update('socket.functions', ['slug' => $slug], [
            'name' => self::name($input['name'] ?? null, $row['name']), 'verify_jwt' => is_bool($input['verify_jwt'] ?? null) ? $input['verify_jwt'] : (bool) $row['verify_jwt'],
            'entrypoint' => $entry, 'files' => Json::encode((object) $files), 'version' => (int) $row['version'] + ($changed ? 1 : 0), 'updated_at' => Time::now(),
        ]);

        return $this->get($slug);
    }

    public function delete(string $slug): bool
    {
        if ($this->row($slug) === null) {
            return false;
        }
        $this->own->delete('socket.function_schedules', ['slug' => $slug]);
        $this->own->delete('socket.functions', ['slug' => $slug]);

        return true;
    }

    // ------------------------------------------------------------------ secrets

    public function secrets(): array
    {
        return array_map(fn ($row) => ['name' => $row['name'], 'updated_at' => Time::zulu($row['updated_at'])], $this->own->all('socket.function_secrets', [], 'name'));
    }

    public function setSecrets(mixed $list): array
    {
        if (! is_array($list) || $list === []) {
            throw self::wrong('Send the secrets as [{ "name": "...", "value": "..." }]');
        }
        $ready = [];
        foreach ($list as $item) {
            $item = (array) $item;
            $name = $item['name'] ?? null;
            $value = $item['value'] ?? null;
            if (! is_string($name) || ! preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,127}$/D', $name)) {
                throw self::wrong('A secret name has letters, digits and "_" and does not start with a digit');
            }
            if (preg_match('/^(SUPABASE_|SOCKET_|SB_|DENO_)/', $name)) {
                throw self::wrong("\"{$name}\" is set by Socket. Names starting with SUPABASE_, SOCKET_, SB_ or DENO_ are taken.");
            }
            if (! is_string($value) || $value === '' || strlen($value) > 32_768) {
                throw self::wrong("The secret \"{$name}\" has no value, or one larger than 32 KB");
            }
            $ready[$name] = $value;
        }
        $there = array_column($this->secrets(), 'name');
        if (count(array_unique([...$there, ...array_keys($ready)])) > 200) {
            throw self::wrong('A project can have up to 200 secrets');
        }
        foreach ($ready as $name => $value) {
            $sealed = ['value' => Seal::close($this->project, "function-secret:{$name}", $value), 'updated_at' => Time::now()];
            in_array($name, $there, true) ? $this->own->update('socket.function_secrets', ['name' => $name], $sealed) : $this->own->insert('socket.function_secrets', ['name' => $name] + $sealed);
        }

        return $this->secrets();
    }

    public function deleteSecrets(mixed $names): array
    {
        if (! is_array($names) || array_filter($names, fn ($name) => ! is_string($name)) !== []) {
            throw self::wrong('Send the names of the secrets to remove as a list');
        }
        if ($names !== []) {
            $this->own->delete('socket.function_secrets', ['name' => array_values($names)]);
        }

        return $this->secrets();
    }

    /** What a function reads as its environment. @return array<string,string> */
    public function environment(): array
    {
        $secrets = [];
        foreach ($this->own->all('socket.function_secrets') as $row) {
            $value = Seal::open($this->project, "function-secret:{$row['name']}", $row['value']);
            if ($value !== null) {
                $secrets[$row['name']] = $value;
            }
        }

        return $secrets + ['SUPABASE_URL' => $this->project->url(), 'SUPABASE_ANON_KEY' => $this->project->config['anon_key'], 'SUPABASE_SERVICE_ROLE_KEY' => $this->project->config['service_key'], 'SOCKET_PROJECT_REF' => $this->project->ref()];
    }

    // ------------------------------------------------------------------ schedules

    private static function showSchedule(array $row): array
    {
        return ['id' => $row['id'], 'slug' => $row['slug'], 'cron' => $row['cron'], 'body' => $row['body'] === null ? null : Json::decode($row['body']), 'enabled' => (bool) $row['enabled'], 'last_run_at' => Time::zulu($row['last_run_at']),
            'last_status' => $row['last_status'] === null ? null : (int) $row['last_status'], 'last_error' => $row['last_error'], 'created_at' => Time::zulu($row['created_at'])];
    }

    public function schedules(?string $slug = null): array
    {
        return array_map(self::showSchedule(...), $this->own->all('socket.function_schedules', $slug === null ? [] : ['slug' => $slug], 'created_at'));
    }

    private static function cron(mixed $line): string
    {
        $line = is_string($line) ? preg_replace('/\s+/', ' ', trim($line)) : '';
        if (count(explode(' ', $line)) !== 5) {
            throw self::wrong('A schedule has five fields: minute, hour, day of month, month and day of week');
        }
        try {
            CronLine::parse($line);
        } catch (\Socket\Core\Sql\SqlError) {
            throw self::wrong("\"{$line}\" is not a schedule Socket can read");
        }

        return $line;
    }

    public function addSchedule(string $slug, array $input): array
    {
        if ($this->row($slug) === null) {
            throw new Fail(404, 'not_found', "There is no function \"{$slug}\"");
        }
        if (count($this->own->all('socket.function_schedules', ['slug' => $slug])) >= 20) {
            throw self::wrong('A function can have up to 20 schedules');
        }
        $id = Uuid::v4();
        $this->own->insert('socket.function_schedules', ['id' => $id, 'slug' => $slug, 'cron' => self::cron($input['cron'] ?? null), 'body' => isset($input['body']) ? Json::encode($input['body']) : null, 'enabled' => ($input['enabled'] ?? true) !== false]);

        return self::showSchedule($this->own->one('socket.function_schedules', ['id' => $id]));
    }

    public function changeSchedule(string $id, array $input): ?array
    {
        $row = Uuid::normal($id) === null ? null : $this->own->one('socket.function_schedules', ['id' => $id]);
        if ($row === null) {
            return null;
        }
        $set = [];
        if (array_key_exists('cron', $input)) {
            $set['cron'] = self::cron($input['cron']);
        }
        if (array_key_exists('body', $input)) {
            $set['body'] = $input['body'] === null ? null : Json::encode($input['body']);
        }
        if (is_bool($input['enabled'] ?? null)) {
            $set['enabled'] = $input['enabled'];
        }
        if ($set !== []) {
            $this->own->update('socket.function_schedules', ['id' => $id], $set);
        }

        return self::showSchedule($this->own->one('socket.function_schedules', ['id' => $id]));
    }

    public function deleteSchedule(string $id): bool
    {
        if (Uuid::normal($id) === null || $this->own->one('socket.function_schedules', ['id' => $id]) === null) {
            return false;
        }
        $this->own->delete('socket.function_schedules', ['id' => $id]);

        return true;
    }

    // ------------------------------------------------------------------ logs

    public function log(string $slug, string $kind, string $level, string $message, ?int $status = null, ?int $ms = null, ?string $run = null): void
    {
        $this->project->db->run($this->project->sql('insert into {socket.function_logs} (slug, at, kind, level, message, status, duration_ms, execution_id) values (?, ?, ?, ?, ?, ?, ?, ?)'),
            [$slug, Time::now(), $kind, $level, mb_substr(mb_scrub($message), 0, 8000), $status, $ms, $run]);
    }

    public function logs(string $slug, int $limit = 100, ?int $before = null, ?string $level = null): array
    {
        $rows = $this->project->db->all($this->project->sql('select * from {socket.function_logs} where slug = ?'.($before === null ? '' : ' and id < ?').($level === null ? '' : ' and level = ?').' order by id desc limit '.min(500, max(1, $limit))),
            array_values(array_filter([$slug, $before, $level], fn ($part) => $part !== null)));

        return array_map(fn ($row) => ['id' => (string) $row['id'], 'at' => Time::zulu($row['at']), 'status' => $row['status'] === null ? null : (int) $row['status'], 'duration_ms' => $row['duration_ms'] === null ? null : (int) $row['duration_ms']] + $row, $rows);
    }

    public function tidy(): void
    {
        $db = $this->project->db;
        $db->exec($this->project->sql('delete from {socket.function_logs} where at < ?'), [Time::in(-7 * 86_400)]);
        $edge = $db->value($this->project->sql('select id from {socket.function_logs} order by id desc limit 1 offset 20000'));
        if ($edge !== null) {
            $db->exec($this->project->sql('delete from {socket.function_logs} where id <= ?'), [$edge]);
        }
    }

    // ------------------------------------------------------------------ files on the disk

    /**
     * What an owner allowed. PHP may do all that the hosting account may, in every project, so a function
     * in PHP runs only as an owner saved it. This stands in the project's settings, out of reach of SQL.
     */
    public static function fingerprint(array $row): string
    {
        $files = Json::arrays($row['files']);
        ksort($files);

        return hash('sha256', serialize([$row['slug'], $row['entrypoint'], $files]));
    }

    public function isAllowed(array $row): bool
    {
        $allowed = $this->project->setting('functions.allowed')[$row['slug']] ?? null;

        return is_string($allowed) && hash_equals($allowed, self::fingerprint($row));
    }

    /** Puts the files of a version in a folder of their own, once */
    public function unpack(array $row): string
    {
        // The table can be written by whoever may write SQL. Nothing it says leads out of the folder.
        self::files(Json::arrays($row['files']), self::entrypoint($row['entrypoint']));
        $folder = $this->project->path('functions/'.$row['slug'].'-'.(int) $row['version'].'-'.self::fingerprint($row));
        if (is_dir($folder)) {
            return $folder;
        }
        $temporary = $folder.'.'.bin2hex(random_bytes(4));
        foreach (Json::arrays($row['files']) as $path => $content) {
            $to = "{$temporary}/{$path}";
            if (! is_dir(dirname($to)) && ! @mkdir(dirname($to), 0700, true)) {
                throw new Fail(500, 'internal', 'The folder for functions cannot be written');
            }
            file_put_contents($to, $content);
        }
        if (! @rename($temporary, $folder)) {
            self::wipe($temporary);
        }
        foreach (glob($this->project->path("functions/{$row['slug']}-*"), GLOB_ONLYDIR) ?: [] as $other) {
            if ($other !== $folder && preg_match('/^'.preg_quote($row['slug'], '/').'-\d+-[0-9a-f]{16,64}$/', basename($other)) && filemtime($other) < time() - 600) {
                self::wipe($other);
            }
        }

        return $folder;
    }

    private static function wipe(string $folder): void
    {
        foreach (array_diff(@scandir($folder) ?: [], ['.', '..']) as $name) {
            $path = "{$folder}/{$name}";
            is_dir($path) && ! is_link($path) ? self::wipe($path) : @unlink($path);
        }
        @rmdir($folder);
    }
}
