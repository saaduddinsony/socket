<?php

namespace Socket\Core\Support;

use Socket\Core\Project;

/** Keeps a secret in the database so that a copy of the database alone does not tell it. */
final class Seal
{
    private static function key(Project $project, string $purpose): string
    {
        return hash_hmac('sha256', "socket seal {$purpose}", $project->config['seal_key'] ?? $project->config['jwt_secret'], true);
    }

    /** What a short code is kept as: whoever only reads the database cannot try all codes until one fits. */
    public static function code(Project $project, string $for, string $code): string
    {
        return hash_hmac('sha256', "{$for}|{$code}", self::key($project, 'one-time codes'));
    }

    public static function close(Project $project, string $purpose, string $value): string
    {
        $iv = random_bytes(12);
        $text = openssl_encrypt($value, 'aes-256-gcm', self::key($project, $purpose), OPENSSL_RAW_DATA, $iv, $tag);

        return 'v1:'.base64_encode($iv.$tag.$text);
    }

    /** null when it was changed, or closed with another key */
    public static function open(Project $project, string $purpose, string $sealed): ?string
    {
        $raw = str_starts_with($sealed, 'v1:') ? base64_decode(substr($sealed, 3), true) : false;
        if ($raw === false || strlen($raw) < 28) {
            return null;
        }
        $value = openssl_decrypt(substr($raw, 28), 'aes-256-gcm', self::key($project, $purpose), OPENSSL_RAW_DATA, substr($raw, 0, 12), substr($raw, 12, 16));

        return $value === false ? null : $value;
    }
}
