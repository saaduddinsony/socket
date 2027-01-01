<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;

/**
 * Clears the Cloudflare cache in front of a project. The token is sealed in the project's settings, comes
 * into no backup and no branch, and never leaves the server but to Cloudflare. The zone is 32 hex digits, so
 * nothing that somebody types changes where a request goes.
 */
final class Cloudflare
{
    private const API = 'https://api.cloudflare.com/client/v4';

    public function __construct(private Project $project) {}

    public function view(): array
    {
        $saved = $this->project->settings['cloudflare'] ?? null;

        return ['configured' => $saved !== null, 'zone' => $saved['zone'] ?? null, 'savedAt' => $saved['at'] ?? null, 'purgedAt' => $saved['purged'] ?? null];
    }

    public function connect(mixed $zone, mixed $token): array
    {
        $zone = is_string($zone) ? strtolower(trim($zone)) : '';
        $token = is_string($token) ? trim($token) : '';
        preg_match('/^[0-9a-f]{32}$/D', $zone) || throw new Fail(400, 'refused', 'The zone id should be the 32-character id from the zone\'s overview.');
        preg_match('/^[\x21-\x7e]{8,500}$/D', $token) || throw new Fail(400, 'refused', 'Enter a Cloudflare API token.');
        // A token that cannot reach the zone is found out now, not at the first purge
        $this->call('GET', "/zones/{$zone}", $token);

        return $this->save(['zone' => $zone, 'token' => Seal::close($this->project, 'cloudflare', $token), 'at' => gmdate('Y-m-d\TH:i:s.000\Z')]);
    }

    public function purge(): array
    {
        $saved = $this->project->settings['cloudflare'] ?? throw new Fail(400, 'refused', 'Connect Cloudflare before clearing its cache.');
        $token = Seal::open($this->project, 'cloudflare', $saved['token']) ?? throw new Fail(400, 'refused', 'The saved token cannot be read any more. Disconnect Cloudflare and enter the token again.');
        $this->call('POST', "/zones/{$saved['zone']}/purge_cache", $token, ['purge_everything' => true]);

        return $this->save(['purged' => gmdate('Y-m-d\TH:i:s.000\Z')] + $saved);
    }

    public function forget(): array
    {
        return $this->save(null);
    }

    private function save(?array $values): array
    {
        $this->project->host->refresh($this->project);
        $settings = array_diff_key($this->project->settings, ['cloudflare' => 1]) + ($values === null ? [] : ['cloudflare' => $values]);
        $this->project->host->saveSettings($this->project, $settings);

        return $this->view();
    }

    private function call(string $method, string $path, string $token, ?array $body = null): void
    {
        $answer = Outside::request($method, rtrim(getenv('SOCKET_CLOUDFLARE_URL') ?: self::API, '/').$path, ['authorization' => "Bearer {$token}", 'accept' => 'application/json', 'content-type' => 'application/json', 'user-agent' => 'Socket'], $body === null ? null : json_encode($body), 15_000, 200_000, follow: false);
        if ($answer['status'] === 0) {
            throw new Fail(502, 'unreachable', 'Cloudflare could not be reached. Try again in a moment.');
        }
        if (in_array($answer['status'], [401, 403], true)) {
            throw new Fail(400, 'refused', 'Cloudflare refused the token. Give a token with the "Cache Purge" permission on this zone.');
        }
        $said = json_decode($answer['body'], true);
        if ($answer['status'] >= 300 || ! is_array($said) || ($said['success'] ?? null) === false) {
            $why = $said['errors'][0]['message'] ?? null;
            throw new Fail(400, 'refused', is_string($why) && $why !== '' ? 'Cloudflare: '.mb_substr($why, 0, 300) : 'Cloudflare refused the request.');
        }
    }
}
