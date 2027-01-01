<?php

namespace App\Dashboard;

use App\Socket\Install;
use App\Socket\Projects;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * Tells other programs what happened to the projects and the team. A message is written down first and sent after
 * that, so nothing is lost when the server stops. The other side can get one twice; its `webhook-id` is the same then.
 *
 * Messages follow Standard Webhooks (standardwebhooks.com): the headers `webhook-id`, `webhook-timestamp` and
 * `webhook-signature`, and a body of `{type, timestamp, data}`.
 */
final class Webhooks
{
    private const OF_PROJECT = ['project.updated', 'project.branch_created', 'project.branch_deleted'];

    private const OF_ALL = ['organization.updated', 'organization.member_invited', 'organization.member_removed', 'project.created', 'project.deleted', ...self::OF_PROJECT];

    private const TEST = 'webhook.test';

    /** Seconds until the next try, after the first, second, ... that failed */
    private const RETRY = [60, 300, 1800, 7200, 28_800];

    private const MOST = 50;

    private const KEEP_DAYS = 30;

    private const ENDPOINTS = 'socket.webhook_endpoints';

    private const DELIVERIES = 'socket.webhook_deliveries';

    private ?Own $own = null;

    public function __construct(private Install $install, private Projects $projects) {}

    private function first(): Project
    {
        return $this->projects->find('default');
    }

    private function own(): Own
    {
        return $this->own ??= new Own($this->first());
    }

    // ------------------------------------------------------------------ what happened

    /** Never throws: what it tells about has happened already. @param ?string $ref the project it is about */
    public static function tell(string $type, array $data, ?string $ref = null): void
    {
        try {
            app(self::class)->write($type, $data, $ref);
        } catch (\Throwable $error) {
            app(\App\Socket\Host::class)->log('webhooks', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine(), 'ref' => 'default']);
        }
    }

    /** What a message says about a project. Never its keys. */
    public static function about(array $entry): array
    {
        return ['ref' => $entry['ref'], 'internal_ref' => $entry['ref'], 'name' => $entry['name'], 'organization_id' => 1, 'status' => 'ACTIVE_HEALTHY'];
    }

    /** What a message says about a member or an invitation. Never the link, which lets in whoever has it. */
    public static function member(string $email, int $role): array
    {
        return ['organization_id' => 1, 'email' => $email, 'role_id' => $role];
    }

    private static function body(string $type, array $data): string
    {
        return json_encode(['type' => $type, 'timestamp' => gmdate('Y-m-d\TH:i:s.v\Z'), 'data' => (object) $data], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    }

    private function write(string $type, array $data, ?string $ref): void
    {
        [$body, $event, $sends] = [self::body($type, $data), 'msg_'.bin2hex(random_bytes(16)), false];
        foreach ($this->own()->all(self::ENDPOINTS, ['enabled' => true]) as $row) {
            $wants = json_decode($row['event_types'], true);
            if (array_intersect(['*', $type], $wants) === [] || ($row['project_ref'] !== null && ($row['project_ref'] !== $ref || ! in_array($type, self::OF_PROJECT, true)))) {
                continue;
            }
            $this->queue($row['id'], $event, $type, $body);
            $sends = true;
        }
        $sends && $this->soon();
    }

    private function queue(string $endpoint, string $event, string $type, string $body): string
    {
        $this->own()->insert(self::DELIVERIES, ['id' => $id = Uuid::v4(), 'endpoint_id' => $endpoint, 'event_id' => $event, 'event_type' => $type, 'payload' => $body, 'created_at' => Time::now(), 'next_attempt_at' => Time::now()]);

        return $id;
    }

    private function soon(): void
    {
        $this->first()->host->later(fn () => $this->tick(20));
    }

    // ------------------------------------------------------------------ sending

    /** Sends what is due. Several requests may do this at once: each message has one sender. */
    public function tick(int $seconds = 60): void
    {
        $until = microtime(true) + $seconds;
        $project = $this->first();
        $deliveries = $project->table(self::DELIVERIES);
        $due = $project->db->all("select id from {$deliveries} where status = 'pending' and next_attempt_at <= ? and (locked_until is null or locked_until < ?) order by next_attempt_at limit 100", [Time::now(), Time::now()]);
        foreach ($due as ['id' => $id]) {
            if (microtime(true) > $until) {
                return;
            }
            if ($project->db->exec("update {$deliveries} set locked_until = ? where id = ? and status = 'pending' and (locked_until is null or locked_until < ?)", [Time::in(60), $id, Time::now()]) === 1) {
                $this->attempt($id);
            }
        }
        $mark = $this->install->path('webhooks.tidy');
        if ((@filemtime($mark) ?: 0) < time() - 3600) {
            @touch($mark);
            $project->db->exec("delete from {$deliveries} where status <> 'pending' and created_at < ?", [Time::in(-self::KEEP_DAYS * 86_400)]);
        }
    }

    private function attempt(string $id): void
    {
        $row = $this->own()->one(self::DELIVERIES, ['id' => $id]);
        $endpoint = $this->own()->one(self::ENDPOINTS, ['id' => $row['endpoint_id']]);
        $save = fn (string $status, array $more) => $this->own()->update(self::DELIVERIES, ['id' => $id], ['status' => $status, 'locked_until' => null] + $more);
        if (! $endpoint['enabled']) {
            $save('skipped', ['error' => 'The endpoint was turned off']);

            return;
        }
        [$to, $secret] = [$this->open($endpoint), Seal::open($this->first(), "webhook-secret:{$endpoint['id']}", $endpoint['secret_sealed'])];
        if ($to === null || $secret === null) {
            $save('failure', ['error' => 'The address or the signing secret can no longer be read. Save the endpoint again and make a new secret.']);

            return;
        }
        $time = time();
        $headers = array_column($to['headers'], 'value', 'key') + ['user-agent' => 'Socket-Webhooks/1.0'];
        $answer = Outside::request('POST', $to['url'], ['content-type' => 'application/json', 'webhook-id' => $row['event_id'], 'webhook-timestamp' => (string) $time,
            'webhook-signature' => 'v1,'.base64_encode(hash_hmac('sha256', "{$row['event_id']}.{$time}.{$row['payload']}", base64_decode(substr($secret, 6)), true))] + $headers, $row['payload'], 15_000, 65_536, $this->first()->url(), follow: false);
        $status = $answer['status'];
        $good = $status >= 200 && $status < 300;
        $tries = $row['attempts'] + 1;
        $wait = $status === 410 ? null : (self::RETRY[$tries - 1] ?? null);
        $save($good ? 'success' : ($wait === null ? 'failure' : 'pending'), [
            'attempts' => $tries, 'attempted_at' => Time::now(), 'response_code' => $status ?: null, 'response_body' => $status === 0 ? null : str_replace("\0", '', mb_scrub(substr((string) $answer['body'], 0, 4096))),
            'error' => $good || $status !== 0 ? null : mb_substr((string) ($answer['error'] ?? 'No answer'), 0, 1000), 'next_attempt_at' => Time::in($wait ?? 0),
        ]);
        if ($status === 410) {
            $this->own()->update(self::ENDPOINTS, ['id' => $endpoint['id']], ['enabled' => false, 'updated_at' => Time::now(), 'disabled_reason' => 'The endpoint answered 410 Gone, which asks to stop sending.']);
        }
    }

    // ------------------------------------------------------------------ the page

    /** The address and the headers are sealed together: both often hold a key of the other side */
    private function open(array $row): ?array
    {
        return json_decode((string) Seal::open($this->first(), "webhook-address:{$row['id']}", $row['url_sealed']), true);
    }

    private function show(array $row): array
    {
        $to = $this->open($row) ?? ['url' => '', 'headers' => []];

        return ['id' => $row['id'], 'name' => $row['name'], 'url' => $to['url'], 'description' => $row['description'], 'enabled' => (bool) $row['enabled'], 'disabledReason' => $row['disabled_reason'], 'eventTypes' => json_decode($row['event_types'], true),
            'customHeaders' => array_map(fn ($header, $n) => ['id' => "{$row['id']}-{$n}"] + $header, $to['headers'], array_keys($to['headers'])), 'createdBy' => $row['created_by'], 'createdAt' => Time::zulu($row['created_at'])];
    }

    /** @return array what to keep of the form */
    private function check(array $body, bool $project, string $id): array
    {
        $bad = fn (string $why) => new Fail(400, 'invalid', $why);
        $text = fn (string $name) => is_string($body[$name] ?? null) ? trim($body[$name]) : '';
        [$url, $home] = [$text('url'), $this->first()->url()];
        $at = parse_url($url);
        if (! preg_match('#^https?://#i', $url) || $at === false || ! isset($at['host']) || strlen($url) > 2048) {
            throw $bad('The address must start with https:// or http://');
        }
        if (isset($at['user']) || isset($at['pass'])) {
            throw $bad('The address must not contain a user name or password. Use a custom header instead.');
        }
        if (($why = Outside::wrong($url, $home)) !== null) {
            throw $bad($why);
        }
        if (Outside::readable($url, $home)) {
            throw $bad('Webhooks go to https:// addresses only, because anybody on the way could read them otherwise. Whoever runs this server can allow http:// with the command: socket:allow http');
        }
        foreach (['name' => 64, 'description' => 512] as $field => $most) {
            if (mb_strlen($text($field)) > $most) {
                throw $bad("The {$field} is longer than {$most} characters");
            }
        }
        $wants = array_values(array_unique(array_filter((array) ($body['eventTypes'] ?? []), fn ($one) => is_string($one))));
        if ($wants === []) {
            throw $bad('Choose at least one event');
        }
        if (($none = array_diff($wants, ['*'], $project ? self::OF_PROJECT : self::OF_ALL)) !== []) {
            throw $bad('Socket has no event "'.mb_substr((string) reset($none), 0, 60).'" here');
        }
        $headers = [];
        foreach (is_array($body['customHeaders'] ?? null) ? $body['customHeaders'] : [] as $header) {
            [$key, $value] = [is_string($header['key'] ?? null) ? trim($header['key']) : '', is_string($header['value'] ?? null) ? trim($header['value']) : ''];
            if ($key === '' && $value === '') {
                continue;
            }
            if (! preg_match("/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/D", $key) || preg_match('/^(host|connection|content-(length|type|encoding)|transfer-encoding|te|trailer|upgrade|expect|keep-alive|proxy-.*|webhook-.*)$/i', $key)) {
                throw $bad('"'.mb_substr($key, 0, 40).'" cannot be the name of a custom header');
            }
            if (strlen($value) > 4000 || preg_match('/[^\x20-\x7e]/', $value)) {
                throw $bad("The value of the header \"{$key}\" has characters that a header cannot carry, or is too long");
            }
            if (isset($headers[strtolower($key)])) {
                throw $bad("The header \"{$key}\" is there twice");
            }
            $headers[strtolower($key)] = ['key' => $key, 'value' => $value];
        }
        if (count($headers) > 20) {
            throw $bad('An endpoint can have 20 custom headers');
        }

        return ['name' => $text('name'), 'description' => $text('description'), 'enabled' => ($body['enabled'] ?? true) !== false, 'event_types' => json_encode(in_array('*', $wants, true) ? ['*'] : $wants),
            'url_sealed' => Seal::close($this->first(), "webhook-address:{$id}", json_encode(['url' => $url, 'headers' => array_values($headers)], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE)), 'updated_at' => Time::now()];
    }

    private function find(string $id, ?string $ref): array
    {
        $id = Uuid::normal($id);

        return ($id === null ? null : $this->own()->one(self::ENDPOINTS, ['id' => $id, 'project_ref' => $ref])) ?? throw new Fail(404, 'not_found', 'Endpoint not found');
    }

    private function newSecret(string $id): array
    {
        $secret = 'whsec_'.base64_encode(random_bytes(24));

        return [$secret, Seal::close($this->first(), "webhook-secret:{$id}", $secret)];
    }

    /** @param ?string $ref the project whose endpoints these are, or null for those of the whole install */
    public function answer(string $method, string $path, ?string $ref, array $body, string $by): Reply
    {
        [, $id, $part, $delivery, $act, $more] = explode('/', $path) + ['', '', '', '', '', null];
        $own = $this->own();
        if ($id === '') {
            if ($method === 'GET') {
                return Reply::json(['endpoints' => array_map($this->show(...), $own->all(self::ENDPOINTS, ['project_ref' => $ref], 'created_at desc')), 'eventTypes' => $ref === null ? self::OF_ALL : self::OF_PROJECT]);
            }
            if ($method === 'POST') {
                $row = $this->check($body, $ref !== null, $id = Uuid::v4());
                if (count($own->all(self::ENDPOINTS, ['project_ref' => $ref])) >= self::MOST) {
                    throw new Fail(400, 'too_many', 'There are already '.self::MOST.' endpoints here. Delete one first.');
                }
                [$secret, $sealed] = $this->newSecret($id);
                $own->insert(self::ENDPOINTS, ['id' => $id, 'project_ref' => $ref, 'secret_sealed' => $sealed, 'created_by' => mb_substr($by, 0, 255), 'created_at' => Time::now()] + $row);

                return Reply::json(['endpoint' => $this->show($this->find($id, $ref)), 'signingSecret' => $secret], 201);
            }
            throw new Fail(405, 'method_not_allowed', 'Method not allowed');
        }
        $row = $this->find($id, $ref);
        $asked = $more !== null ? '' : "{$method} {$part}".($delivery === '' ? '' : "/{$act}");
        switch ($asked) {
            case 'PUT ':
                $set = $this->check($body, $ref !== null, $row['id']);
                $own->update(self::ENDPOINTS, ['id' => $row['id']], $set + ($set['enabled'] ? ['disabled_reason' => null] : []));

                return Reply::json($this->show($this->find($id, $ref)));
            case 'DELETE ':
                $own->delete(self::ENDPOINTS, ['id' => $row['id']]);

                return Reply::json(['id' => $row['id']]);
            case 'POST secret':
                [$secret, $sealed] = $this->newSecret($row['id']);
                $own->update(self::ENDPOINTS, ['id' => $row['id']], ['secret_sealed' => $sealed, 'updated_at' => Time::now()]);

                return Reply::json(['signingSecret' => $secret]);
            case 'POST test':
                if (! $row['enabled']) {
                    throw new Fail(409, 'turned_off', 'The endpoint is turned off or does not exist.');
                }
                $made = $this->queue($row['id'], 'msg_'.bin2hex(random_bytes(16)), self::TEST, self::body(self::TEST, ['message' => 'This is a test message from Socket.']));
                $this->soon();

                return Reply::json(['id' => $made], 202);
            case 'GET deliveries':
                $first = $this->first();
                $rows = $first->db->all("select * from {$first->table(self::DELIVERIES)} where endpoint_id = ? order by created_at desc limit 500", [$row['id']]);

                return Reply::json(['deliveries' => array_map(self::showDelivery(...), $rows)]);
            case 'POST deliveries/retry':
                $one = Uuid::normal($delivery) === null ? null : $own->one(self::DELIVERIES, ['id' => Uuid::normal($delivery), 'endpoint_id' => $row['id']]);
                if ($one === null) {
                    throw new Fail(404, 'not_found', 'Delivery not found');
                }
                if (! $row['enabled']) {
                    throw new Fail(409, 'turned_off', 'Turn the endpoint on first, then try again.');
                }
                if ($one['status'] !== 'success') {
                    // One that is on its way right now ends first
                    $first = $this->first();
                    $first->db->exec("update {$first->table(self::DELIVERIES)} set status = 'pending', attempts = 0, next_attempt_at = ?, locked_until = null, response_code = null, response_body = null, error = null where id = ? and (locked_until is null or locked_until < ?)", [Time::now(), $one['id'], Time::now()]);
                    $this->soon();
                }

                return Reply::json(['id' => $one['id']], 202);
        }
        throw new Fail(404, 'not_found', 'Not found');
    }

    private static function showDelivery(array $row): array
    {
        return array_filter(['id' => $row['id'], 'endpointId' => $row['endpoint_id'], 'eventId' => $row['event_id'], 'eventType' => $row['event_type'], 'status' => $row['status'], 'attempts' => (int) $row['attempts'], 'responseCode' => $row['response_code'] === null ? null : (int) $row['response_code'],
            'responseBody' => $row['response_body'], 'error' => $row['error'], 'payload' => $row['payload'], 'createdAt' => Time::zulu($row['created_at']), 'attemptAt' => Time::zulu($row['attempted_at'] ?? $row['created_at']), 'nextAttemptAt' => $row['status'] === 'pending' ? Time::zulu($row['next_attempt_at']) : null], fn ($value) => $value !== null);
    }

    /** The endpoints of a project that is gone */
    public function removeOf(string $ref): void
    {
        $this->own()->delete(self::ENDPOINTS, ['project_ref' => $ref]);
    }
}
