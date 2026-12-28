<?php

namespace Socket\Core\Ai;

use Socket\Core\Support\Net;
use Socket\Core\Support\Outside;

/** Pages, searches and other services, for an agent */
final class Web
{
    public function __construct(private Settings $settings) {}

    /** Any address on the internet. What it says is cut short, because a model has to read it. */
    public function request(array $arguments): string
    {
        $method = strtoupper(is_string($arguments['method'] ?? null) ? $arguments['method'] : 'GET');
        if (! in_array($method, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'], true)) {
            return self::error("The method {$method} is not available");
        }
        $url = is_string($arguments['url'] ?? null) ? trim($arguments['url']) : '';
        $headers = self::headers($arguments['headers'] ?? []);
        $body = null;
        if (isset($arguments['body']) && ! in_array($method, ['GET', 'HEAD'], true)) {
            $body = is_string($arguments['body']) ? $arguments['body'] : self::json($arguments['body']);
            $headers += ['content-type' => 'application/json'];
        }
        $answer = Outside::request($method, $url, $headers + ['user-agent' => 'Socket'], $body);

        return $answer['status'] === 0 ? self::error((string) $answer['error']) : mb_strcut(self::text($answer), 0, 10_000);
    }

    /** A tool of the owner's own: an address that takes the arguments. It is called as any other, since the arguments are the model's. */
    public static function own(array $config, array $arguments, int $seconds, int $most, string $home = ''): string
    {
        $url = (string) ($config['endpoint'] ?? '');
        $method = strtoupper((string) ($config['method'] ?? 'POST'));
        // "{name}" in the address stands for an argument
        $url = preg_replace_callback('/\{([\w-]+)\}/', function ($m) use (&$arguments) {
            $value = $arguments[$m[1]] ?? '';
            unset($arguments[$m[1]]);

            return rawurlencode(is_scalar($value) ? (is_bool($value) ? ($value ? 'true' : 'false') : (string) $value) : self::json($value));
        }, $url);
        $body = null;
        $headers = self::headers($config['headers'] ?? []) + ['user-agent' => 'Socket'];
        if (in_array($method, ['GET', 'DELETE', 'HEAD'], true)) {
            $query = http_build_query(array_map(fn ($one) => is_bool($one) ? ($one ? 'true' : 'false') : (is_array($one) ? self::json($one) : $one), $arguments));
            $url .= $query === '' ? '' : (str_contains($url, '?') ? '&' : '?').$query;
        } else {
            $body = $arguments === [] ? '{}' : self::json($arguments);
            $headers += ['content-type' => 'application/json'];
        }
        $answer = Outside::request($method, $url, $headers, $body, 1000 * max(1, min(600, $seconds)), 5_000_000, $home);
        if ($answer['status'] === 0) {
            return self::error((string) $answer['error']);
        }
        $text = mb_strcut(self::text($answer), 0, $most);

        return $answer['status'] >= 400 ? self::json(['error' => "The tool answered with status {$answer['status']}", 'body' => $text]) : $text;
    }

    public function search(array $arguments): string
    {
        $key = (string) $this->settings->get('EXA_API_KEY');
        if ($key === '') {
            return self::error('Web search needs a key. The owner of this project can enter one in Settings, under Tools: Exa API Key.');
        }
        $mode = $arguments['content_mode'] ?? 'highlights';
        $ask = ['query' => is_string($arguments['query'] ?? null) ? $arguments['query'] : '', 'numResults' => max(1, min(10, (int) ($arguments['num_results'] ?? 5))), 'type' => $arguments['search_type'] ?? 'auto',
            'contents' => match ($mode) {
                'full_text' => ['text' => true, 'highlights' => true],
                'compact_text' => ['text' => ['maxCharacters' => 3000], 'highlights' => true],
                default => ['highlights' => true],
            }];
        foreach (['include_domains' => 'includeDomains', 'exclude_domains' => 'excludeDomains', 'start_date' => 'startPublishedDate', 'end_date' => 'endPublishedDate', 'category' => 'category'] as $from => $to) {
            empty($arguments[$from]) || $ask[$to] = $arguments[$from];
        }
        $answer = Net::request('POST', self::base('EXA', 'https://api.exa.ai').'/search', ['x-api-key' => $key, 'content-type' => 'application/json'], self::json($ask), 45_000);
        $data = json_decode($answer['body'], true);
        if ($answer['status'] !== 200 || ! is_array($data)) {
            return self::error(self::refused('The web search', $answer, $data));
        }
        $results = array_map(fn ($one) => ['title' => $one['title'] ?? '', 'url' => $one['url'] ?? '', 'publishedDate' => $one['publishedDate'] ?? '', 'highlights' => $one['highlights'] ?? []]
            + ($mode !== 'highlights' && ! empty($one['text']) ? ['text' => $one['text']] : []), is_array($data['results'] ?? null) ? $data['results'] : []);

        return mb_strcut(self::json($results), 0, $mode === 'full_text' ? 50_000 : 20_000);
    }

    /** With a key of Firecrawl a real browser reads the page. Without one, Socket reads it itself. */
    public function page(array $arguments): string
    {
        $url = is_string($arguments['url'] ?? null) ? trim($arguments['url']) : '';
        $most = (int) $this->settings->get('WEB_SCRAPE_MAX_CHARS');
        $formats = array_values(array_intersect(is_array($arguments['formats'] ?? null) ? $arguments['formats'] : [], ['markdown', 'html', 'links'])) ?: ['markdown'];
        $main = ($arguments['only_main_content'] ?? true) !== false;
        $key = (string) $this->settings->get('FIRECRAWL_API_KEY');
        if ($key === '') {
            $answer = Outside::request('GET', $url, ['user-agent' => ($arguments['mobile'] ?? false) === true ? 'Mozilla/5.0 (Linux; Android 14; Mobile) Socket' : 'Mozilla/5.0 (compatible; Socket)', 'accept' => 'text/html,text/plain;q=0.9,*/*;q=0.5']);
            if ($answer['status'] === 0 || $answer['status'] >= 400) {
                return self::error($answer['status'] === 0 ? (string) $answer['error'] : "The page answered with status {$answer['status']}");
            }

            return mb_strcut(self::json(Page::read(self::text($answer), $answer['headers']['content-type'] ?? 'text/html', $answer['url'], $formats, $main, is_array($arguments['exclude_tags'] ?? null) ? $arguments['exclude_tags'] : [])), 0, $most);
        }
        $ask = ['url' => $url, 'formats' => $formats, 'onlyMainContent' => $main] + array_filter(['excludeTags' => $arguments['exclude_tags'] ?? null, 'waitFor' => $arguments['wait_for'] ?? null, 'mobile' => ($arguments['mobile'] ?? false) ?: null], fn ($one) => $one !== null && $one !== []);
        $own = getenv('SOCKET_AI_FIRECRAWL_URL');
        // The address in the settings is the choice of a member of the project, not of whoever runs the server
        $call = $own ? Net::request(...) : Outside::request(...);
        $answer = $call('POST', rtrim((string) ($own ?: $this->settings->get('FIRECRAWL_API_BASE')), '/').'/scrape', ['authorization' => "Bearer {$key}", 'content-type' => 'application/json'], self::json($ask), 90_000, 20_000_000);
        $data = json_decode($answer['body'], true);
        if ($answer['status'] !== 200 || ! is_array($data)) {
            return self::error(self::refused('The page reader', $answer, $data));
        }

        return mb_strcut(self::json($data['data'] ?? new \stdClass), 0, $most);
    }

    private static function base(string $name, string $usual): string
    {
        return rtrim(getenv("SOCKET_AI_{$name}_URL") ?: $usual, '/');
    }

    private static function refused(string $who, array $answer, mixed $data): string
    {
        $why = is_array($data) ? ($data['error'] ?? $data['message'] ?? null) : null;

        return $who.($answer['status'] === 0 ? ' could not be reached' : " answered with status {$answer['status']}").(is_string($why) ? ': '.mb_strcut($why, 0, 300) : '');
    }

    /** @return array<string,string> */
    private static function headers(mixed $given): array
    {
        $headers = [];
        foreach (is_array($given) ? $given : [] as $name => $value) {
            $name = strtolower((string) $name);
            if (is_scalar($value) && preg_match('/^[a-z0-9!#$%&\'*+.^_`|~-]+$/D', $name) && ! preg_match('/[\r\n\0]/', (string) $value) && ! in_array($name, ['host', 'content-length', 'transfer-encoding', 'connection'], true)) {
                $headers[$name] = (string) $value;
            }
        }

        return $headers;
    }

    /** The body as text, whatever letters it came in */
    private static function text(array $answer): string
    {
        $body = $answer['body'];
        if (mb_check_encoding($body, 'UTF-8')) {
            return $body;
        }
        $charset = preg_match('/charset=["\']?([\w-]+)/i', ($answer['headers']['content-type'] ?? '').' '.substr($body, 0, 2000), $m) ? $m[1] : 'ISO-8859-1';
        try {
            return mb_convert_encoding($body, 'UTF-8', $charset);
        } catch (\ValueError) {
            return mb_convert_encoding($body, 'UTF-8', 'ISO-8859-1');
        }
    }

    private static function error(string $message): string
    {
        return self::json(['error' => $message]);
    }

    private static function json(mixed $value): string
    {
        return (string) json_encode($value, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE | JSON_PARTIAL_OUTPUT_ON_ERROR);
    }
}
