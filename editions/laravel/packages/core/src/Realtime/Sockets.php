<?php

namespace Socket\Core\Realtime;

use Socket\Core\Access;
use Socket\Core\Fail;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Time;

/**
 * The websocket server, for a server that may keep a program running. One process serves every
 * client, and reads the same outbox that the short requests read.
 */
final class Sockets
{
    private const LARGEST = 1_048_576;

    private const CLIENTS = 5000;

    /** @var array<int,array{socket:resource,in:string,out:string,part:string,kind:int,session:?Session,seen:int,project:?Project}> */
    private array $clients = [];

    /** @var array<string,array{project:Project,marks:array,moved:array<string,true>,presence:int}> */
    private array $rooms = [];

    private bool $stop = false;

    /** @param \Closure(string $path, string $host):?Project $find the project that an address belongs to */
    public function __construct(private \Closure $find) {}

    private static function sign(Project $project): string
    {
        return $project->path('realtime.alive');
    }

    /** Whether a websocket server said within the last seconds that it is there */
    public static function running(Project $project): bool
    {
        $file = self::sign($project);

        return is_file($file) && (int) @file_get_contents($file) > time() - 20;
    }

    /** @param list<Project> $projects the ones to announce the server to @param ?\Closure():bool $over asked every few seconds whether to end */
    public function run(string $address, array $projects, ?\Closure $log = null, ?\Closure $over = null): void
    {
        $server = @stream_socket_server("tcp://{$address}", $code, $why);
        if ($server === false) {
            throw new \RuntimeException("Cannot listen on {$address}: {$why}");
        }
        stream_set_blocking($server, false);
        if (function_exists('pcntl_async_signals')) {
            pcntl_async_signals(true);
            foreach ([SIGTERM, SIGINT] as $signal) {
                pcntl_signal($signal, fn () => $this->stop = true);
            }
        }
        $beat = 0;
        $feed = 0.0;
        while (! $this->stop) {
            if (time() - $beat >= 5) {
                $beat = time();
                foreach ($projects as $project) {
                    @file_put_contents(self::sign($project), (string) $beat);
                }
                $this->sweep();
                $this->stop = $this->stop || ($over !== null && $over());
            }
            $read = [$server, ...array_column($this->clients, 'socket')];
            $write = array_column(array_filter($this->clients, fn ($client) => $client['out'] !== ''), 'socket');
            $none = null;
            if (@stream_select($read, $write, $none, 0, 100_000) > 0) {
                foreach ($read as $socket) {
                    $socket === $server ? $this->accept($server) : $this->hear((int) $socket);
                }
                foreach ($write as $socket) {
                    $this->flush((int) $socket);
                }
            }
            if (microtime(true) - $feed >= 0.1) {
                $feed = microtime(true);
                foreach (array_keys($this->rooms) as $ref) {
                    try {
                        $this->news($ref);
                    } catch (\Throwable $error) {
                        $log && $log($error->getMessage());
                        // The database went away. A supervisor starts this program again.
                        if ($error instanceof \Socket\Core\Db\DbError && in_array($error->sqlstate, ['08006', '57P01', 'HY000'], true)) {
                            $this->stop = true;
                        }
                    }
                }
            }
        }
        foreach ($projects as $project) {
            @unlink(self::sign($project));
        }
        foreach (array_keys($this->clients) as $id) {
            $this->drop($id, 1001);
        }
    }

    private function accept($server): void
    {
        $socket = @stream_socket_accept($server, 0);
        if ($socket === false) {
            return;
        }
        if (count($this->clients) >= self::CLIENTS) {
            fclose($socket);

            return;
        }
        stream_set_blocking($socket, false);
        $this->clients[(int) $socket] = ['socket' => $socket, 'in' => '', 'out' => '', 'part' => '', 'kind' => 0, 'session' => null, 'seen' => time(), 'project' => null];
    }

    private function hear(int $id): void
    {
        if (! isset($this->clients[$id])) {
            return;
        }
        $client = &$this->clients[$id];
        $data = @fread($client['socket'], 65_536);
        if ($data === false || ($data === '' && feof($client['socket']))) {
            $this->drop($id);

            return;
        }
        $client['in'] .= $data;
        $client['seen'] = time();
        try {
            if ($client['session'] === null) {
                if (strlen($client['in']) > 16_384) {
                    $this->drop($id);
                } elseif (str_contains($client['in'], "\r\n\r\n")) {
                    $this->greet($id);
                }

                return;
            }
            while (isset($this->clients[$id]) && $this->frame($id));
            if (isset($this->clients[$id])) {
                $this->pass($id);
            }
        } catch (\Throwable $error) {
            ($client['project'] ?? null)?->host?->log('realtime', 'error', $error->getMessage(), ['at' => basename($error->getFile()).':'.$error->getLine()]);
            $this->drop($id, 1011);
        }
    }

    private function refuse(int $id, int $status, string $why): void
    {
        $this->clients[$id]['out'] = "HTTP/1.1 {$status} {$why}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n";
        $this->flush($id);
        $this->drop($id);
    }

    private function greet(int $id): void
    {
        $client = &$this->clients[$id];
        [$head, $rest] = explode("\r\n\r\n", $client['in'], 2);
        $lines = explode("\r\n", $head);
        [$method, $target] = explode(' ', $lines[0]) + ['', ''];
        $headers = [];
        foreach (array_slice($lines, 1) as $line) {
            [$name, $value] = explode(':', $line, 2) + ['', ''];
            $headers[strtolower(trim($name))] = trim($value);
        }
        [$path, $query] = explode('?', $target, 2) + ['', ''];
        $key = $headers['sec-websocket-key'] ?? '';
        if ($method !== 'GET' || strtolower($headers['upgrade'] ?? '') !== 'websocket' || $key === '' || ! str_ends_with($path, '/realtime/v1/websocket')) {
            $this->refuse($id, 404, 'Not Found');

            return;
        }
        $project = ($this->find)(substr($path, 0, -22), $headers['x-forwarded-host'] ?? $headers['host'] ?? '');
        if ($project === null) {
            $this->refuse($id, 404, 'Not Found');

            return;
        }
        $project->host?->refresh($project);
        $request = new Request('GET', $path, $query, $headers);
        try {
            $caller = (new Access($project))->caller($request);
        } catch (Fail) {
            $this->refuse($id, 401, 'Unauthorized');

            return;
        }
        $client['project'] = $project;
        $client['session'] = Session::begin($project, ($request->param('vsn') ?? '1.0.0') !== '1.0.0', $caller);
        $client['in'] = $rest;
        $client['out'] .= "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ".base64_encode(sha1($key.'258EAFA5-E914-47DA-95CA-C5AB0DC85B11', true))."\r\n\r\n";
        $this->rooms[$project->ref()] ??= ['project' => $project, 'marks' => (new Feed($project))->start(), 'moved' => [], 'presence' => 0];
        $this->flush($id);
        while (isset($this->clients[$id]) && $this->frame($id));
        if (isset($this->clients[$id])) {
            $this->pass($id);
        }
    }

    /** Takes one frame from what arrived. @return bool whether there was a whole one */
    private function frame(int $id): bool
    {
        $client = &$this->clients[$id];
        $in = $client['in'];
        if (strlen($in) < 2) {
            return false;
        }
        [$first, $second] = [ord($in[0]), ord($in[1])];
        $size = $second & 127;
        $at = 2;
        if ($size === 126) {
            if (strlen($in) < 4) {
                return false;
            }
            $size = unpack('n', $in, 2)[1];
            $at = 4;
        } elseif ($size === 127) {
            if (strlen($in) < 10) {
                return false;
            }
            $size = unpack('J', $in, 2)[1];
            $at = 10;
        }
        if (($second & 128) === 0 || ($first & 0x70) !== 0 || $size < 0 || $size + strlen($client['part']) > self::LARGEST) {
            $this->drop($id, $size > self::LARGEST ? 1009 : 1002);

            return false;
        }
        if (strlen($in) < $at + 4 + $size) {
            return false;
        }
        $mask = substr($in, $at, 4);
        $data = $size === 0 ? '' : substr($in, $at + 4, $size) ^ substr(str_repeat($mask, intdiv($size, 4) + 1), 0, $size);
        $client['in'] = substr($in, $at + 4 + $size);
        $kind = $first & 15;
        switch ($kind) {
            case 8:
                $this->drop($id, 1000);

                return false;
            case 9:
                $this->write($id, $data, 10);

                return true;
            case 10:
                return true;
            case 0:
            case 1:
            case 2:
                $client['kind'] = $kind ?: $client['kind'];
                $client['part'] .= $data;
                if (($first & 128) !== 0) {
                    $whole = $client['part'];
                    $client['part'] = '';
                    $message = Frame::read($whole, $client['kind'] === 2);
                    if ($message !== null) {
                        if ($message['event'] === 'phx_join') {
                            // Whoever joins now hears what comes after, not what is still on its way to others
                            $this->news($client['project']->ref());
                            if (! isset($this->clients[$id])) {
                                return false;
                            }
                        }
                        $client['session']->receive($message);
                    }
                }

                return true;
        }
        $this->drop($id, 1002);

        return false;
    }

    private function write(int $id, string $data, int $kind): void
    {
        $size = strlen($data);
        $this->clients[$id]['out'] .= chr(128 | $kind).($size < 126 ? chr($size) : ($size < 65_536 ? chr(126).pack('n', $size) : chr(127).pack('J', $size))).$data;
    }

    /** Sends what a session has ready */
    private function pass(int $id): void
    {
        $session = $this->clients[$id]['session'];
        foreach ($session->moved as $name => $_) {
            $this->rooms[$this->clients[$id]['project']->ref()]['moved'][$name] = true;
        }
        $session->moved = [];
        foreach ($session->out as $message) {
            $this->write($id, $message['text'], $message['binary'] ? 2 : 1);
        }
        $session->out = [];
        // Somebody who does not read is not waited for
        if (strlen($this->clients[$id]['out']) > self::LARGEST * 8) {
            $this->drop($id);
        } elseif ($this->clients[$id]['out'] !== '') {
            $this->flush($id);
        }
    }

    private function flush(int $id): void
    {
        if (! isset($this->clients[$id])) {
            return;
        }
        $sent = @fwrite($this->clients[$id]['socket'], $this->clients[$id]['out']);
        if ($sent === false) {
            $this->drop($id);
        } else {
            $this->clients[$id]['out'] = substr($this->clients[$id]['out'], $sent);
        }
    }

    private function drop(int $id, ?int $code = null): void
    {
        $client = $this->clients[$id] ?? null;
        if ($client === null) {
            return;
        }
        if ($code !== null && $client['session'] !== null) {
            @fwrite($client['socket'], $client['out'].chr(136).chr(2).pack('n', $code));
        }
        unset($this->clients[$id]);
        @fclose($client['socket']);
        if ($client['session'] !== null) {
            try {
                $client['session']->end();
                foreach ($client['session']->moved as $name => $_) {
                    $this->rooms[$client['project']->ref()]['moved'][$name] = true;
                }
            } catch (\Throwable) {
                // Presence runs out by itself
            }
        }
    }

    /** Hands what is new to everybody it is for */
    private function news(string $ref): void
    {
        if (! isset($this->rooms[$ref])) {
            return;
        }
        $room = &$this->rooms[$ref];
        $project = $room['project'];
        $members = array_filter($this->clients, fn ($client) => $client['session'] !== null && $client['project'] === $project);
        if ($members === []) {
            unset($this->rooms[$ref]);

            return;
        }
        $feed = new Feed($project);
        $messages = $feed->messages($room['marks']['messages'], null);
        $changes = $feed->changes($room['marks']['changes'], null);
        if ($changes !== []) {
            // A change may be of a table that was made after this program began
            $project->useCatalog(null);
        }
        $names = [];
        $all = time() - $room['presence'] >= 5;
        foreach ($members as $id => $client) {
            foreach ($client['session']->presenceTopics() as $name) {
                if ($all || isset($room['moved'][$name])) {
                    $names[$name][] = $id;
                }
            }
        }
        $room['moved'] = [];
        if ($all) {
            $room['presence'] = time();
        }
        $presence = [];
        foreach (array_chunk(array_map(strval(...), array_keys($names)), 200) as $some) {
            $presence += $feed->presence($some);
        }
        foreach ($members as $id => $client) {
            foreach ($messages as $row) {
                $client['session']->message($row);
            }
            foreach ($changes as $row) {
                $client['session']->change($row);
            }
        }
        foreach ($names as $name => $ids) {
            foreach ($ids as $id) {
                $members[$id]['session']->present((string) $name, $presence[$name] ?? []);
            }
        }
        foreach (array_keys($members) as $id) {
            $this->pass($id);
        }
    }

    private function sweep(): void
    {
        foreach ($this->clients as $id => $client) {
            if ($client['seen'] < time() - Session::GONE || ($client['session'] === null && $client['seen'] < time() - 10)) {
                $this->drop($id, 1000);
            } elseif ($client['session'] !== null) {
                $client['session']->expire();
                $client['session']->alive();
                $this->pass($id);
            }
        }
        foreach ($this->rooms as $room) {
            // Somebody may have changed a setting or replaced a key since
            $room['project']->host?->refresh($room['project']);
            $room['project']->useCatalog(null);
            (new Feed($room['project']))->tidy();
        }
    }
}
