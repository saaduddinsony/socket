<?php

namespace Socket\Core\Support;

/** Tokens signed with a shared secret (HS256), and nothing else. */
final class Jwt
{
    public static function sign(array $claims, string $secret, array $header = []): string
    {
        $head = self::pack(Json::encode(['alg' => 'HS256', 'typ' => 'JWT'] + $header));
        $body = self::pack(Json::encode($claims));

        return "{$head}.{$body}.".self::pack(hash_hmac('sha256', "{$head}.{$body}", $secret, true));
    }

    /** @return ?array<string,mixed> the claims, or null when the token is not one of ours */
    public static function read(string $token, string $secret): ?array
    {
        $parts = explode('.', $token);
        if (count($parts) !== 3 || $secret === '') {
            return null;
        }
        $header = json_decode(self::unpack($parts[0]) ?? '', true);
        // The token never chooses how it is checked
        if (! is_array($header) || ($header['alg'] ?? null) !== 'HS256') {
            return null;
        }
        if (! hash_equals(hash_hmac('sha256', "{$parts[0]}.{$parts[1]}", $secret, true), self::unpack($parts[2]) ?? '')) {
            return null;
        }
        $claims = json_decode(self::unpack($parts[1]) ?? '', true);

        return is_array($claims) ? $claims : null;
    }

    public static function expired(array $claims): bool
    {
        $exp = $claims['exp'] ?? null;
        $nbf = $claims['nbf'] ?? null;

        return ($exp !== null && (! is_numeric($exp) || $exp < time() - 5)) || ($nbf !== null && (! is_numeric($nbf) || $nbf > time() + 30));
    }

    public static function pack(string $bytes): string
    {
        return rtrim(strtr(base64_encode($bytes), '+/', '-_'), '=');
    }

    public static function unpack(string $text): ?string
    {
        $bytes = base64_decode(strtr($text, '-_', '+/'), true);

        return $bytes === false ? null : $bytes;
    }
}
