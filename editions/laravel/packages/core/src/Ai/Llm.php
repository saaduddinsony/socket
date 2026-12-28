<?php

namespace Socket\Core\Ai;

/**
 * Asks a language model, and hands its answer on while it is being written. Each provider is asked in
 * its own way: OpenAI's Responses, Anthropic's Messages, and Chat Completions for Google and OpenRouter.
 *
 * Messages look the same for all of them:
 *   ['role' => 'user', 'content' => string, 'files' => ?list<['type', 'data', 'name']>], the files being pictures and PDFs
 *   ['role' => 'assistant', 'content' => string, 'calls' => [['id', 'name', 'arguments' => array]], 'raw' => ?array]
 *   ['role' => 'tool', 'id' => string, 'content' => string, 'failed' => bool]
 * "raw" is what the provider itself said, with its signed thoughts. It goes back unchanged, and only to the same model.
 */
final class Llm
{
    public const CLAUDE_VERSION = '2023-06-01';

    private const BASES = [
        'openai' => 'https://api.openai.com', 'anthropic' => 'https://api.anthropic.com',
        'google' => 'https://generativelanguage.googleapis.com', 'openrouter' => 'https://openrouter.ai',
    ];

    /** @param \Closure(string,string):void $on 'content' or 'reasoning', and the next piece @param \Closure():bool $goOn called about once a second while nothing comes; false ends the request */
    public function __construct(private \Closure $on, private \Closure $goOn) {}

    /** A test, or a gateway of one's own, may stand in the place of a provider */
    public static function base(string $provider): string
    {
        return rtrim(getenv('SOCKET_AI_'.strtoupper($provider).'_URL') ?: self::BASES[$provider], '/');
    }

    /**
     * @param  list<array>  $messages
     * @param  list<array{name:string,description:string,input_schema:array}>  $tools
     * @param  array{effort?:?string,temperature?:?float,max_tokens?:?int,response_format?:?array}  $options
     * @return array{content:string,reasoning:string,calls:list<array>,raw:array,usage:array<string,int>,cut:bool}
     */
    public function ask(string $model, string $key, string $system, array $messages, array $tools, array $options, float $until): array
    {
        [$provider, $name] = Models::of($model);
        $messages = array_map(fn ($message) => ($message['raw']['model'] ?? null) === $model ? $message : array_diff_key($message, ['raw' => 1]), $messages);
        for ($try = 0; ; $try++) {
            $spoke = false;
            $on = function (string $kind, string $piece) use (&$spoke) {
                $spoke = true;
                ($this->on)($kind, $piece);
            };
            $talk = match ($provider) {
                'anthropic' => new Talk\Anthropic($name, $on),
                'openai' => new Talk\OpenAi($name, $on),
                default => new Talk\Completions($name, $on, $provider),
            };
            try {
                [$path, $headers, $body] = $talk->request($key, $system, $messages, $tools, $options);
                $this->stream(self::base($provider).$path, $headers, $body, $talk, $until);

                return $talk->result($model);
            } catch (LlmError $error) {
                // What was said already cannot be taken back, so only silence is asked again
                $change = $spoke ? null : $talk->without($error, $options);
                if ($change !== null) {
                    $options = $change;

                    continue;
                }
                $wait = $error->wait ?? 2 ** $try;
                if ($spoke || ! $error->again || $try >= 2 || $wait > 20 || microtime(true) + $wait > $until) {
                    throw $error;
                }
                for ($end = microtime(true) + $wait; microtime(true) < $end; usleep(250_000)) {
                    if (! ($this->goOn)()) {
                        throw new Stopped;
                    }
                }
            }
        }
    }

    private function stream(string $url, array $headers, array $body, Talk\Talk $talk, float $until): void
    {
        if (! function_exists('curl_init')) {
            throw new LlmError('Agents need the curl extension of PHP. Switch it on in your hosting control panel.');
        }
        $buffer = $plain = '';
        $status = 0;
        $found = [];
        $failure = null;
        $stopped = false;
        $handle = curl_init($url);
        curl_setopt_array($handle, [
            CURLOPT_POST => true,
            CURLOPT_POSTFIELDS => json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PRESERVE_ZERO_FRACTION),
            CURLOPT_HTTPHEADER => array_map(fn ($name, $value) => "{$name}: {$value}", array_keys($headers), $headers) + [100 => 'content-type: application/json', 101 => 'accept: text/event-stream'],
            CURLOPT_FOLLOWLOCATION => false,
            CURLOPT_CONNECTTIMEOUT => 15,
            CURLOPT_TIMEOUT_MS => max(1000, (int) (($until - microtime(true)) * 1000)),
            CURLOPT_PROTOCOLS => CURLPROTO_HTTP | CURLPROTO_HTTPS,
            CURLOPT_NOPROGRESS => false,
            CURLOPT_XFERINFOFUNCTION => function () use (&$stopped) {
                return ($stopped = $stopped || ! ($this->goOn)()) ? 1 : 0;
            },
            CURLOPT_HEADERFUNCTION => function ($handle, string $line) use (&$found, &$status) {
                if (preg_match('#^HTTP/\S+ (\d+)#', $line, $m)) {
                    $status = (int) $m[1];
                } elseif (str_contains($line, ':')) {
                    [$name, $value] = explode(':', $line, 2);
                    $found[strtolower(trim($name))] = trim($value);
                }

                return strlen($line);
            },
            CURLOPT_WRITEFUNCTION => function ($handle, string $part) use (&$buffer, &$plain, &$status, &$failure, $talk) {
                if ($status !== 200) {
                    $plain .= substr($part, 0, 20_000 - strlen($plain));

                    return strlen($part);
                }
                $buffer .= $part;
                try {
                    while (preg_match('/\r?\n/', $buffer, $m, PREG_OFFSET_CAPTURE)) {
                        $line = substr($buffer, 0, $m[0][1]);
                        $buffer = substr($buffer, $m[0][1] + strlen($m[0][0]));
                        if (str_starts_with($line, 'data:') && ($data = json_decode(substr($line, 5), true)) !== null && is_array($data)) {
                            $talk->event($data);
                        }
                    }
                    if (strlen($buffer) > 20_000_000) {
                        throw new LlmError('The provider sent a line without an end');
                    }
                } catch (\Throwable $error) {
                    // It may not pass through curl
                    $failure = $error;

                    return 0;
                }

                return strlen($part);
            },
        ]);
        $done = curl_exec($handle);
        if ($failure !== null) {
            throw $failure;
        }
        if ($stopped) {
            throw new Stopped;
        }
        if ($status !== 0 && $status !== 200) {
            $wait = isset($found['retry-after']) && is_numeric($found['retry-after']) ? (float) $found['retry-after'] : null;
            throw new LlmError(self::reason($plain, $status), $status, in_array($status, [408, 409, 429, 500, 502, 503, 504, 529], true), $wait);
        }
        if ($done === false) {
            $late = curl_errno($handle) === CURLE_OPERATION_TIMEDOUT;
            throw new LlmError($late ? 'The model did not finish in time' : 'The provider could not be reached: '.curl_error($handle), 0, ! $late);
        }
    }

    /** What the provider says is wrong, without anything that looks like a key */
    private static function reason(string $body, int $status): string
    {
        $json = json_decode($body, true);
        $json = is_array($json) && array_is_list($json) ? $json[0] ?? null : $json;
        $text = $json['error']['message'] ?? $json['message'] ?? (is_string($json['error'] ?? null) ? $json['error'] : null);
        $text = is_string($text) && $text !== '' ? $text : "The provider answered with status {$status}";

        return mb_strcut(preg_replace('/\b(sk|AIza|key)[-_A-Za-z0-9*.]{8,}/', '***', $text), 0, 1000);
    }
}
