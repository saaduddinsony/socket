<?php

namespace Socket\Core\Functions;

use Socket\Core\Access;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Net;

/**
 * Runs a server function. TypeScript runs in Deno, where the server has it and lets PHP start
 * programs. PHP functions run inside Socket itself, so they may do whatever the hosting account
 * may do, and the owner has to switch them on in the dashboard first.
 */
final class Runner
{
    public function __construct(private Project $project) {}

    public static function isPhp(array $row): bool
    {
        return str_ends_with($row['entrypoint'], '.php');
    }

    public function call(array $row, Request $request): Reply
    {
        $store = new Store($this->project);
        $run = bin2hex(random_bytes(8));
        $began = microtime(true);
        $log = fn (string $level, string $message) => $store->log($row['slug'], 'log', $level, $message, null, null, $run);
        $done = function (int $status) use ($store, $row, $request, $began, $run) {
            $store->log($row['slug'], 'request', $status >= 500 ? 'error' : 'info', "{$request->method} {$request->path}", $status, (int) round((microtime(true) - $began) * 1000), $run);
        };
        try {
            $reply = self::isPhp($row) ? $this->php($row, $request, $store, $log) : $this->typescript($store->unpack($row), $row, $request, $store->environment(), $log);
        } catch (Fail $fail) {
            $done($fail->status);
            throw $fail;
        } catch (\Throwable $error) {
            $store->log($row['slug'], 'error', 'error', $error->getMessage().' at '.basename($error->getFile()).':'.$error->getLine(), null, null, $run);
            $done(500);

            return Reply::json(['code' => 'WORKER_ERROR', 'message' => 'Function exited due to an error (please check logs)'], 500);
        }
        $done($reply->status);

        return $reply;
    }

    // ------------------------------------------------------------------ PHP

    private function php(array $row, Request $request, Store $store, \Closure $log): Reply
    {
        if ($this->project->setting('functions.php') !== true) {
            throw new Fail(503, 'PHP_FUNCTIONS_OFF', 'PHP functions are switched off. The owner can switch them on in the dashboard.');
        }
        if (! $store->isAllowed($row)) {
            throw new Fail(503, 'PHP_FUNCTION_NOT_ALLOWED', 'An owner has to allow this version of the function: open it in the dashboard, read it and save it.');
        }
        $folder = $store->unpack($row);
        $token = Access::bearer($request);
        $claims = $token === '' ? null : (new Access($this->project))->anyone($token);
        $context = new Context($this->project, $request, $store->environment(), $claims, $log);
        $level = ob_get_level();
        ob_start();
        try {
            $function = (static fn (string $__file) => require $__file)($folder.'/'.$row['entrypoint']);
            $result = is_callable($function) ? $function($context) : $function;
            $printed = (string) ob_get_clean();
        } catch (\Throwable $error) {
            while (ob_get_level() > $level) {
                ob_end_clean();
            }
            throw $error;
        }
        if ($result instanceof Reply) {
            return $result;
        }
        if (is_string($result)) {
            return new Reply(200, $result, ['content-type' => 'text/plain; charset=utf-8']);
        }

        return $result === null || $result === 1 ? new Reply($printed === '' ? 204 : 200, $printed, ['content-type' => 'text/html; charset=utf-8']) : Reply::json($result);
    }

    // ------------------------------------------------------------------ Deno

    /** Where Deno is, or null. Looked up once in ten minutes. */
    public static function deno(Project $project): ?string
    {
        if (! function_exists('proc_open') || in_array('proc_open', array_map(trim(...), explode(',', (string) ini_get('disable_functions'))), true)) {
            return null;
        }
        $set = $project->setting('functions.deno');
        $note = $project->path('cache/deno');
        if (! is_string($set) && is_file($note) && filemtime($note) > time() - 600) {
            $known = (string) file_get_contents($note);

            return $known === '' ? null : $known;
        }
        $found = null;
        foreach (is_string($set) ? [$set] : [$project->path('bin/deno'), ...array_map(fn ($folder) => "{$folder}/deno", array_filter(explode(PATH_SEPARATOR, (string) getenv('PATH')))), '/usr/local/bin/deno', '/usr/bin/deno'] as $path) {
            if (@is_file($path) && @is_executable($path)) {
                $found = $path;
                break;
            }
        }
        @mkdir(dirname($note), 0700, true);
        @file_put_contents($note, (string) $found);

        return $found;
    }

    /**
     * Runs a piece of JavaScript or TypeScript that belongs to no function, for a workflow. It gets what it works on
     * and nothing else: no secrets of the project, and the same walls around it as a function.
     *
     * @return array{status:int,body:string,logs:list<string>}
     */
    public function piece(string $source, string $input, int $seconds): array
    {
        $folder = $this->project->path('cache/piece-'.bin2hex(random_bytes(8)));
        if (! @mkdir($folder, 0700, true) || @file_put_contents("{$folder}/index.ts", $source) !== strlen($source)) {
            throw new Fail(507, 'no_space', 'There is no room left on this server');
        }
        $logs = [];
        try {
            $reply = $this->typescript($folder, ['slug' => 'code', 'entrypoint' => 'index.ts'], new Request('POST', '/code', '', ['content-type' => 'application/json'], $input), ['SUPABASE_URL' => $this->project->url()], function (string $level, string $message) use (&$logs) {
                count($logs) < 200 && $logs[] = mb_strcut($message, 0, 2000);
            }, $seconds);
            $body = $reply->text(true);
        } finally {
            @unlink("{$folder}/index.ts");
            @rmdir($folder);
        }

        return ['status' => $reply->status, 'body' => $body, 'logs' => $logs];
    }

    /** @param array<string,string> $environment */
    private function typescript(string $folder, array $row, Request $request, array $environment, \Closure $log, ?int $seconds = null): Reply
    {
        $deno = self::deno($this->project);
        if ($deno === null) {
            throw new Fail(503, 'TYPESCRIPT_UNAVAILABLE', 'This server has no Deno, which TypeScript functions need. The function is stored. It runs once Socket is on a server with Deno, or write it in PHP.');
        }
        $limit = min(400, max(1, $seconds ?? (int) $this->project->setting('functions.seconds', 60)));
        $cache = $this->project->path('cache/deno-files');
        @mkdir($cache, 0700, true);
        $wrapper = \Socket\Core\Support\Resource::file($this->project, 'functions.js');
        [$closed, $relay] = Walls::around($this->project, $deno);
        $command = [$deno, 'run', '--quiet', '--no-prompt', '--no-lock', '--allow-net', "--deny-net={$closed}", '--allow-env', "--allow-read={$folder},{$wrapper}", '--v8-flags=--max-old-space-size=256'];
        $command[] = is_file("{$folder}/deno.json") ? "--config={$folder}/deno.json" : '--no-config';
        if (is_file("{$folder}/import_map.json")) {
            $command[] = "--import-map={$folder}/import_map.json";
        }
        $url = $this->project->url().'/functions/v1/'.$row['slug'].substr($request->path, strlen('/'.$row['slug'])).($request->query === '' ? '' : "?{$request->query}");
        array_push($command, $wrapper, "file://{$folder}/{$row['entrypoint']}");
        // Only what a function may know. Nothing of the server's own environment goes along.
        $process = proc_open($command, [['pipe', 'r'], ['pipe', 'w'], ['pipe', 'w']], $pipes, $folder, $environment + ['DENO_DIR' => $cache, 'DENO_NO_UPDATE_CHECK' => '1', 'NO_COLOR' => '1']);
        if (! is_resource($process)) {
            throw new Fail(503, 'TYPESCRIPT_UNAVAILABLE', 'Deno could not be started');
        }
        foreach ($pipes as $pipe) {
            stream_set_blocking($pipe, false);
        }
        $headers = array_diff_key($request->headers, array_flip(['host', 'connection', 'content-length', 'transfer-encoding']));
        $body = $request->body();
        $send = json_encode(['method' => $request->method, 'url' => $url, 'headers' => (object) $headers, 'hasBody' => $body !== '' || ! in_array($request->method, ['GET', 'HEAD'], true), 'length' => strlen($body), 'home' => $relay ? $this->project->url() : null], JSON_INVALID_UTF8_SUBSTITUTE)."\n".$body;
        $run = new class($process, $pipes, $send, microtime(true) + $limit, $log, $relay ? $this->project->url() : null)
        {
            public string $out = '';

            private string $errors = '';

            public bool $over = false;

            public function __construct(private $process, private array $pipes, private string $send, private float $until, private \Closure $log, private ?string $home) {}

            /** Moves bytes along. @return bool whether more may come */
            public function step(): bool
            {
                if ($this->over) {
                    return false;
                }
                $read = array_filter([$this->pipes[1], $this->pipes[2]], fn ($pipe) => is_resource($pipe) && ! feof($pipe));
                if ($read === [] || microtime(true) > $this->until) {
                    if ($read !== []) {
                        ($this->log)('error', 'The function took too long and was stopped');
                    }
                    $this->end();

                    return false;
                }
                $write = $this->send !== '' && is_resource($this->pipes[0]) ? [$this->pipes[0]] : [];
                $none = null;
                if (@stream_select($read, $write, $none, 0, 200_000)) {
                    foreach ($write as $pipe) {
                        $sent = @fwrite($pipe, substr($this->send, 0, 65_536));
                        $this->send = $sent === false ? '' : substr($this->send, $sent);
                    }
                    foreach ($read as $pipe) {
                        $data = (string) fread($pipe, 65_536);
                        if ($pipe === $this->pipes[1]) {
                            $this->out .= $data;
                        } else {
                            $this->errors .= $data;
                            $this->lines(false);
                        }
                    }
                }
                if ($this->send === '' && $this->home === null && is_resource($this->pipes[0])) {
                    fclose($this->pipes[0]);
                }

                return true;
            }

            private function lines(bool $all): void
            {
                while (($at = strpos($this->errors, "\n")) !== false || ($all && $this->errors !== '')) {
                    $line = $at === false ? $this->errors : substr($this->errors, 0, $at);
                    $this->errors = $at === false ? '' : substr($this->errors, $at + 1);
                    $note = str_starts_with($line, "\x1e") ? json_decode(substr($line, 1), true) : null;
                    if (isset($note['ask'])) {
                        $all || $this->send .= json_encode(['ask' => $note['ask']] + $this->home($note), JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE)."\n";
                    } elseif ($note !== null) {
                        ($this->log)($note['level'], $note['message']);
                    } elseif (trim($line) !== '') {
                        ($this->log)('error', $line);
                    }
                }
                if (strlen($this->errors) > ($this->home === null ? 1_000_000 : 80_000_000)) {
                    $this->errors = '';
                }
            }

            /** Calls the project itself for a function that may not go inside, where the project is */
            private function home(array $note): array
            {
                if ($this->home === null || ! is_string($note['url'] ?? null) || preg_match('#^https?://[^/?\#]+#i', $note['url'], $to) !== 1 || preg_match('#^https?://[^/?\#]+#i', $this->home, $own) !== 1 || strtolower($to[0]) !== strtolower($own[0])) {
                    return ['error' => 'This address is not open to functions'];
                }
                $headers = array_diff_key(array_filter(is_array($note['headers'] ?? null) ? $note['headers'] : [], 'is_string'), array_flip(['host', 'connection', 'content-length', 'transfer-encoding', 'accept-encoding', 'expect']));
                $answer = Net::request((string) ($note['method'] ?? 'GET'), $note['url'], $headers, isset($note['body']) ? (string) base64_decode((string) $note['body']) : null, max(1, (int) (($this->until - microtime(true)) * 1000)), 40_000_000);

                return $answer['status'] === 0 ? ['error' => $answer['error']] : ['status' => $answer['status'], 'headers' => (object) array_diff_key($answer['headers'], array_flip(['content-length', 'transfer-encoding', 'connection'])), 'body' => base64_encode($answer['body'])];
            }

            public function end(): void
            {
                if ($this->over) {
                    return;
                }
                $this->over = true;
                $this->lines(true);
                foreach ($this->pipes as $pipe) {
                    is_resource($pipe) && fclose($pipe);
                }
                proc_terminate($this->process, 9);
                proc_close($this->process);
            }

            public function __destruct()
            {
                $this->end();
            }
        };
        while (! str_contains($run->out, "\n") && $run->step());
        [$head, $rest] = explode("\n", $run->out, 2) + ['', ''];
        $head = json_decode($head, true);
        if (! is_array($head)) {
            $run->end();

            return Reply::json(['code' => 'WORKER_ERROR', 'message' => 'Function exited due to an error (please check logs)'], 500);
        }
        $run->out = $rest;
        $answer = [];
        foreach ($head['headers'] as [$name, $value]) {
            if (! in_array($name, ['content-length', 'transfer-encoding', 'connection'], true)) {
                $answer[$name] = isset($answer[$name]) ? "{$answer[$name]}, {$value}" : $value;
            }
        }
        // A short answer goes out whole. A long or slow one is passed on as it comes.
        $until = microtime(true) + 0.5;
        while (strlen($run->out) < 262_144 && microtime(true) < $until && $run->step());
        if ($run->over) {
            return new Reply($head['status'], $run->out, $answer);
        }

        return new Reply($head['status'], function () use ($run) {
            do {
                echo $run->out;
                $run->out = '';
                flush();
            } while ($run->step());
            echo $run->out;
        }, $answer);
    }
}
