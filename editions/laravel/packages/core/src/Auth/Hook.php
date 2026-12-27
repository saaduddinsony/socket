<?php

namespace Socket\Core\Auth;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Uuid;

/** Asks a function of the app's own before sign-in goes on: one in the database, or an address. */
final class Hook
{
    public function __construct(private Project $project) {}

    public function call(string $uri, array $event, string $secrets = ''): array
    {
        $body = Json::encode($event);
        if (preg_match('#^pg-functions://[^/]*/([^/]+)/([^/?]+)$#', $uri, $m)) {
            $sql = 'select '.Db::quote(rawurldecode($m[1])).'.'.Db::quote(rawurldecode($m[2])).'('.Literal::text($body).'::jsonb) as v';
            $rows = $this->project->engine()->cells(Caller::service(), $sql, ['v']);
            $answer = json_decode($rows[0]['v'] ?? 'null', true);
        } elseif (preg_match('#^https?://#', $uri)) {
            $id = Uuid::v4();
            $time = (string) time();
            $signatures = [];
            foreach (explode('|', $secrets) as $secret) {
                if (preg_match('/^v1,whsec_(.+)$/', $secret, $m)) {
                    $signatures[] = 'v1,'.base64_encode(hash_hmac('sha256', "{$id}.{$time}.{$body}", base64_decode($m[1]), true));
                }
            }
            $result = Outside::request('POST', $uri, ['content-type' => 'application/json', 'webhook-id' => $id, 'webhook-timestamp' => $time, 'webhook-signature' => implode(' ', $signatures)], $body, 5000, 5_000_000, $this->project->url());
            $answer = $result['status'] >= 200 && $result['status'] < 300 ? (json_decode($result['body'], true) ?? []) : null;
        } else {
            $answer = null;
        }
        if (! is_array($answer)) {
            throw new Fail(500, 'hook_error', 'A sign-in hook of this project did not answer');
        }

        return $answer;
    }
}
