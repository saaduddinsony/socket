<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Page;
use Socket\Core\Ai\Settings;
use Socket\Core\Support\Net;
use Socket\Core\Support\Outside;

/** Web pages as documents, and which pages a website has. It goes only to the internet, as every address that somebody gives does. */
final class Sites
{
    private const AS = ['user-agent' => 'Mozilla/5.0 (compatible; Socket)', 'accept' => 'text/html,application/xhtml+xml,application/pdf;q=0.9,text/plain;q=0.9,*/*;q=0.5'];

    /** What a file is called that comes from an address, by the kind that the server says it is */
    private const FILES = [
        'application/pdf' => 'pdf', 'image/png' => 'png', 'image/jpeg' => 'jpg', 'image/webp' => 'webp', 'image/gif' => 'gif',
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document' => 'docx',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' => 'xlsx',
        'application/vnd.openxmlformats-officedocument.presentationml.presentation' => 'pptx',
    ];

    public function __construct(private Settings $settings, private string $home) {}

    /** An address without what does not change the page */
    public static function plain(string $url): string
    {
        $url = explode('#', trim($url), 2)[0];

        return (string) preg_replace('#^(https?://[^/?]+)/?$#i', '$1/', preg_replace('#(?<=[^/])/$#', '', $url) ?? $url);
    }

    /** @return ?string what is wrong with an address, or null */
    public function wrong(mixed $url): ?string
    {
        if (! is_string($url) || strlen($url) > 2000 || ! preg_match('#^https?://[^\s/]+\S*$#iD', $url)) {
            return 'This is not an http or https address';
        }

        return Outside::wrong($url, $this->home);
    }

    /** @return array{title:string,markdown:string,html:string,file:?array{0:string,1:string}} a page, or the file that lies there with its kind */
    public function page(string $url): array
    {
        $key = (string) $this->settings->get('FIRECRAWL_API_KEY');
        if ($key !== '') {
            $data = $this->firecrawl($key, '/scrape', ['url' => $url, 'formats' => ['markdown', 'html'], 'onlyMainContent' => true], 90_000)['data'] ?? null;
            if (! is_array($data) || trim((string) ($data['markdown'] ?? '')) === '') {
                throw new Unreadable("No content returned for URL: {$url}");
            }
            $title = $data['metadata']['title'] ?? '';

            return ['title' => is_string($title) ? $title : '', 'markdown' => (string) $data['markdown'], 'html' => is_string($data['html'] ?? null) ? $data['html'] : '', 'file' => null];
        }
        $answer = Outside::request('GET', $url, self::AS, null, 45_000, 40_000_000, $this->home);
        if ($answer['status'] === 0 || $answer['status'] >= 400) {
            $why = $answer['status'] === 0 ? (string) $answer['error'] : "The page answered with status {$answer['status']}";
            throw $answer['status'] === 429 || $answer['status'] >= 500 || ($answer['status'] === 0 && empty($answer['refused'])) ? new Later($why) : new Unreadable($why);
        }
        $type = strtolower(trim(explode(';', $answer['headers']['content-type'] ?? 'text/html')[0]));
        if (isset(self::FILES[$type])) {
            return ['title' => rawurldecode(basename((string) parse_url($answer['url'] ?? $url, PHP_URL_PATH))), 'markdown' => '', 'html' => '', 'file' => [self::FILES[$type], $answer['body']]];
        }
        if (! preg_match('#^(text/|application/(xhtml|xml|json)|application/[\w.+-]*\+(xml|json)$)#', $type)) {
            throw new Unreadable("At this address is no page but a file of the kind {$type}, which cannot be read");
        }
        $text = Plain::of($answer['body'], $answer['headers']['content-type'] ?? '');
        $page = Page::read($text, $type, $answer['url'] ?? $url, ['markdown'], true, []);
        if (trim($page['markdown'] ?? '') === '') {
            throw new Unreadable('This page has no text of its own. Pages that are put together in the browser need a key of Firecrawl: Settings, Tools, Firecrawl API Key.');
        }

        return ['title' => (string) ($page['metadata']['title'] ?? ''), 'markdown' => $page['markdown'], 'html' => str_contains($type, 'html') ? $text : '', 'file' => null];
    }

    /** @return list<string> the pages that a page links to, on its own website */
    public function linked(string $url, int $most): array
    {
        $key = (string) $this->settings->get('FIRECRAWL_API_KEY');
        if ($key !== '') {
            try {
                $links = $this->firecrawl($key, '/map', ['url' => $url, 'limit' => $most], 30_000)['links'] ?? [];
            } catch (\RuntimeException) {
                $links = [];
            }
            $links = $this->some(is_array($links) ? $links : [], $most);
            if ($links !== []) {
                return $links;
            }
        }
        $answer = Outside::request('GET', $url, self::AS, null, 30_000, 10_000_000, $this->home);
        if ($answer['status'] !== 200) {
            throw new Unreadable($answer['status'] === 0 ? (string) $answer['error'] : "The page answered with status {$answer['status']}");
        }
        $host = strtolower((string) parse_url($answer['url'] ?? $url, PHP_URL_HOST));
        $links = Page::read(Plain::of($answer['body'], $answer['headers']['content-type'] ?? ''), 'text/html', $answer['url'] ?? $url, ['links'], false, [])['links'] ?? [];

        return $this->some([$url, ...array_filter($links, fn ($link) => strtolower((string) parse_url($link, PHP_URL_HOST)) === $host && ! preg_match('/\.(css|js|zip|gz|mp[34]|webm|svg|ico|woff2?|exe|dmg)$/iD', (string) parse_url($link, PHP_URL_PATH)))], $most);
    }

    /** @return list<string> the pages that a sitemap names, also through further sitemaps */
    public function mapped(string $url, int $most): array
    {
        $found = [];
        $wait = [$url];
        for ($asked = 0; $wait !== [] && $asked < 20 && count($found) < $most; $asked++) {
            $answer = Outside::request('GET', array_shift($wait), self::AS, null, 30_000, 50_000_000, $this->home);
            if ($answer['status'] !== 200) {
                if ($asked === 0) {
                    throw new Unreadable($answer['status'] === 0 ? (string) $answer['error'] : "The sitemap answered with status {$answer['status']}");
                }

                continue;
            }
            $text = str_starts_with($answer['body'], "\x1f\x8b") ? (string) @gzdecode($answer['body'], 50_000_000) : $answer['body'];
            // Read as text, so that nothing a stranger declares in it is carried out
            preg_match_all('#<(?:\w+:)?(sitemap|url)\b[^>]*>.*?<(?:\w+:)?loc\b[^>]*>\s*(?:<!\[CDATA\[)?\s*([^<\]]+?)\s*(?:\]\]>)?\s*</#is', $text, $all, PREG_SET_ORDER);
            foreach ($all as [, $kind, $to]) {
                $to = html_entity_decode($to, ENT_QUOTES | ENT_XML1);
                strtolower($kind) === 'sitemap' ? $wait[] = $to : $found[] = $to;
            }
        }

        return $this->some($found, $most);
    }

    /** @return list<string> */
    private function some(array $urls, int $most): array
    {
        $some = [];
        foreach ($urls as $url) {
            $url = is_array($url) ? ($url['url'] ?? null) : $url;
            if (is_string($url) && preg_match('#^https?://[^\s/]+\S*$#iD', $url) && strlen($url) <= 2000) {
                $some[strtolower(self::plain($url))] ??= $url;
                if (count($some) >= $most) {
                    break;
                }
            }
        }

        return array_values($some);
    }

    private function firecrawl(string $key, string $path, array $ask, int $milliseconds): array
    {
        $own = getenv('SOCKET_AI_FIRECRAWL_URL');
        $call = $own ? Net::request(...) : Outside::request(...);
        $answer = $call('POST', rtrim((string) ($own ?: $this->settings->get('FIRECRAWL_API_BASE')), '/').$path, ['authorization' => "Bearer {$key}", 'content-type' => 'application/json'], (string) json_encode($ask, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE), $milliseconds, 40_000_000);
        $said = json_decode($answer['body'], true);
        if ($answer['status'] !== 200 || ! is_array($said)) {
            $why = is_array($said) ? ($said['error'] ?? $said['message'] ?? null) : null;
            $why = 'Firecrawl '.($answer['status'] === 0 ? 'could not be reached' : "answered with status {$answer['status']}").(is_string($why) ? ': '.mb_strcut($why, 0, 300) : '');
            throw in_array($answer['status'], [0, 408, 429, 500, 502, 503, 504], true) && empty($answer['refused']) ? new Later($why) : new Unreadable($why);
        }

        return $said;
    }
}
