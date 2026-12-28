<?php

namespace Socket\Core\Auth;

use Socket\Core\Caller;
use Socket\Core\Db\Db;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Asks a function of the app's own before sign-in goes on: one in the database, or an address. */
final class Hook
{
    public function __construct(private Project $project, private Settings $settings) {}

    /**
     * @param  string  $name  as in HOOK_{name}_URI
     * @param  bool  $quiet  whether saying nothing is an answer too
     */
    public function ask(string $name, array $event, bool $quiet = false): array
    {
        try {
            $answer = $this->call((string) $this->settings->get("HOOK_{$name}_URI"), $event, (string) $this->settings->get("HOOK_{$name}_SECRETS"), $quiet);
        } catch (Fail $fail) {
            $this->project->host?->log('auth', 'error', 'The hook '.strtolower(str_replace('_', ' ', $name)).' failed: '.$fail->getMessage(), []);
            throw $fail;
        }
        if (! empty($answer['error'])) {
            $error = is_array($answer['error']) ? $answer['error'] : ['message' => $answer['error']];
            $status = (int) ($error['http_code'] ?? 0);
            throw new Fail($status >= 400 && $status <= 599 ? $status : ($name === 'BEFORE_USER_CREATED' ? 400 : 500), 'hook_error', is_string($error['message'] ?? null) && $error['message'] !== '' ? $error['message'] : 'A sign-in hook of this project refused this');
        }

        return $answer;
    }

    /** Whether the app's own function lets this try go on */
    public function decide(string $name, array $event, string $code, string $message): array
    {
        $answer = $this->ask($name, $event);
        if (($answer['decision'] ?? null) === 'continue') {
            return $answer;
        }
        if (($answer['decision'] ?? null) !== 'reject') {
            throw new Fail(500, 'hook_error', 'A sign-in hook of this project did not decide');
        }

        return $answer + ['refused' => new Fail($code === 'invalid_credentials' ? 400 : 403, $code, is_string($answer['message'] ?? null) && $answer['message'] !== '' ? $answer['message'] : $message)];
    }

    public static function metadata(string $name, string $ip): array
    {
        return ['uuid' => Uuid::v4(), 'time' => Time::zulu(Time::now()), 'name' => $name, 'ip_address' => $ip];
    }

    private function call(string $uri, array $event, string $secrets, bool $quiet): array
    {
        $body = Json::encode($event);
        if (preg_match('#^pg-functions://[^/]*/([^/]+)/([^/?]+)$#', $uri, $m)) {
            $sql = 'select '.Db::quote(rawurldecode($m[1])).'.'.Db::quote(rawurldecode($m[2])).'('.Literal::text($body).'::jsonb) as v';
            $rows = $this->project->engine()->cells(Caller::service(), $sql, ['v']);
            $answer = json_decode($rows[0]['v'] ?? 'null', true) ?? ($quiet ? [] : null);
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
