<?php

namespace App\Socket;

use Socket\Core\Support\Net;

/**
 * Gets what the update button needs from GitHub, where Socket is published, and from nowhere else.
 * Only https counts, with the certificate checked, and every address on the way is looked at before it is asked.
 */
final class Fetch
{
    private const HOSTS = '/^(github\.com|api\.github\.com|[a-z0-9-]+\.githubusercontent\.com)$/D';

    /** Whether this is an address of GitHub's, written so plainly that nothing can read it in another way */
    public static function may(string $url): bool
    {
        return preg_match('#^https://([a-z0-9.-]+)/[A-Za-z0-9/._~%?&=+,:;!*()\'$-]*$#D', $url, $m) === 1 && preg_match(self::HOSTS, $m[1]) === 1;
    }

    /**
     * @param  array<string,string>  $headers
     * @param  ?\Closure(string):void  $into  takes the answer piece by piece
     * @return array{status:int,headers:array<string,string>,body:string,error:?string}
     */
    public static function get(string $url, array $headers = [], int $most = 1_000_000, int $milliseconds = 20_000, ?\Closure $into = null): array
    {
        for ($hop = 0; $hop < 5; $hop++) {
            if (! self::may($url)) {
                return ['status' => 0, 'headers' => [], 'body' => '', 'error' => 'GitHub pointed to an address that Socket does not ask'];
            }
            $answer = Net::request('GET', $url, $headers + ['user-agent' => 'Socket'], null, $milliseconds, $most, null, $into);
            if (! in_array($answer['status'], [301, 302, 303, 307, 308], true)) {
                return $answer;
            }
            $url = $answer['headers']['location'] ?? '';
        }

        return ['status' => 0, 'headers' => [], 'body' => '', 'error' => 'GitHub pointed on and on'];
    }
}
