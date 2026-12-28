<?php

namespace Socket\Core\Ai;

use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Storage\Api;

/** The project's files, for an agent. It asks Storage as the owner would, with names that mean only one thing. */
final class Files
{
    /** Where the documents of the knowledge bases lie */
    public const SOURCES = 'sources';

    public function __construct(private Project $project) {}

    /** What is wrong with a place, or null */
    private static function wrong(mixed $bucket, mixed $path, bool $folder = false): ?string
    {
        if (! is_string($bucket) || ! preg_match('/^[A-Za-z0-9_-]+$/D', $bucket)) {
            return "bucket must be a bucket name (letters, digits, '-' and '_')";
        }
        if (strtolower($bucket) === self::SOURCES) {
            return "The '".self::SOURCES."' bucket is internal and not available to agents";
        }
        if (! is_string($path)) {
            return 'path must be a string';
        }
        if ($folder && $path === '') {
            return null;
        }
        foreach (explode('/', $folder ? preg_replace('#/$#D', '', $path) : $path) as $part) {
            if (in_array($part, ['', '.', '..'], true) || preg_match('/[%\\\\?#\x00-\x1f\x7f]/', $part) || ! mb_check_encoding($part, 'UTF-8')) {
                return "Invalid path: each '/'-separated part must be a name, not empty, '.' or '..', without '%', '\\', '?', '#' or control characters";
            }
        }

        return null;
    }

    private function ask(string $method, string $path, string $body = '', array $headers = []): Reply
    {
        return (new Api($this->project))->handle(new Request($method, $path, '', $headers + ['authorization' => 'Bearer '.$this->project->config['service_key'], 'apikey' => $this->project->config['service_key'], 'content-type' => 'application/json'], $body));
    }

    private static function encoded(string $path): string
    {
        return implode('/', array_map(rawurlencode(...), explode('/', $path)));
    }

    public function read(array $arguments): string
    {
        $operation = $arguments['operation'] ?? '';
        $bucket = $arguments['bucket'] ?? '';
        $path = $arguments['path'] ?? '';
        if (! in_array($operation, ['list', 'download'], true)) {
            return self::json(['error' => 'Invalid operation. It must be list or download.']);
        }
        if (($wrong = self::wrong($bucket, $path, $operation === 'list')) !== null) {
            return self::json(['error' => $wrong]);
        }
        if ($operation === 'list') {
            $reply = $this->ask('POST', "/object/list/{$bucket}", self::json(['prefix' => $path, 'limit' => 1000, 'offset' => 0]));

            return $reply->status === 200 ? self::json(['bucket' => $bucket, 'prefix' => $path, 'objects' => json_decode($reply->text(true), true)]) : self::failed($reply);
        }
        $reply = $this->ask('GET', "/object/authenticated/{$bucket}/".self::encoded($path));
        if ($reply->status !== 200) {
            return self::failed($reply);
        }
        $size = (int) ($reply->headers['content-length'] ?? 0);
        $text = $size > 2_000_000 ? null : $reply->text(true);
        if ($text !== null && mb_check_encoding($text, 'UTF-8') && ! str_contains($text, "\0")) {
            return self::json(['bucket' => $bucket, 'path' => $path, 'encoding' => 'utf-8', 'content' => $text]);
        }
        $signed = json_decode($this->ask('POST', "/object/sign/{$bucket}/".self::encoded($path), '{"expiresIn":3600}')->text(), true);

        return self::json(['bucket' => $bucket, 'path' => $path, 'encoding' => 'binary', 'signed_url' => isset($signed['signedURL']) ? $this->project->url().'/storage/v1'.$signed['signedURL'] : null]);
    }

    public function write(array $arguments): string
    {
        $bucket = $arguments['bucket'] ?? '';
        $path = $arguments['path'] ?? '';
        $content = $arguments['content'] ?? null;
        if (($wrong = self::wrong($bucket, $path)) !== null) {
            return self::json(['error' => $wrong]);
        }
        if (! is_string($content)) {
            return self::json(['error' => 'content must be a string']);
        }
        $type = is_string($arguments['content_type'] ?? null) && preg_match('#^[\w.+-]+/[\w.+-]+(;\s*[\w-]+=[\w.-]+)*$#D', $arguments['content_type']) ? $arguments['content_type'] : 'text/plain';
        $reply = $this->ask('POST', "/object/{$bucket}/".self::encoded($path), $content, ['content-type' => $type, 'x-upsert' => 'true']);

        return $reply->status === 200 ? self::json(['path' => "{$bucket}/{$path}", 'size' => strlen($content)]) : self::failed($reply);
    }

    private static function failed(Reply $reply): string
    {
        $said = json_decode($reply->text(true), true);

        return self::json(['error' => is_string($said['message'] ?? null) ? $said['message'] : 'The storage tool failed']);
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
    }
}
