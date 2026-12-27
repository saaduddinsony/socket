<?php

namespace App\Socket;

use Socket\Core\Db\Db;
use Socket\Core\Db\DbError;

/** The first set-up. It runs once: afterwards nothing here answers any more. */
final class Installer
{
    /** @return list<string> the databases that both Socket and PHP on this server can talk to */
    public static function drivers(): array
    {
        $known = class_exists(\Socket\Core\Engine\PostgresEngine::class) ? ['mysql', 'pgsql'] : ['mysql'];

        return class_exists(\PDO::class) ? array_values(array_intersect($known, \PDO::getAvailableDrivers())) : [];
    }

    private const FILE = 'socket-setup-code.php';

    public function __construct(private Install $install, private Projects $projects) {}

    /** @return array{0:string,1:string} the file with the code, as the owner sees it in a file manager, and the code */
    public function code(): array
    {
        foreach ([$this->install->web => self::FILE, $this->install->root => 'system/'.self::FILE, $this->install->data => Install::shown($this->install->data).'/'.self::FILE] as $folder => $shown) {
            $path = "{$folder}/".self::FILE;
            if (is_file($path) && preg_match('/Setup code: ([A-Z2-9]{4}-[A-Z2-9]{4})/', (string) @file_get_contents($path), $m)) {
                return [$shown, $m[1]];
            }
        }
        $letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
        $code = '';
        for ($n = 0; $n < 8; $n++) {
            $code .= ($n === 4 ? '-' : '').$letters[random_int(0, strlen($letters) - 1)];
        }
        foreach ([$this->install->web => self::FILE, $this->install->root => 'system/'.self::FILE, $this->install->data => Install::shown($this->install->data).'/'.self::FILE] as $folder => $shown) {
            if (@file_put_contents("{$folder}/".self::FILE, "<?php exit; ?>\nSetup code: {$code}\n\nType it into Socket's set-up page. The file goes away by itself afterwards.\n") !== false) {
                return [$shown, $code];
            }
        }
        throw new NotWritable(rtrim($this->install->trouble() ?? 'Socket cannot write into its own folder', '.'));
    }

    public function isRight(string $code): bool
    {
        $right = hash_equals(str_replace('-', '', $this->code()[1]), strtoupper(preg_replace('/[^A-Za-z0-9]/', '', $code)));
        if (! $right) {
            sleep(1);
        }

        return $right;
    }

    /** @return list<array{name:string,ok:bool,note:string,must:bool}> */
    public function checks(): array
    {
        $checks = [];
        $add = function (string $name, bool $ok, string $note, bool $must = true) use (&$checks) {
            $checks[] = ['name' => $name, 'ok' => $ok, 'note' => $ok ? '' : $note, 'must' => $must];
        };
        $add('PHP '.PHP_VERSION, PHP_VERSION_ID >= 80300, 'Socket needs PHP 8.3 or newer.');
        foreach (['mbstring' => true, 'openssl' => true, 'curl' => true, 'json' => true] as $extension => $must) {
            if (! extension_loaded($extension)) {
                $add("PHP extension {$extension}", false, 'Switch it on under Select PHP Version, Extensions.', $must);
            }
        }
        $trouble = $this->install->trouble();
        $add('Room for settings and files', $trouble === null, (string) $trouble);
        $drivers = self::drivers();
        $add('Database driver', $drivers !== [], 'Switch on pdo_mysql (nd_pdo_mysql on some hosts) under Select PHP Version, Extensions.');
        $add('Pictures can be resized', extension_loaded('gd'), 'Without the PHP extension gd, Socket stores pictures but does not resize them.', false);
        $add('A folder for files, outside the website', ! $this->install->dataIsBelowWeb(), 'This host has no such folder, so files go into a folder inside the website whose name nobody can guess.', false);
        $add('Secure address (https)', Address::secure(), 'Open this page with https:// first. Passwords and keys would travel in the open otherwise.', false);
        $add('Large uploads', ! filter_var(ini_get('enable_post_data_reading'), FILTER_VALIDATE_BOOLEAN), 'PHP here limits uploads to '.ini_get('upload_max_filesize').'. It can take five minutes until Socket\'s own setting counts.', false);

        return $checks;
    }

    /** Tries the database. @return array{name:string,version:string} */
    public function tryDatabase(array $db): array
    {
        try {
            $connection = Db::connect($db);
        } catch (DbError $error) {
            throw new \RuntimeException(self::explain($error, $db));
        }
        $version = $connection->version;
        [$name, $least] = $connection->mysql ? ($connection->maria ? ['MariaDB', '10.6'] : ['MySQL', '8.0.16']) : ['PostgreSQL', '14'];
        if (version_compare($version, $least, '<')) {
            throw new \RuntimeException("This database is {$name} {$version}. Socket needs {$least} or newer. Ask your host to update it, or use another database.");
        }
        if (! $connection->mysql && $connection->value('select rolsuper or rolbypassrls from pg_roles where rolname = current_user')) {
            throw new \RuntimeException('This database user may pass by every access rule. Make an ordinary user for Socket, without SUPERUSER and BYPASSRLS.');
        }
        $table = 'socket_try_'.bin2hex(random_bytes(4));
        try {
            $connection->run("create table {$table} (id int primary key)");
            $connection->run("alter table {$table} add column more int");
            $connection->run("create index {$table}_i on {$table} (more)");
            $connection->run("drop table {$table}");
        } catch (DbError $error) {
            throw new \RuntimeException('The database user may not make or change tables. In your control panel, give the user ALL PRIVILEGES on this database. The database said: '.$error->getMessage());
        }

        return ['name' => $name, 'version' => $version];
    }

    private static function explain(DbError $error, array $db): string
    {
        $text = $error->getMessage();

        return match (true) {
            str_contains($text, '1045') || str_contains($text, 'password authentication failed') => 'The user name or password of the database is not right. On cPanel the user name starts with your account name, as in "account_socket".',
            str_contains($text, '1044') => 'This user has no rights on that database. In cPanel, open MySQL Databases and add the user to the database with ALL PRIVILEGES.',
            str_contains($text, '1049') || str_contains($text, 'does not exist') => "There is no database \"{$db['database']}\". On cPanel its name starts with your account name, as in \"account_socket\".",
            str_contains($text, '2002') || str_contains($text, 'could not translate') || str_contains($text, 'Connection refused') => 'The database server did not answer. On most hosts its address is "localhost".',
            default => 'The database refused: '.$text,
        };
    }

    public function run(array $db, string $username, string $password): void
    {
        $lock = @fopen($this->install->path('install.lock'), 'c');
        if (! $lock) {
            throw new \RuntimeException((string) $this->install->trouble());
        }
        if (! flock($lock, LOCK_EX | LOCK_NB)) {
            throw new \RuntimeException('The set-up is running already');
        }
        if ($this->install->done()) {
            throw new \RuntimeException('Socket is installed already');
        }
        if (($trouble = $this->install->trouble() ?? Exposure::found($this->install)) !== null) {
            throw new \RuntimeException($trouble);
        }
        $this->tryDatabase($db);
        @set_time_limit(300);
        ignore_user_abort(true);
        $this->install->change(fn () => [
            'app_key' => base64_encode(random_bytes(32)), 'url' => Address::seen(), 'installed_at' => gmdate('c'), 'db' => $db,
            'login' => ['username' => $username, 'password' => password_hash($password, PASSWORD_BCRYPT, ['cost' => 12]), 'totp' => null, 'codes' => []],
            'cron_token' => bin2hex(random_bytes(20)), 'users' => [], 'projects' => [],
        ]);
        try {
            $this->projects->create('Default project', 'default');
        } catch (\Throwable $error) {
            // Not half installed: the owner can correct the form and try again
            @unlink($this->install->path('config.php'));
            $this->install->remember();
            throw $error;
        }
        $this->install->remember();
        Exposure::clean($this->install);
        foreach ([$this->install->web, $this->install->root, $this->install->data] as $folder) {
            @unlink("{$folder}/".self::FILE);
        }
    }
}
