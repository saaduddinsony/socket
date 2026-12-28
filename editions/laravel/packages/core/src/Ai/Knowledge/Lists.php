<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Sessions;
use Socket\Core\Fail;
use Socket\Core\Http\Request;

/** What the lists of the AI service have in common: a part of the rows, words of a name, and an order */
final class Lists
{
    /**
     * @param  list<string>  $columns  that may set the order
     * @return array{limit:int,offset:int,like:?string,order:string}
     */
    public static function asked(Request $request, array $columns, int $most = 100, string $usual = 'created_at'): array
    {
        $sort = $request->param('sort') ?: $usual;
        $way = strtolower($request->param('order') ?: 'desc');
        in_array($sort, $columns, true) || throw new Fail(400, 'bad_request', "Invalid sort '{$sort}'. Allowed: ".implode(', ', $columns));
        in_array($way, ['asc', 'desc'], true) || throw new Fail(400, 'bad_request', "Invalid order '{$way}'. Allowed: asc, desc");
        $words = mb_substr(trim($request->param('q') ?? ''), 0, 200);

        return [
            'limit' => (int) Sessions::number($request, 'limit', 50, 1, $most), 'offset' => (int) Sessions::number($request, 'offset', 0, 0, PHP_INT_MAX),
            'like' => $words === '' ? null : '%'.str_replace(['!', '%', '_'], ['!!', '!%', '!_'], mb_strtolower($words)).'%',
            'order' => "{$sort} {$way}",
        ];
    }

    /** A text that somebody gave, or a refusal that says what is wrong with it */
    public static function text(mixed $value, string $name, int $most, bool $needed = true): ?string
    {
        if (($value === null || $value === '') && ! $needed) {
            return null;
        }
        is_string($value) && trim($value) !== '' && mb_strlen($value) <= $most && mb_check_encoding($value, 'UTF-8') || throw new Fail(400, 'bad_request', "{$name} must be text of at most {$most} characters");

        return $value;
    }
}
