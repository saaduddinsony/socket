<?php

namespace Socket\Core\Realtime;

use Socket\Core\Access;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;

/**
 * Realtime at /realtime/v1.
 *
 * A shared host keeps no connection open. There the client asks again every second or so, with
 * the small add-on at /realtime/v1/client.js. Where a websocket server runs, the add-on uses it.
 */
final class Api
{
    public function __construct(private Project $project) {}

    public function handle(Request $request): Reply
    {
        $path = rtrim($request->path, '/');
        $method = $request->method;
        if ($path === '/client.js' && ($method === 'GET' || $method === 'HEAD')) {
            return new Reply(200, (string) file_get_contents(__DIR__.'/../../resources/realtime.js'), ['content-type' => 'text/javascript; charset=utf-8', 'cache-control' => 'public, max-age=3600', 'access-control-allow-origin' => '*']);
        }
        if ($path === '/info') {
            return Reply::json(['websocket' => Sockets::running($this->project), 'every' => $this->every()], 200, ['cache-control' => 'no-store']);
        }
        if ($path === '/poll' && $method === 'POST') {
            return $this->poll($request);
        }
        if ($path === '/websocket') {
            throw new Fail(426, 'websocket_unavailable', 'This server keeps no WebSocket open. Use the add-on at '.$this->project->url().'/realtime/v1/client.js, which asks for news instead.');
        }
        if ($path === '/api/broadcast' && $method === 'POST') {
            return $this->batch($request);
        }
        if ($method === 'POST' && preg_match('#^/api/broadcast/([^/]+)/events/([^/]+)$#', $path, $m)) {
            return $this->one($request, rawurldecode($m[1]), rawurldecode($m[2]));
        }
        throw new Fail(404, 'not_found', 'There is nothing at this address');
    }

    private function every(): int
    {
        return min(60_000, max(250, (int) $this->project->setting('realtime.poll_ms', 1000)));
    }

    private function poll(Request $request): Reply
    {
        $caller = (new Access($this->project))->caller($request);
        $body = json_decode($request->body(), true, 512);
        if (! is_array($body)) {
            throw new Fail(400, 'invalid_request', 'The body is not valid JSON');
        }
        $feed = new Feed($this->project);
        $db = $this->project->db;
        $sql = $this->project->sql(...);
        $id = $body['session'] ?? null;
        if ($id === null) {
            $session = Session::begin($this->project, ($request->param('vsn') ?? '1.0.0') !== '1.0.0', $caller);
            $marks = $feed->start();
            $before = null;
            if (random_int(1, 20) === 1) {
                $feed->tidy();
            }
        } else {
            $row = is_string($id) ? $db->one($sql('select state, seen_at from {realtime.sessions} where id = ?'), [$id]) : null;
            if ($row === null) {
                throw new Fail(410, 'session_gone', 'This connection is over. Connect again.');
            }
            $state = Json::arrays($row['state']);
            $marks = $state['marks'];
            $session = new Session($this->project, $id, $state['session']);
            $before = $row;
        }
        if (($body['close'] ?? false) === true) {
            $session->end();
            $db->run($sql('delete from {realtime.sessions} where id = ?'), [$session->id]);

            return Reply::json(['messages' => []]);
        }
        foreach (array_slice(is_array($body['send'] ?? null) ? $body['send'] : [], 0, 200) as $sent) {
            $binary = is_array($sent);
            $data = $binary ? base64_decode((string) ($sent['b'] ?? ''), true) : (string) $sent;
            $frame = $data === false ? null : Frame::read($data, $binary);
            if ($frame !== null) {
                $session->receive($frame);
            }
        }
        $session->expire();
        foreach ($feed->messages($marks['messages'], $session->topics()) as $row) {
            $session->message($row);
        }
        foreach ($feed->changes($marks['changes'], $session->tables()) as $row) {
            $session->change($row);
        }
        foreach ($feed->presence($session->presenceTopics()) as $name => $now) {
            $session->present($name, $now);
        }
        $state = Json::encode(['session' => $session->state, 'marks' => $marks]);
        if ($before === null) {
            $db->run($sql('insert into {realtime.sessions} (id, state, seen_at) values (?, ?, ?)'), [$session->id, $state, Time::now()]);
        } else {
            $late = Time::unix($before['seen_at']) < time() - 15;
            if ($late) {
                $session->alive();
            }
            if ($late || $state !== Json::encode(Json::arrays($before['state']))) {
                $db->run($sql('update {realtime.sessions} set state = ?, seen_at = ? where id = ?'), [$state, Time::now(), $session->id]);
            }
        }

        return Reply::json([
            'session' => $session->id, 'every' => $this->every(),
            'messages' => array_map(fn ($message) => $message['binary'] ? ['b' => base64_encode($message['text'])] : $message['text'], $session->out),
        ], 200, ['cache-control' => 'no-store']);
    }

    // ------------------------------------------------------------------ sending over HTTP

    private function batch(Request $request): Reply
    {
        $caller = (new Access($this->project))->caller($request);
        $body = Json::arrays($request->body());
        $messages = $body['messages'] ?? null;
        if (! is_array($messages) || ! array_is_list($messages) || $messages === [] || count($messages) > 100) {
            throw new Fail(422, 'validation_failed', 'Send up to 100 messages as { "messages": [ { "topic", "event", "payload" } ] }');
        }
        foreach ($messages as $message) {
            if (! is_string($message['topic'] ?? null) || ! is_string($message['event'] ?? null) || ! array_key_exists('payload', $message)) {
                throw new Fail(422, 'validation_failed', 'A message has a topic, an event and a payload');
            }
        }
        foreach ($messages as $message) {
            $private = ($message['private'] ?? false) === true;
            // A private message somebody may not send is dropped, as the batch route has always done
            if (! $private || Session::may($this->project, $caller, $message['topic'])['send']) {
                $this->put($message['topic'], $message['event'], Json::encode($message['payload']), $private, false, null);
            }
        }

        return new Reply(202, '');
    }

    private function one(Request $request, string $topic, string $event): Reply
    {
        $caller = (new Access($this->project))->caller($request);
        $private = $request->param('private') === 'true';
        $ttl = $request->param('persist[ttl]');
        $keep = $request->param('persist') === 'true' || $ttl !== null;
        if ($private) {
            $may = Session::may($this->project, $caller, $topic);
            if (! $may['send'] || ($keep && ! $may['store'])) {
                throw new Fail(403, 'unauthorized', 'You do not have permissions to '.($may['send'] ? 'store messages on' : 'write to').' this Channel topic');
            }
        } elseif ($keep) {
            throw new Fail(422, 'validation_failed', 'Only messages on a private channel can be stored');
        }
        if ($ttl !== null && (! ctype_digit($ttl) || (int) $ttl < 1 || (int) $ttl > Outbox::STORED)) {
            throw new Fail(422, 'validation_failed', 'ttl must be between 1 and '.Outbox::STORED.' seconds');
        }
        $body = $request->body();
        if ($request->contentType()[0] === 'application/octet-stream') {
            $body = Json::encode(['socket:bytes' => base64_encode($body)]);
        } elseif (! json_validate($body)) {
            throw new Fail(422, 'validation_failed', 'The payload is not valid JSON');
        }
        $this->put($topic, $event, $body, $private, $keep, $ttl === null ? null : (int) $ttl);

        return new Reply(202, '');
    }

    private function put(string $topic, string $event, string $payload, bool $private, bool $keep, ?int $ttl): void
    {
        if (strlen($payload) > Session::LARGEST) {
            throw new Fail(413, 'payload_too_large', 'Payload size exceeds the limit');
        }
        (new Outbox($this->project))->message(mb_substr($topic, 0, 255), mb_substr($event, 0, 255), $payload, $private, null, $keep, $ttl);
    }
}
