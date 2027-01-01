<?php

namespace Socket\Core\Ai;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;

/**
 * The headers that Socket sends to an agent's MCP server. They often hold a key, so they are kept sealed and never
 * shown again, only their names. They are sealed for one server at one address: whoever changes the address, also with
 * SQL, does not get them sent there.
 *
 * In the database: {} for none, or ["v1:…", "Authorization", …] with the names after what is sealed. Until package 34
 * they stood there as an object. Such a row still works, and is sealed when it is seen.
 */
final class Headers
{
    public const MASK = Settings::MASK;

    private const TABLE = 'ai.agent_mcp_servers';

    public function __construct(private Project $project) {}

    /** The part of an address that says who gets the headers */
    private static function origin(string $url): string
    {
        $parts = parse_url(trim($url)) ?: [];
        $scheme = strtolower($parts['scheme'] ?? '');

        return "{$scheme}://".strtolower($parts['host'] ?? '').':'.($parts['port'] ?? ($scheme === 'https' ? 443 : 80));
    }

    /** What the column holds for these headers */
    private function close(string $id, string $url, array $headers): string
    {
        return $headers === [] ? '{}' : Sessions::json([
            Seal::close($this->project, "mcp-headers:{$id}:".self::origin($url), Sessions::json((object) $headers)),
            ...array_map(strval(...), array_keys($headers)),
        ]);
    }

    /** @return ?array<string,mixed> null when they cannot be read: sealed for another address, or by another installation */
    public function of(array $row): ?array
    {
        $held = json_decode($row['headers'] ?? '{}', true);
        if (! is_array($held) || $held === []) {
            return [];
        }
        if (! array_is_list($held) || ! is_string($held[0]) || ! str_starts_with($held[0], 'v1:')) {
            $this->seal($row['id']);

            return $held;
        }
        $text = Seal::open($this->project, "mcp-headers:{$row['id']}:".self::origin($row['url']), $held[0]);

        return $text === null ? null : json_decode($text, true);
    }

    /** The same for a request, which does not go out without them */
    public function needed(array $row): array
    {
        return $this->of($row) ?? throw new \RuntimeException('its headers cannot be read any more, because its address was changed or the data comes from another installation. Enter the headers again.');
    }

    /** What the API shows: the names */
    public function shown(array $row): \stdClass
    {
        $held = json_decode($row['headers'] ?? '{}', true) ?: [];
        $names = array_is_list($held) ? array_slice($held, 1) : array_keys($held);

        return (object) array_fill_keys($names, self::MASK);
    }

    /**
     * What the column holds after a change. A value that came back masked stays what it was.
     *
     * @param  ?array  $row  the server as it is, null for a new one
     * @param  ?array<string,mixed>  $given  null when the change says nothing about headers
     */
    public function change(string $id, string $url, ?array $row, ?array $given): string
    {
        $given ??= $row === null ? [] : array_fill_keys(array_keys((array) $this->shown($row)), self::MASK);
        $masked = array_keys($given, self::MASK, true);
        if ($masked !== []) {
            $row !== null && self::origin($url) !== self::origin($row['url']) && self::again('The headers were entered for another address. Enter their values again for the new one, or leave them out with "headers": {}');
            $old = ($row === null ? [] : $this->of($row)) ?? self::again('The values of the headers cannot be read any more. Enter them again');
            $old = array_change_key_case($old);
            foreach ($masked as $name) {
                $given[$name] = $old[strtolower((string) $name)] ?? self::again("headers: enter the value of {$name}");
            }
        }

        return $this->close($id, $url, $given);
    }

    private static function again(string $why): never
    {
        throw new Fail(400, 'bad_request', $why);
    }

    /** Seals what stands there in the open: of one server, or of all after an update or a restore */
    public function seal(?string $id = null): void
    {
        $db = $this->project->db;
        $table = $this->project->table(self::TABLE);
        $db->transaction(function () use ($db, $table, $id) {
            foreach ($db->all("select id, url, headers from {$table}".($id === null ? '' : ' where id = ?').' for update', $id === null ? [] : [$id]) as $row) {
                $held = json_decode($row['headers'] ?? '{}', true);
                if (is_array($held) && $held !== [] && ! (array_is_list($held) && is_string($held[0]) && str_starts_with($held[0], 'v1:'))) {
                    $db->run("update {$table} set headers = ? where id = ?", [$this->close($row['id'], $row['url'], $held), $row['id']]);
                }
            }
        });
    }
}
