<?php

namespace Socket\Core;

use Socket\Core\Db\Db;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Store;

/**
 * One Socket project: its database, what is in it, its keys and its settings.
 *
 * The host around it (Laravel, or a WordPress plugin) makes one from its own configuration and
 * hands requests to it.
 */
final class Project
{
    private ?Catalog $catalog = null;

    private ?Engine\Engine $engine = null;

    /** Whether this request asked for a webhook, so that it is sent right after the answer */
    public bool $queued = false;

    /** Whether documents may wait to be read, so that it begins right after the answer */
    public bool $studying = false;

    /** Whether Stripe data waits to be copied, so that it goes on right after the answer */
    public bool $copying = false;

    /**
     * @param  array{ref:string,name:string,prefix:string,jwt_secret:string,anon_key:string,service_key:string,signing?:array,url:string,site_url?:string,data_dir:string}  $config
     * @param  array<string,mixed>  $settings  what the owner can change: sign-in, mail, storage
     */
    public function __construct(
        public readonly Db $db,
        /** Changes only when somebody replaces the keys of the project */
        public array $config,
        public array $settings = [],
        public readonly ?Host $host = null,
    ) {}

    public function engine(): Engine\Engine
    {
        return $this->engine ??= $this->db->mysql ? new Engine\MySqlEngine($this) : new Engine\PostgresEngine($this);
    }

    public function ref(): string
    {
        return $this->config['ref'];
    }

    /** The twenty small letters that the command line takes for a project's ID. The same ID always gives the same. */
    public static function letters(string $ref): string
    {
        if (preg_match('/^[a-z]{20}$/D', $ref)) {
            return $ref;
        }
        $letters = '';
        $digest = hash('sha256', "socket-project:{$ref}", true);
        foreach (str_split($digest) as $byte) {
            // Only whole numbers of alphabets, so that every letter is as likely as the others
            if (ord($byte) < 234) {
                $letters .= chr(97 + ord($byte) % 26);
            }
        }

        return strlen($letters) >= 20 ? substr($letters, 0, 20) : substr($letters.self::letters($ref.':'.bin2hex($digest)), 0, 20);
    }

    /** The public address of the project, without a slash at the end */
    public function url(): string
    {
        return rtrim($this->config['url'], '/');
    }

    public function setting(string $path, mixed $default = null): mixed
    {
        $value = $this->settings;
        foreach (explode('.', $path) as $key) {
            if (! is_array($value) || ! array_key_exists($key, $value)) {
                return $default;
            }
            $value = $value[$key];
        }

        return $value;
    }

    public function store(): Store
    {
        return new Store($this->db, $this->config['prefix']);
    }

    public function catalog(): Catalog
    {
        return $this->catalog ??= $this->store()->load();
    }

    public function useCatalog(?Catalog $catalog): void
    {
        $this->catalog = $catalog;
    }

    /** The database's name for a table of Socket's own, in quotes: table('auth.users') */
    public function table(string $name): string
    {
        [$schema, $table] = explode('.', $name, 2);

        return $this->db->mysql ? Db::quote(self::physical($this->config['prefix'], $schema, $table)) : Db::quote($schema).'.'.Db::quote($table);
    }

    /** SQL in which {auth.users} stands for the table */
    public function sql(string $sql): string
    {
        return preg_replace_callback('/\{([a-z_]+\.[a-z0-9_]+)\}/', fn ($m) => $this->table($m[1]), $sql);
    }

    /** The name a table has in MySQL, where all schemas share one database */
    public static function physical(string $prefix, string $schema, string $name): string
    {
        $full = $prefix.($schema === 'public' ? '' : "{$schema}__").$name;
        // Names have at most 64 characters, and may not tell big letters from small ones
        if (strlen($full) > 60 || $full !== strtolower($full) || ! preg_match('/^[a-z0-9_]+$/', $full)) {
            $full = substr(preg_replace('/[^a-z0-9_]/', '_', strtolower($full)), 0, 50).'_'.substr(hash('sha256', "{$schema}.{$name}"), 0, 8);
        }

        return $full;
    }

    public function path(string $inside = ''): string
    {
        return rtrim($this->config['data_dir'], '/').($inside === '' ? '' : '/'.$inside);
    }
}
