<?php

namespace Socket\Core\Functions;

use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;

/** /socket/v1/admin/functions */
final class Admin
{
    public function __construct(private Project $project) {}

    public function handle(string $method, string $path, array $body): Reply
    {
        $store = new Store($this->project);
        $slug = trim($path, '/');
        $wrong = fn () => throw new Fail(405, 'method_not_allowed', "Method {$method} Not Allowed");
        if ($slug === '') {
            return match ($method) {
                'GET' => Reply::json(['functions' => $store->all()]),
                'POST' => Reply::json($store->create($body), 201),
                default => $wrong(),
            };
        }
        if ($slug === 'secrets') {
            return match ($method) {
                'GET' => Reply::json(['secrets' => $store->secrets()]),
                'POST' => Reply::json(['secrets' => $store->setSecrets($body['secrets'] ?? null)]),
                'DELETE' => Reply::json(['secrets' => $store->deleteSecrets($body['names'] ?? null)]),
                default => $wrong(),
            };
        }
        if (in_array($slug, ['runtime', 'logs'], true)) {
            throw new Fail(404, 'not_found', 'Functions run inside Socket in this edition');
        }
        $missing = fn () => throw new Fail(404, 'not_found', "There is no function \"{$slug}\"");

        return match ($method) {
            'GET' => Reply::json($store->get($slug) ?? $missing()),
            'PUT' => ($done = $store->update($slug, $body)) !== null ? Reply::json($done) : Reply::json($store->create(['slug' => $slug] + $body), 201),
            'DELETE' => $store->delete($slug) ? Reply::json(['deleted' => $slug]) : $missing(),
            default => $wrong(),
        };
    }
}
