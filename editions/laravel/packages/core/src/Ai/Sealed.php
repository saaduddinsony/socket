<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Uuid;

/**
 * The headers of an owner's own tools, of hooks and of requests in a workflow, and the secrets of webhooks. They often
 * hold a key, so they lie sealed within the config around them, and the API shows their names only. They are sealed for
 * one address: whoever changes the address, also with SQL, does not get them sent there.
 *
 * Headers that say nothing secret stay readable, and in a workflow so does a value that only refers to another block.
 * What stands there in the open, as until package 36, still works and is sealed by an update or a restore.
 */
final class Sealed
{
    public const MASK = Settings::MASK;

    private const MARK = 'sealed:';

    /** What of a config says where its headers go */
    private const ADDRESS = ['tool' => 'endpoint', 'hook' => 'url', 'block' => 'url'];

    private const HARMLESS = ['accept', 'accept-charset', 'accept-encoding', 'accept-language', 'cache-control', 'content-language', 'content-type', 'pragma', 'prefer', 'user-agent'];

    public function __construct(private Project $project) {}

    public static function is(mixed $value): bool
    {
        return is_string($value) && str_starts_with($value, self::MARK.'v1:');
    }

    private static function readable(string $kind, string $name, string $value): bool
    {
        if ($value === '' || in_array(strtolower(trim($name)), self::HARMLESS, true)) {
            return true;
        }
        $left = $kind === 'block' ? preg_replace(Flow\Outputs::WORDS, '', $value, -1, $count) : $value;

        return $kind === 'block' && $count > 0 && preg_match('/^\s*(basic|bearer|token|api-?key)?[\s:=]*$/iD', (string) $left);
    }

    /** The part of an address that says who gets the headers. One with something to fill in counts as it is written. */
    private static function place(string $url): string
    {
        if (! preg_match('~^(https?)://([a-z0-9._-]+|\[[0-9a-f:.]+\])(?::(\d+))?(?=[/?#]|$)~iD', trim($url), $m)) {
            return 'as written: '.trim($url);
        }
        $scheme = strtolower($m[1]);

        return "{$scheme}://".strtolower($m[2]).':'.($m[3] ?? ($scheme === 'https' ? 443 : 80));
    }

    private static function purpose(string $kind, string $id, string $place): string
    {
        return "headers of a {$kind}:{$id}:{$place}";
    }

    /**
     * Headers as an object, or as the rows of the editor's table.
     *
     * @param  \Closure(string,string,int):string  $do  name, value and place among the rows (-1 in an object), to the new value
     */
    private static function each(mixed $headers, \Closure $do): mixed
    {
        $rows = json_decode(is_string($headers) ? $headers : Sessions::json($headers), true);
        $made = $rows;
        $at = 0;
        foreach (is_array($rows) ? $rows : [] as $name => $row) {
            $cells = is_array($row) && is_array($row['cells'] ?? null);
            $value = $cells ? $row['cells']['Value'] ?? '' : (is_array($row) && isset($row['key']) ? $row['value'] ?? '' : $row);
            if (is_scalar($value)) {
                $name = $cells ? $row['cells']['Key'] ?? '' : (is_array($row) ? $row['key'] : $name);
                $text = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
                $new = $do(is_scalar($name) ? (string) $name : '', $text, array_is_list($rows) ? $at : -1);
                if ($new !== $text) {
                    $key = array_keys($rows)[$at];
                    $cells ? $made[$key]['cells']['Value'] = $new : (is_array($row) ? $made[$key]['value'] = $new : $made[$key] = $new);
                }
            }
            $at++;
        }

        return $made === $rows ? $headers : $made;
    }

    /** @return list<array{0:string,1:string,2:int}> */
    private static function rows(mixed $headers): array
    {
        $rows = [];
        self::each($headers, function (string $name, string $value, int $at) use (&$rows) {
            $rows[] = [strtolower(trim($name)), $value, $at];

            return $value;
        });

        return $rows;
    }

    private static function again(string $why): never
    {
        throw new Fail(400, 'bad_request', $why);
    }

    /**
     * What the database holds for a config that somebody sends. A value that came back masked stays what it was.
     *
     * A tool or a hook is refused when that cannot be. The editor of workflows saves while somebody types, so there
     * the value stays sealed for the address it was entered for, and a run says what is missing.
     *
     * @param  string  $id  of the tool, the hook or the workflow
     * @param  ?string  $before  the config as it was
     * @param  list<string>  $others  other blocks of the workflow, for a block that was copied from one of them
     */
    public function close(string $kind, string $id, string $config, ?string $before = null, array $others = []): string
    {
        $made = json_decode($config);
        if (! $made instanceof \stdClass || empty($made->headers)) {
            return $config;
        }
        $url = fn (mixed $one) => is_string($one = $one->{self::ADDRESS[$kind]} ?? null) ? $one : '';
        $purpose = self::purpose($kind, $id, $place = self::place($url($made)));
        $old = json_decode($before ?? 'null');
        $was = self::place($url($old));
        $left = self::rows($old->headers ?? null);
        $names = array_column(self::rows($made->headers), 0);
        $take = function (string $name, int $at) use (&$left, $names): ?string {
            foreach ([fn ($row) => $row[0] === $name, fn ($row) => $at >= 0 && $row[2] === $at && ! in_array($row[0], $names, true)] as $fits) {
                foreach ($left as $key => $row) {
                    if ($fits($row)) {
                        unset($left[$key]);

                        return $row[1];
                    }
                }
            }

            return null;
        };
        $headers = self::each($made->headers, function (string $name, string $value, int $at) use ($kind, $id, $purpose, $place, $was, $take, $url, $others) {
            $low = strtolower(trim($name));
            if ($value !== self::MASK) {
                $take($low, $at);

                return self::readable($kind, $name, $value) ? $value : self::MARK.Seal::close($this->project, $purpose, $value);
            }
            $kept = $take($low, $at);
            if ($kept === null || $kept === self::MASK) {
                $kind === 'block' || self::again("headers: enter the value of {$name}");
                $found = [];
                foreach ($others as $other) {
                    $other = json_decode($other);
                    foreach (self::place($url($other)) === $place ? self::rows($other->headers ?? null) : [] as [$as, $is]) {
                        $is = $as !== $low || $is === self::MASK ? null : (self::is($is) ? $this->open($purpose, $is) : $is);
                        $is === null || $found[$is] = true;
                    }
                }

                // Two different ones: nobody knows which was meant
                return count($found) === 1 ? self::MARK.Seal::close($this->project, $purpose, (string) array_key_first($found)) : self::MASK;
            }
            if ($kind !== 'block') {
                $was === $place || self::again('The headers were entered for another address. Enter their values again for the new one, or leave them out with "headers": {}');
                ! self::is($kept) || $this->open($purpose, $kept) !== null || self::again('The values of the headers cannot be read any more. Enter them again');
            }

            return self::is($kept) ? $kept : self::MARK.Seal::close($this->project, self::purpose($kind, $id, $was), $kept);
        });
        if ($headers === $made->headers) {
            return $config;
        }
        $made->headers = $headers;

        return Sessions::json($made);
    }

    private function open(string $purpose, string $sealed): ?string
    {
        return Seal::open($this->project, $purpose, substr($sealed, strlen(self::MARK)));
    }

    /** The config as the API shows it */
    public static function shown(string $kind, mixed $config): mixed
    {
        if ($config instanceof \stdClass && ! empty($config->headers)) {
            $config->headers = self::each($config->headers, fn (string $name, string $value) => self::is($value) || ! self::readable($kind, $name, $value) ? self::MASK : $value);
        }

        return $config;
    }

    /** The config for a request, which does not go out without its headers */
    public function needed(string $kind, string $id, array $config): array
    {
        if (empty($config['headers'])) {
            return $config;
        }
        $url = $config[self::ADDRESS[$kind]] ?? '';
        $purpose = self::purpose($kind, $id, self::place(is_string($url) ? $url : ''));
        $config['headers'] = self::each($config['headers'], function (string $name, string $value) use ($purpose) {
            $value !== self::MASK || throw new \RuntimeException("Enter the value of the header \"{$name}\" again");

            return self::is($value) ? $this->open($purpose, $value) ?? throw new \RuntimeException("The value of the header \"{$name}\" cannot be read, because the address was changed or the data comes from another installation. Enter it again.") : $value;
        });

        return $config;
    }

    /** @param list<array> $rows of ai.hooks @return list<array> as Hooks takes them */
    public function hooks(array $rows): array
    {
        return array_map(function (array $row) {
            $row['config'] = json_decode($row['config'], true) ?: [];
            try {
                $row['type'] === 'http' && $row['config'] = $this->needed('hook', $row['id'], $row['config']);
            } catch (\RuntimeException $error) {
                $row['wrong'] = $error->getMessage();
            }

            return $row;
        }, $rows);
    }

    // ------------------------------------------------------------------ webhooks of workflows

    /** Its editor shows the secret, because whoever sets up the other side has to copy it */
    public function webhook(string $workflow, string $config, ?string $before = null): string
    {
        $made = json_decode($config);
        $secret = $made->webhook_secret ?? null;
        $hook = self::hook($made->webhook_id ?? null);
        if ($secret === '' && $before !== null && self::is($old = json_decode($before)->webhook_secret ?? null) && $this->secret($workflow, $hook, $old) === null) {
            // It came from another installation, and the editor has no button for a new one
            $secret = Uuid::v4();
        }
        if (! is_string($secret) || $secret === '') {
            return $config;
        }
        $made->webhook_secret = self::MARK.Seal::close($this->project, "webhook:{$workflow}:{$hook}", $secret);

        return Sessions::json($made);
    }

    private static function hook(mixed $id): string
    {
        return is_string($id) ? Uuid::normal($id) ?? '' : '';
    }

    public function secret(string $workflow, mixed $hook, mixed $held): ?string
    {
        return self::is($held) ? $this->open("webhook:{$workflow}:".self::hook($hook), $held) : (is_string($held) ? $held : null);
    }

    // ------------------------------------------------------------------ whole texts

    /** What the editor looked like before a change of the Copilot, with whatever stood in it */
    public function text(string $purpose, string $text): string
    {
        return Sessions::json(self::MARK.Seal::close($this->project, "text:{$purpose}", $text));
    }

    public function read(string $purpose, ?string $held): ?string
    {
        $value = json_decode($held ?? 'null');

        return self::is($value) ? $this->open("text:{$purpose}", $value) : $held;
    }

    // ------------------------------------------------------------------ after an update or a restore

    /** Seals what stands in the open */
    public function seal(): void
    {
        $own = new Own($this->project);
        $this->project->db->transaction(function () use ($own) {
            $put = function (string $table, array $match, string $field, string $was, string $now) use ($own) {
                $was === $now || $own->update($table, $match, [$field => $now]);
            };
            foreach (['ai.tools' => 'tool', 'ai.hooks' => 'hook'] as $table => $kind) {
                foreach ($own->all($table) as $row) {
                    $kind === 'hook' && $row['type'] !== 'http' || $put($table, ['id' => $row['id']], 'config', $row['config'] ?? '{}', $this->old($kind, $row['id'], $row['config'] ?? '{}'));
                }
            }
            foreach ($own->all('ai.workflow_blocks', ['type' => ['general_api', 'webhook']]) as $row) {
                $made = $row['type'] === 'webhook'
                    ? (self::is(json_decode($row['config'])->webhook_secret ?? null) ? $row['config'] : $this->webhook($row['workflow_id'], $row['config']))
                    : $this->old('block', $row['workflow_id'], $row['config']);
                $put('ai.workflow_blocks', ['id' => $row['id'], 'workflow_id' => $row['workflow_id']], 'config', $row['config'], $made);
            }
            $sql = $this->project->sql(...);
            foreach ($this->project->db->all($sql('select id from {ai.copilot_messages} where pre_snapshot is not null')) as ['id' => $id]) {
                $held = $own->one('ai.copilot_messages', ['id' => $id])['pre_snapshot'];
                self::is(json_decode($held)) || $own->update('ai.copilot_messages', ['id' => $id], ['pre_snapshot' => $this->text($id, $held)]);
            }
        });
    }

    private function old(string $kind, string $id, string $config): string
    {
        $made = json_decode($config);
        if (! $made instanceof \stdClass || empty($made->headers)) {
            return $config;
        }
        $url = $made->{self::ADDRESS[$kind]} ?? '';
        $purpose = self::purpose($kind, $id, self::place(is_string($url) ? $url : ''));
        $headers = self::each($made->headers, fn (string $name, string $value) => self::is($value) || $value === self::MASK || self::readable($kind, $name, $value) ? $value : self::MARK.Seal::close($this->project, $purpose, $value));
        if ($headers === $made->headers) {
            return $config;
        }
        $made->headers = $headers;

        return Sessions::json($made);
    }
}
