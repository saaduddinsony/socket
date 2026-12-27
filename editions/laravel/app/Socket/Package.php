<?php

namespace App\Socket;

use Socket\Core\Contract\Api;

/** Which package this is. No two packages have the same number, so that everybody can tell what runs. */
final class Package
{
    /** Such as "0.27.0 (package 4)" */
    public static function name(): string
    {
        $number = self::number();

        return Api::VERSION.($number === null ? '' : " (package {$number})");
    }

    /** null when it runs from the repository */
    public static function number(): ?string
    {
        $about = @file_get_contents(dirname(__DIR__, 2).'/package.json');

        return $about === false ? null : (json_decode($about, true)['package'] ?? null);
    }
}
