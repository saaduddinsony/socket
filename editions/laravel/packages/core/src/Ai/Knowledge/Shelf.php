<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Files;
use Socket\Core\Caller;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Storage\Api;
use Socket\Core\Storage\Buckets;

/**
 * Where documents and what was read from them lie: a bucket of the project's own Storage, closed to visitors.
 * A place is written with the bucket in front, as in "sources/<id>/original/report.pdf".
 */
final class Shelf
{
    public function __construct(private Project $project) {}

    private function ask(string $method, string $path, mixed $body = '', array $headers = []): Reply
    {
        $key = $this->project->config['service_key'];

        return (new Api($this->project))->handle(new Request($method, $path, '', $headers + ['authorization' => "Bearer {$key}", 'apikey' => $key, 'content-type' => 'application/json'], $body));
    }

    /** The parts of a place. Null for one that is not a place. */
    private static function parts(string $place): ?string
    {
        $parts = explode('/', $place);
        if (count($parts) < 2 || array_intersect($parts, ['', '.', '..']) !== [] || preg_match('/[\x00-\x1f\x7f\\\\]/', $place)) {
            return null;
        }

        return implode('/', array_map(rawurlencode(...), $parts));
    }

    /** A name as Storage takes it */
    public static function name(string $name): string
    {
        $name = basename(str_replace('\\', '/', $name));
        $end = preg_match('/\.[A-Za-z0-9]{1,10}$/D', $name, $m) ? $m[0] : '';
        $name = trim((string) preg_replace('/[^\p{L}\p{N}._ ()-]+/u', '_', substr($name, 0, strlen($name) - strlen($end))), ' .');

        return mb_strcut($name === '' ? 'file' : $name, 0, 150).strtolower($end);
    }

    /** @param string|resource $content @return string the place, with the bucket in front */
    public function put(string $path, mixed $content, string $type): string
    {
        $buckets = new Buckets($this->project);
        if ($buckets->find(Files::SOURCES) === null) {
            try {
                $buckets->create(Caller::service(), ['id' => Files::SOURCES, 'name' => Files::SOURCES, 'public' => false]);
            } catch (Fail $fail) {
                if ($fail->status !== 409) {
                    throw $fail;
                }
            }
        }
        $place = Files::SOURCES."/{$path}";
        $reply = $this->ask('POST', '/object/'.self::parts($place), $content, ['content-type' => $type, 'x-upsert' => 'true']);
        if ($reply->status !== 200) {
            $said = json_decode($reply->text(true), true);
            throw new Fail($reply->status, 'storage', is_string($said['message'] ?? null) ? $said['message'] : 'Storage did not take the file');
        }

        return $place;
    }

    /** What stands there, or null when nothing does */
    public function read(string $place): ?string
    {
        $reply = $this->open($place);

        return $reply === null ? null : $reply->text(true);
    }

    public function open(string $place): ?Reply
    {
        $parts = self::parts($place);
        $reply = $parts === null ? null : $this->ask('GET', "/object/authenticated/{$parts}");

        return $reply !== null && $reply->status === 200 ? $reply : null;
    }

    /** Takes away everything that belongs to a source */
    public function clear(string $source, string $below = ''): void
    {
        for ($round = 0; $round < 50; $round++) {
            $names = array_column($this->project->db->all($this->project->sql("select name from {storage.objects} where bucket_id = ? and name like ? limit 500"), [Files::SOURCES, "{$source}/{$below}%"]), 'name');
            if ($names === [] || $this->ask('DELETE', '/object/'.Files::SOURCES, (string) json_encode(['prefixes' => $names], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES))->status !== 200) {
                return;
            }
        }
    }
}
