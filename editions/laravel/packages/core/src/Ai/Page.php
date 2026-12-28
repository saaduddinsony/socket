<?php

namespace Socket\Core\Ai;

/** Makes text of a web page: headings, lists, links and tables stay, the rest of the page's dress goes */
final class Page
{
    private const NEVER = ['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'object', 'canvas', 'head', 'button', 'input', 'select', 'textarea'];

    private const AROUND = ['nav', 'header', 'footer', 'aside', 'form', 'dialog'];

    private const BLOCKS = ['p', 'div', 'section', 'article', 'main', 'ul', 'ol', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'address', 'fieldset', 'details', 'summary', 'body', 'html', 'header', 'footer', 'nav', 'aside', 'form', 'table', 'dialog'];

    /** @param list<string> $formats @param list<mixed> $without tags, ".classes" and "#ids" to leave out */
    public static function read(string $text, string $type, string $url, array $formats, bool $main, array $without): array
    {
        if (! preg_match('/html|xml/i', $type) || ! class_exists(\DOMDocument::class)) {
            return ['markdown' => preg_match('/html/i', $type) ? trim(html_entity_decode(strip_tags(preg_replace('#<(script|style)\b.*?</\1>#is', ' ', $text) ?? $text))) : $text, 'metadata' => ['sourceURL' => $url]];
        }
        $page = new \DOMDocument;
        $was = libxml_use_internal_errors(true);
        $page->loadHTML('<?xml encoding="utf-8"?>'.$text, LIBXML_NONET | LIBXML_NOWARNING | LIBXML_NOERROR | LIBXML_COMPACT);
        libxml_clear_errors();
        libxml_use_internal_errors($was);
        $find = new \DOMXPath($page);
        $one = fn (string $path) => trim((string) $find->evaluate("string({$path})"));
        $about = array_filter(['title' => preg_replace('/\s+/u', ' ', $one('//title')), 'description' => $one('//meta[@name="description"]/@content'), 'language' => $one('/html/@lang')], fn ($value) => $value !== '');
        foreach (self::unwanted($find, $main, $without) as $node) {
            $node->parentNode?->removeChild($node);
        }
        $root = ($main ? $find->query('//main')->item(0) ?? ($find->query('//article')->length === 1 ? $find->query('//article')->item(0) : null) : null) ?? $page->getElementsByTagName('body')->item(0) ?? $page->documentElement;
        $answer = [];
        if ($root !== null) {
            foreach ($formats as $format) {
                $answer[$format] = match ($format) {
                    'html' => (string) $page->saveHTML($root),
                    'links' => self::links($find, $root, $url),
                    default => trim(preg_replace(['/[ \t]+\n/', '/\n{3,}/'], ["\n", "\n\n"], self::write($root, $url, 0)) ?? ''),
                };
            }
        }

        return $answer + ['metadata' => $about + ['sourceURL' => $url]];
    }

    /** @return list<\DOMNode> */
    private static function unwanted(\DOMXPath $find, bool $main, array $without): array
    {
        $paths = array_map(fn ($tag) => "//{$tag}", $main ? [...self::NEVER, ...self::AROUND] : self::NEVER);
        $paths[] = '//*[@hidden or @aria-hidden="true"]';
        $paths[] = '//comment()';
        foreach ($without as $name) {
            if (is_string($name) && preg_match('/^([.#]?)([\w-]+)$/D', trim($name), $m)) {
                $paths[] = match ($m[1]) {
                    '.' => "//*[contains(concat(' ', normalize-space(@class), ' '), ' {$m[2]} ')]",
                    '#' => "//*[@id='{$m[2]}']",
                    default => '//'.strtolower($m[2]),
                };
            }
        }
        $found = [];
        foreach ($paths as $path) {
            foreach (@$find->query($path) ?: [] as $node) {
                // The title of an article often stands in a header of its own
                if ($main && $node->nodeName === 'header' && $find->query('ancestor::article|ancestor::main', $node)->length > 0) {
                    continue;
                }
                $found[] = $node;
            }
        }

        return $found;
    }

    private static function links(\DOMXPath $find, \DOMNode $root, string $url): array
    {
        $links = [];
        foreach ($find->query('.//a[@href]', $root) as $link) {
            $to = self::whole($link->getAttribute('href'), $url);
            $to === '' || $links[$to] = true;
        }

        return array_slice(array_keys($links), 0, 1000);
    }

    /** An address as it is from outside, without its #part */
    private static function whole(string $to, string $url): string
    {
        $to = trim(explode('#', $to, 2)[0]);
        if ($to === '' || preg_match('#^https?://#i', $to)) {
            return $to;
        }
        if (preg_match('/^[a-z][a-z0-9+.-]*:/i', $to)) {
            return '';
        }
        $from = parse_url($url);
        $root = ($from['scheme'] ?? 'https').'://'.($from['host'] ?? '').(isset($from['port']) ? ":{$from['port']}" : '');

        return match (true) {
            str_starts_with($to, '//') => ($from['scheme'] ?? 'https').':'.$to,
            str_starts_with($to, '/') => $root.$to,
            str_starts_with($to, '?') => $root.($from['path'] ?? '/').$to,
            default => $root.preg_replace('#[^/]*$#', '', $from['path'] ?? '/').$to,
        };
    }

    private static function write(\DOMNode $node, string $url, int $depth): string
    {
        if ($node instanceof \DOMText) {
            return preg_replace('/\s+/u', ' ', $node->data) ?? '';
        }
        if (! $node instanceof \DOMElement || $depth > 200) {
            return '';
        }
        $name = strtolower($node->nodeName);
        if ($name === 'pre') {
            return "\n\n```\n".rtrim($node->textContent)."\n```\n\n";
        }
        if ($name === 'tr') {
            $cells = [];
            foreach ($node->childNodes as $cell) {
                $cell instanceof \DOMElement && $cells[] = str_replace('|', '\|', trim(preg_replace('/\s+/u', ' ', self::write($cell, $url, $depth + 1))));
            }
            $first = $node->previousSibling === null || ! $node->previousElementSibling instanceof \DOMElement;
            $line = '| '.implode(' | ', $cells)." |\n";

            return $cells === [] ? '' : $line.($first && in_array($node->parentNode?->nodeName, ['thead', 'table'], true) ? '|'.str_repeat(' --- |', count($cells))."\n" : '');
        }
        $inside = '';
        $number = 0;
        foreach ($node->childNodes as $child) {
            $part = self::write($child, $url, $depth + 1);
            if ($name === 'ol' && $child->nodeName === 'li') {
                $part = preg_replace('/^\n- /', "\n".(++$number).'. ', $part);
            }
            $inside .= $part;
        }
        $line = trim(preg_replace('/\s+/u', ' ', $inside) ?? '');

        return match (true) {
            preg_match('/^h([1-6])$/', $name, $m) === 1 => $line === '' ? '' : "\n\n".str_repeat('#', (int) $m[1])." {$line}\n\n",
            $name === 'a' => $line === '' ? '' : (($to = self::whole($node->getAttribute('href'), $url)) === '' ? $inside : "[{$line}]({$to})"),
            $name === 'img' => ($to = self::whole($node->getAttribute('src'), $url)) === '' ? '' : '!['.trim($node->getAttribute('alt'))."]({$to})",
            $name === 'br' => "\n",
            $name === 'hr' => "\n\n---\n\n",
            in_array($name, ['strong', 'b'], true) => $line === '' ? $inside : "**{$line}**",
            in_array($name, ['em', 'i'], true) => $line === '' ? $inside : "*{$line}*",
            $name === 'code' => $line === '' ? '' : "`{$line}`",
            $name === 'li' => trim($inside) === '' ? '' : "\n- ".str_replace("\n", "\n  ", trim(preg_replace('/\n{2,}/', "\n", $inside))),
            $name === 'blockquote' => "\n\n> ".str_replace("\n", "\n> ", trim(preg_replace('/\n{3,}/', "\n\n", $inside)))."\n\n",
            in_array($name, self::BLOCKS, true) => "\n\n".trim($inside, ' ')."\n\n",
            default => $inside,
        };
    }
}
