<?php

namespace App\Socket;

use Socket\Core\Db\Db;
use Socket\Core\Project;
use Socket\Core\Schema\Setup;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Outside;

/** The projects of this install. They share one database, each with names of its own, or have one each. */
final class Projects
{
    /** @var array<string,Project> */
    private array $made = [];

    /** @var array<string,Db> */
    private array $connections = [];

    public function __construct(private Install $install) {}

    /** @return list<array> as the settings hold them */
    public function all(): array
    {
        return array_values($this->install->get('projects', []));
    }

    public function has(string $ref): bool
    {
        return isset($this->install->get('projects', [])[$ref]);
    }

    public function db(array $project): Db
    {
        $config = $project['db'] ?? $this->install->get('db');

        return $this->connections[json_encode($config)] ??= Db::connect($config);
    }

    public function find(string $ref): ?Project
    {
        $entry = $this->install->get('projects', [])[$ref] ?? null;
        if ($entry === null) {
            return null;
        }

        return $this->made[$ref] ??= $this->make($entry);
    }

    private function make(array $entry): Project
    {
        $ref = $entry['ref'];
        $folder = $this->install->path("projects/{$ref}");
        Outside::$allowed = $this->install->get('allowed_inside', []);
        $base = $this->install->get('url');
        $project = new Project($this->db($entry), [
            'ref' => $ref, 'name' => $entry['name'], 'prefix' => $entry['prefix'], 'jwt_secret' => $entry['jwt_secret'], 'anon_key' => $entry['anon_key'], 'service_key' => $entry['service_key'],
            'seal_key' => $this->install->get('app_key'), 'url' => $ref === 'default' ? $base : "{$base}/projects/{$ref}", 'data_dir' => $folder, 'id' => crc32($ref), 'created_at' => $entry['created_at'],
        ], Install::read("{$folder}/settings.php") ?? [], new Host($this->install));
        if (($entry['step'] ?? 0) < self::latest() || (! $project->db->mysql && ($entry['helpers'] ?? '') !== self::helpers())) {
            // The first request after a new version was uploaded brings the tables up to date
            $step = Setup::bring($project);
            $this->install->change(function (array $config) use ($ref, $step) {
                $config['projects'][$ref]['step'] = $step;
                $config['projects'][$ref]['helpers'] = self::helpers();

                return $config;
            });
        }

        return $project;
    }

    private static function latest(): int
    {
        static $latest;

        return $latest ??= Setup::latest();
    }

    /** Which functions of Socket's a Postgres database has. A new version may bring others without a new table. */
    private static function helpers(): string
    {
        static $helpers;

        return $helpers ??= substr(hash('sha256', \Socket\Core\Support\Resource::text('postgres.sql')), 0, 12);
    }

    /** @param ?array $db a database of its own @return string its ref */
    public function create(string $name, ?string $ref = null, ?array $db = null): string
    {
        $ref ??= $this->freeRef();
        $db ??= $this->ownDatabase($ref);
        $secret = bin2hex(random_bytes(32));
        $key = fn (string $role) => Jwt::sign(['role' => $role, 'iss' => 'socket', 'ref' => $ref, 'iat' => time(), 'exp' => time() + 10 * 365 * 86_400], $secret);
        $taken = array_column($this->all(), 'prefix');
        do {
            $prefix = 's'.substr(str_shuffle('abcdefghijkmnpqrstuvwxyz'), 0, 3).'_';
        } while (in_array($prefix, $taken, true));
        $entry = ['ref' => $ref, 'name' => $name, 'prefix' => $prefix, 'jwt_secret' => $secret, 'anon_key' => $key('anon'), 'service_key' => $key('service_role'), 'created_at' => gmdate('c'), 'step' => 0] + ($db === null ? [] : ['db' => $db]);
        @mkdir($this->install->path("projects/{$ref}"), 0700, true);
        $config = fn () => $this->install->change(function (array $config) use ($ref, $entry) {
            $config['projects'][$ref] = $entry;

            return $config;
        });
        $config();
        try {
            $this->find($ref);
        } catch (\Throwable $error) {
            // A project that could not be made leaves no trace in the list
            unset($this->made[$ref]);
            $this->install->change(function (array $config) use ($ref) {
                unset($config['projects'][$ref]);

                return $config;
            });
            throw $error;
        }

        return $ref;
    }

    /** On Postgres the names of a project's schemas are fixed, so each project after the first has a database of its own */
    private function ownDatabase(string $ref): ?array
    {
        $main = $this->install->get('db');
        if ($main['driver'] !== 'pgsql' || $this->all() === []) {
            return null;
        }
        $db = Db::connect($main);
        $name = substr($main['database'], 0, 40).'_'.str_replace('-', '_', $ref);
        if (! $db->value('select rolcreatedb from pg_roles where rolname = current_user')) {
            throw new \Socket\Core\Fail(400, 'no_database', 'On Postgres each project has a database of its own, and this database user may not make one. Ask your host for the right CREATEDB, or install Socket a second time in another folder with another database.');
        }
        if ($db->value('select count(*) from pg_database where datname = ?', [$name])) {
            throw new \Socket\Core\Fail(409, 'taken', "There is a database \"{$name}\" already. Choose another project ID.");
        }
        $db->raw('create database '.Db::quote($name));

        return ['database' => $name] + $main;
    }

    private function freeRef(): string
    {
        do {
            $ref = '';
            for ($n = 0; $n < 20; $n++) {
                $ref .= chr(97 + random_int(0, 25));
            }
        } while ($this->has($ref));

        return $ref;
    }

    /** Takes a project out of the list. Its tables and files go too, since the owner asked for exactly that. */
    public function remove(string $ref): void
    {
        $project = $this->find($ref) ?? throw new \Socket\Core\Fail(404, 'not_found', 'Project not found');
        \Socket\Core\Schema\Setup::remove($project);
        $this->install->change(function (array $config) use ($ref) {
            unset($config['projects'][$ref]);

            return $config;
        });
        // The files are set aside, not wiped: a mistake can be put right by hand
        @rename($this->install->path("projects/{$ref}"), $this->install->path('projects/removed-'.$ref.'-'.gmdate('Ymd-His')));
        $this->forget($ref);
    }

    public function forget(string $ref): void
    {
        unset($this->made[$ref]);
    }
}
