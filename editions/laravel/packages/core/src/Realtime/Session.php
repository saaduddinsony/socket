<?php

namespace Socket\Core\Realtime;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Db\DbError;
use Socket\Core\Engine\Literal;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Sql\SqlError;
use Socket\Core\Sql\Types;
use Socket\Core\Storage\Tried;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * One client of Realtime, however it is connected: by short requests on a shared host, or by a
 * websocket where a server keeps one open. Its state is an array, so that it can wait in the
 * database between two requests.
 */
final class Session
{
    /** A client nothing was heard from for this many seconds is gone */
    public const GONE = 60;

    private const CHANNELS = 100;

    public const LARGEST = 262_144;

    /** @var list<array{text:string,binary:bool}> what goes to the client next */
    public array $out = [];

    /** @var array<string,true> topics whose presence changed here */
    public array $moved = [];

    public function __construct(private Project $project, public readonly string $id, public array $state) {}

    /** @param array{role:string,claims:array} $caller */
    public static function begin(Project $project, bool $lists, Caller $caller): self
    {
        return new self($project, bin2hex(random_bytes(16)), ['lists' => $lists, 'role' => $caller->role, 'claims' => $caller->claims, 'channels' => []]);
    }

    private function send(?string $join, ?string $ref, string $topic, string $event, mixed $payload): void
    {
        $this->out[] = ['text' => Frame::text($this->state['lists'], $join, $ref, $topic, $event, is_string($payload) ? $payload : Json::encode($payload)), 'binary' => false];
    }

    private function answer(array $frame, string $status, array $response = []): void
    {
        $this->send($frame['join'], $frame['ref'], $frame['topic'], 'phx_reply', ['status' => $status, 'response' => (object) $response]);
    }

    public function receive(array $frame): void
    {
        $topic = $frame['topic'];
        if ($topic === 'phoenix') {
            $this->answer($frame, 'ok');

            return;
        }
        if ($frame['event'] === 'phx_join') {
            $this->join($frame);

            return;
        }
        if (! isset($this->state['channels'][$topic])) {
            $this->answer($frame, $frame['event'] === 'phx_leave' ? 'ok' : 'error', $frame['event'] === 'phx_leave' ? [] : ['reason' => 'unmatched topic']);

            return;
        }
        match ($frame['event']) {
            'phx_leave' => $this->leave($frame),
            'access_token' => $this->token($frame),
            'broadcast' => $this->broadcast($frame),
            'presence' => $this->presence($frame),
            default => $this->answer($frame, 'error', ['reason' => 'unknown event']),
        };
    }

    // ------------------------------------------------------------------ joining

    private function join(array $frame): void
    {
        $topic = $frame['topic'];
        if (! str_starts_with($topic, 'realtime:') || strlen($topic) < 10) {
            $this->answer($frame, 'error', ['reason' => 'unmatched topic']);

            return;
        }
        if (! isset($this->state['channels'][$topic]) && count($this->state['channels']) >= self::CHANNELS) {
            $this->answer($frame, 'error', ['reason' => 'ChannelRateLimitReached: Too many channels']);

            return;
        }
        $config = is_array($frame['payload']['config'] ?? null) ? $frame['payload']['config'] : [];
        $token = $frame['payload']['access_token'] ?? $frame['payload']['user_token'] ?? null;
        $caller = is_string($token) && $token !== '' ? $this->read($token) : new Caller($this->state['role'], $this->state['claims']);
        if ($caller === null) {
            $this->answer($frame, 'error', ['reason' => 'InvalidJWTToken: Token has expired or is not valid']);

            return;
        }
        $private = ($config['private'] ?? false) === true;
        $name = substr($topic, 9);
        $channel = [
            'join' => $frame['join'], 'role' => $caller->role, 'claims' => $caller->claims, 'private' => $private, 'since' => time(),
            'self' => ($config['broadcast']['self'] ?? false) === true, 'ack' => ($config['broadcast']['ack'] ?? false) === true,
            'key' => is_string($config['presence']['key'] ?? null) && $config['presence']['key'] !== '' ? mb_substr($config['presence']['key'], 0, 255) : Uuid::v4(),
            'presence' => ($config['presence']['enabled'] ?? true) !== false, 'known' => [], 'ref' => null, 'changes' => [],
        ];
        if ($private) {
            $channel['rights'] = $this->rights($caller, $name);
            if (! $channel['rights']['read'] && ! $channel['rights']['present']) {
                $this->answer($frame, 'error', ['reason' => "Unauthorized: You do not have permissions to read from this Channel topic: {$name}"]);

                return;
            }
        }
        $wanted = is_array($config['postgres_changes'] ?? null) ? array_slice(array_values($config['postgres_changes']), 0, 100) : [];
        $shown = [];
        foreach ($wanted as $number => $one) {
            try {
                $channel['changes'][] = $this->subscription((array) $one, $number + 1, $caller);
            } catch (Fail $fail) {
                $this->answer($frame, 'error', ['reason' => 'Unable to subscribe to changes with given parameters: '.$fail->getMessage()]);

                return;
            }
            $shown[] = ['id' => $number + 1] + array_intersect_key((array) $one, array_flip(['event', 'schema', 'table', 'filter', 'select']));
        }
        if (isset($this->state['channels'][$topic])) {
            $this->forget($topic);
        }
        $this->state['channels'][$topic] = $channel;
        $this->answer($frame, 'ok', ['postgres_changes' => $shown]);
        if ($channel['changes'] !== []) {
            $this->send(null, null, $topic, 'system', ['message' => 'Subscribed to PostgreSQL', 'status' => 'ok', 'extension' => 'postgres_changes', 'channel' => $name]);
        }
        $replay = $config['broadcast']['replay'] ?? null;
        if ($private && is_array($replay) && $channel['rights']['read']) {
            $this->replay($topic, $name, $replay);
        }
        if ($channel['presence'] && (! $private || $channel['rights']['present'])) {
            $now = (new Feed($this->project))->presence([$name])[$name];
            $this->state['channels'][$topic]['known'] = $now;
            $this->send($channel['join'], null, $topic, 'presence_state', self::people($now));
        }
    }

    private function read(string $token): ?Caller
    {
        $access = new Access($this->project);
        $role = $access->keyRole($token);
        if ($role !== null) {
            return new Caller($role, ['role' => $role]);
        }
        $claims = $access->anyone($token);
        if ($claims === null || ! in_array($claims['role'] ?? null, Caller::ROLES, true)) {
            return null;
        }

        return new Caller($claims['role'], $claims);
    }

    /**
     * What the policies on realtime.messages let somebody do on a private channel
     *
     * @return array{read:bool,send:bool,present:bool,track:bool,store:bool}
     */
    public static function may(Project $project, Caller $caller, string $name): array
    {
        return (new self($project, '', []))->rights($caller, $name);
    }

    private function rights(Caller $caller, string $name): array
    {
        if ($caller->isService()) {
            return ['read' => true, 'send' => true, 'present' => true, 'track' => true, 'store' => true];
        }
        $caller = $caller->with(['realtime.topic' => $name]);
        $db = $this->project->db;
        $may = [];
        foreach (['broadcast' => 'read', 'presence' => 'present'] as $extension => $right) {
            try {
                $db->transaction(function () use ($db, $caller, $extension, $name) {
                    $db->run($this->project->sql('insert into {realtime.messages} (uuid, topic, extension, private, persisted, inserted_at, updated_at) values (?, ?, ?, ?, ?, ?, ?)'), [$id = Uuid::v4(), $name, $extension, true, false, Time::now(), Time::now()]);
                    throw new Tried(count($this->project->engine()->cells($caller, 'select t.id from realtime.messages as t where t.uuid = '.Literal::text($id), ['id'])));
                });
            } catch (Tried $tried) {
                $may[$right] = $tried->count > 0;
            } catch (SqlError|DbError $error) {
                $this->trouble($error);
                $may[$right] = false;
            }
        }
        foreach (['broadcast' => 'send', 'presence' => 'track', 'persistence' => 'store'] as $extension => $right) {
            $may[$right] = false;
            try {
                $db->transaction(function () use ($caller, $extension, $name) {
                    $row = ['uuid' => Uuid::v4(), 'topic' => $name, 'extension' => $extension, 'private' => true];
                    $this->project->engine()->insert($caller, $this->project->catalog()->find('realtime', 'messages'), [$row], array_keys($row), null, true, false);
                    throw new Tried(1);
                });
            } catch (Tried) {
                $may[$right] = true;
            } catch (SqlError|DbError $error) {
                if ($error->sqlstate !== '42501') {
                    $this->trouble($error);
                }
            }
        }

        return $may;
    }

    private function trouble(\Throwable $error): void
    {
        $this->project->host?->log('realtime', 'error', $error->getMessage());
    }

    private function subscription(array $one, int $number, Caller $caller): array
    {
        $text = fn (string $name) => is_string($one[$name] ?? null) ? $one[$name] : '';
        $schema = $text('schema') ?: 'public';
        $table = $text('table') ?: '*';
        $event = strtoupper($text('event') ?: '*');
        if (! in_array($event, ['*', 'INSERT', 'UPDATE', 'DELETE'], true)) {
            throw new Fail(400, 'invalid_event', "Unknown event {$event}");
        }
        $filter = [];
        if ($text('filter') !== '') {
            $found = $table === '*' ? null : $this->project->catalog()->find($schema, $table);
            if ($found === null) {
                throw new Fail(400, 'invalid_filter', 'A filter needs the name of a table that exists');
            }
            $filter = Filter::read($text('filter'), $found);
            $columns = $this->project->catalog()->grantedColumns("{$schema}.{$table}", $caller->role, 'select');
            if ($columns !== null && ($closed = array_diff(array_column($filter, 'column'), $columns)) !== []) {
                throw new Fail(400, 'invalid_filter', 'invalid column for filter '.reset($closed));
            }
        }

        return ['id' => $number, 'schema' => $schema, 'table' => $table, 'event' => $event, 'filter' => $filter, 'select' => is_array($one['select'] ?? null) ? array_values(array_filter($one['select'], fn ($one) => is_string($one))) : null];
    }

    private function replay(string $topic, string $name, array $how): void
    {
        $since = is_numeric($how['since'] ?? null) ? (float) $how['since'] / 1000 : 0;
        $limit = min(100, max(1, (int) ($how['limit'] ?? 25)));
        $rows = $this->project->db->all($this->project->sql('select * from {realtime.messages} where topic = ? and private = ? and persisted = ? and inserted_at > ? and expires_at > ? order by id desc limit '.$limit),
            [$name, true, true, gmdate('Y-m-d H:i:s', (int) $since).sprintf('.%06d', ($since - floor($since)) * 1e6), Time::now()]);
        foreach (array_reverse($rows) as $row) {
            $this->show($topic, $row, true);
        }
    }

    // ------------------------------------------------------------------ what a client sends

    private function leave(array $frame): void
    {
        $topic = $frame['topic'];
        $this->forget($topic);
        $this->answer($frame, 'ok');
        $this->send($frame['join'], $frame['ref'], $topic, 'phx_close', []);
    }

    private function forget(string $topic): void
    {
        if ($this->state['channels'][$topic]['ref'] !== null) {
            $this->project->db->run($this->project->sql('delete from {realtime.presence} where topic = ? and session = ?'), [substr($topic, 9), $this->id]);
            $this->moved[substr($topic, 9)] = true;
        }
        unset($this->state['channels'][$topic]);
    }

    private function close(string $topic, string $why): void
    {
        $join = $this->state['channels'][$topic]['join'];
        $this->send(null, null, $topic, 'system', ['message' => $why, 'status' => 'error', 'extension' => 'system', 'channel' => substr($topic, 9)]);
        $this->forget($topic);
        $this->send($join, $join, $topic, 'phx_close', []);
    }

    private function token(array $frame): void
    {
        $token = $frame['payload']['access_token'] ?? null;
        if (! is_string($token)) {
            return;
        }
        $caller = $this->read($token);
        $topic = $frame['topic'];
        if ($caller === null) {
            $this->close($topic, 'Token has expired or is not valid');

            return;
        }
        $channel = &$this->state['channels'][$topic];
        [$channel['role'], $channel['claims']] = [$caller->role, $caller->claims];
        if ($channel['private']) {
            $channel['rights'] = $this->rights($caller, substr($topic, 9));
            if (! $channel['rights']['read'] && ! $channel['rights']['present']) {
                $this->close($topic, 'You no longer have permissions to read from this Channel topic');
            }
        }
    }

    private function broadcast(array $frame): void
    {
        $channel = $this->state['channels'][$frame['topic']];
        $payload = $frame['payload'];
        $keep = $payload['persist'] ?? false;
        $refuse = function (string $why) use ($channel, $frame, $keep) {
            if ($channel['ack'] || $keep) {
                $this->answer($frame, 'error', ['error' => $why, 'reason' => $why]);
            }
        };
        $body = $payload['raw'] ?? (isset($payload['binary']) ? Json::encode(['socket:bytes' => $payload['binary']]) : Json::encode($payload['payload'] ?? new \stdClass));
        if (strlen($body) > self::LARGEST) {
            $refuse('Payload size exceeds the limit');

            return;
        }
        if ($channel['private'] && ! $channel['rights']['send']) {
            $refuse('You do not have permissions to write to this Channel topic');

            return;
        }
        $ttl = null;
        if ($keep) {
            if (! $channel['private'] || ! $channel['rights']['store']) {
                $refuse($channel['private'] ? 'You do not have permissions to store messages on this Channel topic' : 'Only messages on a private channel can be stored');

                return;
            }
            if (is_array($keep) && isset($keep['ttl'])) {
                $ttl = $keep['ttl'];
                if (! is_int($ttl) || $ttl < 1 || $ttl > Outbox::STORED) {
                    $refuse('ttl must be between 1 and '.Outbox::STORED.' seconds');

                    return;
                }
            }
        }
        (new Outbox($this->project))->message(substr($frame['topic'], 9), mb_substr((string) ($payload['event'] ?? ''), 0, 255), $body, $channel['private'], $this->id, (bool) $keep, $ttl);
        if ($channel['ack']) {
            $this->answer($frame, 'ok');
        }
    }

    private function presence(array $frame): void
    {
        $topic = $frame['topic'];
        $channel = &$this->state['channels'][$topic];
        $name = substr($topic, 9);
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        if ($channel['private'] && ! $channel['rights']['track']) {
            $this->answer($frame, 'error', ['reason' => 'You do not have permissions to track presence on this Channel topic']);

            return;
        }
        $db->run($sql('delete from {realtime.presence} where topic = ? and session = ?'), [$name, $this->id]);
        $channel['ref'] = null;
        if (strtolower((string) ($frame['payload']['event'] ?? '')) !== 'untrack') {
            $meta = Json::encode((object) ($frame['payload']['payload'] ?? []));
            if (strlen($meta) > self::LARGEST) {
                $this->answer($frame, 'error', ['reason' => 'Payload size exceeds the limit']);

                return;
            }
            $channel['ref'] = bin2hex(random_bytes(8));
            $db->run($sql('insert into {realtime.presence} (topic, session, presence_key, ref, meta, seen_at) values (?, ?, ?, ?, ?, ?)'), [$name, $this->id, $channel['key'], $channel['ref'], $meta, Time::now()]);
        }
        $this->moved[$name] = true;
        $this->answer($frame, 'ok');
    }

    // ------------------------------------------------------------------ what a client gets

    /** @return list<string> the topics whose messages matter here */
    public function topics(): array
    {
        return array_map(fn ($topic) => substr($topic, 9), array_keys($this->state['channels']));
    }

    /** @return list<string> */
    public function presenceTopics(): array
    {
        return array_map(fn ($topic) => substr($topic, 9), array_keys(array_filter($this->state['channels'], fn ($channel) => $channel['presence'] && (! $channel['private'] || $channel['rights']['present']))));
    }

    /** @return list<array{0:string,1:string}> */
    public function tables(): array
    {
        $tables = [];
        foreach ($this->state['channels'] as $channel) {
            foreach ($channel['changes'] as $one) {
                $tables["{$one['schema']}.{$one['table']}"] = [$one['schema'], $one['table']];
            }
        }

        return array_values($tables);
    }

    public function message(array $row): void
    {
        $topic = 'realtime:'.$row['topic'];
        $channel = $this->state['channels'][$topic] ?? null;
        if ($channel === null || (bool) $row['private'] !== $channel['private'] || ($channel['private'] && ! $channel['rights']['read']) || $row['extension'] !== 'broadcast'
            || ($row['sender'] === $this->id && ! $channel['self'])) {
            return;
        }
        $this->show($topic, $row, false);
    }

    private function show(string $topic, array $row, bool $replayed): void
    {
        $meta = ['id' => $row['uuid']] + ($replayed ? ['replayed' => true] : []);
        if (preg_match('/^\{"socket:bytes": ?"([^"]*)"\}$/', $row['payload'] ?? '', $m)) {
            if ($this->state['lists']) {
                $this->out[] = ['text' => Frame::bytes($topic, (string) $row['event'], base64_decode($m[1]), Json::encode($meta)), 'binary' => true];
            }

            return;
        }
        $this->send(null, null, $topic, 'broadcast', '{"type":"broadcast","event":'.Json::encode($row['event']).',"payload":'.($row['payload'] ?? '{}').',"meta":'.Json::encode($meta).'}');
    }

    /** A row changed. Only somebody who may read the row hears of it. */
    public function change(array $row): void
    {
        $record = null;
        foreach ($this->state['channels'] as $topic => $channel) {
            $wanted = array_filter($channel['changes'], fn ($one) => $one['schema'] === $row['schema_name'] && ($one['table'] === '*' || $one['table'] === $row['table_name']) && ($one['event'] === '*' || $one['event'] === $row['type']));
            if ($wanted === []) {
                continue;
            }
            $table = $this->project->catalog()->find($row['schema_name'], $row['table_name']);
            if ($table === null) {
                return;
            }
            $caller = new Caller($channel['role'], $channel['claims']);
            // Who may read some of the columns hears of those, if the key is among them
            $columns = $this->project->catalog()->grantedColumns("{$table['schema']}.{$table['name']}", $caller->role, 'select');
            if ($columns !== null && ($columns === [] || array_diff(Catalog::key($table), $columns) !== [])) {
                continue;
            }
            $wanted = array_filter($wanted, fn ($one) => $columns === null || array_diff(array_column($one['filter'], 'column'), $columns) === []);
            $open = fn (?string $json) => $columns === null ? $json ?? '{}' : self::some($json, $columns);
            $record ??= [Json::arrays($row['record']), Json::arrays($row['old_record'])];
            $compare = $row['type'] === 'DELETE' ? $record[1] : $record[0];
            $ids = array_values(array_map(fn ($one) => $one['id'], array_filter($wanted, fn ($one) => Filter::matches($this->project, $one['filter'], $table, $compare))));
            if ($ids === [] || ! $this->mayRead($caller, $table, $row['type'], $record[0], $row['record'] ?? '{}')) {
                continue;
            }
            $this->send(null, null, $topic, 'postgres_changes', '{"ids":'.Json::encode($ids).',"data":{"schema":'.Json::encode($row['schema_name']).',"table":'.Json::encode($row['table_name']).',"commit_timestamp":'.Json::encode(Time::zulu($row['created_at'])).',"type":'.Json::encode($row['type'])
                .',"columns":'.Json::encode(array_values(array_map(fn ($name, $column) => ['name' => $name, 'type' => self::typeName($column['type'])], array_keys($shown = $columns === null ? $table['columns'] : array_intersect_key($table['columns'], array_flip($columns))), $shown)))
                .',"record":'.$open($row['record']).',"old_record":'.$open($row['old_record']).',"errors":null}}');
        }
    }

    /**
     * The row may have changed again since. Whoever may see it now hears what it held then only if they
     * might have seen that too, so a draft stays a draft after it was published.
     */
    private function sawThen(Caller $caller, array $table, string $json, array $record, string $from): bool
    {
        $engine = $this->project->engine();
        try {
            if ($engine->sees($caller, $table, $json)) {
                return true;
            }
        } catch (SqlError|DbError) {
            // A policy that can't be asked about values alone. Then it has to be the row as it is.
        }
        $names = array_keys($record);
        $now = $engine->cells(Caller::service(), 'select '.implode(', ', array_map(fn ($name) => 't.'.\Socket\Core\Db\Db::quote((string) $name), $names)).$from, $names)[0] ?? null;

        return $now !== null && array_map(fn ($value) => json_decode($value, true), $now) == $record;
    }

    /** Some of the columns of a row, each as it is written there */
    private static function some(?string $json, array $columns): string
    {
        // Values are left as text, because a long number would be rounded
        preg_match_all('/\G[{,]\s*(?<name>"(?:[^"\\\\]|\\\\.)*+")\s*:\s*(?<value>"(?:[^"\\\\]|\\\\.)*+"|[\[{](?:[^\[\]{}"]++|(?&value))*+[\]}]|[^\[\]{}",\s]++)\s*/s', $json ?? '{}', $found, PREG_SET_ORDER);

        return '{'.implode(',', array_map(fn ($one) => "{$one['name']}:{$one['value']}", array_filter($found, fn ($one) => in_array(json_decode($one['name']), $columns, true)))).'}';
    }

    private static function typeName(string $type): string
    {
        return str_ends_with($type, '[]') ? '_'.Types::short(substr($type, 0, -2)) : Types::short($type);
    }

    private function mayRead(Caller $caller, array $table, string $type, array $record, string $json): bool
    {
        if ($caller->isService()) {
            return true;
        }
        if ($type === 'DELETE') {
            // The row is gone, so no policy can be asked. Only its key is sent, as Supabase does.
            return true;
        }
        $key = Catalog::key($table);
        if ($key === []) {
            return false;
        }
        $where = [];
        foreach ($key as $name) {
            $value = $record[$name] ?? null;
            if ($value === null || ! is_scalar($value)) {
                return false;
            }
            $where[] = 't.'.\Socket\Core\Db\Db::quote($name).' = '.Literal::text(is_bool($value) ? ($value ? 'true' : 'false') : (string) $value).'::'.$table['columns'][$name]['type'];
        }
        try {
            $from = ' from '.\Socket\Core\Db\Db::quote($table['schema']).'.'.\Socket\Core\Db\Db::quote($table['name']).' as t where '.implode(' and ', $where);

            return $this->project->engine()->cells($caller, 'select 1 as one'.$from, ['one']) !== [] && $this->sawThen($caller, $table, $json, $record, $from);
        } catch (SqlError|DbError $error) {
            $this->trouble($error);

            return false;
        }
    }

    /** @param array<string,array{key:string,meta:string}> $now ref => presence */
    public static function people(array $now): string
    {
        $people = [];
        foreach ($now as $ref => $one) {
            $meta = trim($one['meta']);
            $people[$one['key']][] = '{"phx_ref":'.Json::encode((string) $ref).($meta === '{}' || $meta === '' ? '}' : ','.ltrim(substr($meta, 1)));
        }

        return '{'.implode(',', array_map(fn ($key, $metas) => Json::encode((string) $key).':{"metas":['.implode(',', $metas).']}', array_keys($people), $people)).'}';
    }

    /** @param array<string,array{key:string,meta:string}> $now */
    public function present(string $name, array $now): void
    {
        $topic = "realtime:{$name}";
        if (! isset($this->state['channels'][$topic])) {
            return;
        }
        $known = $this->state['channels'][$topic]['known'];
        $joins = array_diff_key($now, $known);
        $leaves = array_diff_key($known, $now);
        if ($joins === [] && $leaves === []) {
            return;
        }
        $this->state['channels'][$topic]['known'] = $now;
        $this->send(null, null, $topic, 'presence_diff', '{"joins":'.self::people($joins).',"leaves":'.self::people($leaves).'}');
    }

    /** Channels whose token has run out are closed. The client joins again with a new one. */
    public function expire(): void
    {
        foreach ($this->state['channels'] as $topic => $channel) {
            if (isset($channel['claims']['exp']) && $channel['claims']['exp'] < time()) {
                $this->close($topic, 'Token has expired');
            }
        }
    }

    /** Says that this client is still there */
    public function alive(): void
    {
        $this->project->db->run($this->project->sql('update {realtime.presence} set seen_at = ? where session = ?'), [Time::now(), $this->id]);
    }

    public function end(): void
    {
        foreach (array_keys($this->state['channels']) as $topic) {
            $this->forget($topic);
        }
    }
}
