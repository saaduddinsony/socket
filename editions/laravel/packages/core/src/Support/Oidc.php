<?php

namespace Socket\Core\Support;

/** Checks the identity tokens of sign-in providers against the keys they publish. */
final class Oidc
{
    private static function length(int $n): string
    {
        return $n < 128 ? chr($n) : (($bytes = ltrim(pack('N', $n), "\0")) !== '' ? chr(128 | strlen($bytes)).$bytes : "\0");
    }

    private static function part(int $tag, string $body): string
    {
        return chr($tag).self::length(strlen($body)).$body;
    }

    /** A published key as PEM text, which is what OpenSSL reads */
    private static function pem(array $key): ?string
    {
        $bytes = fn (string $name) => Jwt::unpack((string) ($key[$name] ?? '')) ?? '';
        if (($key['kty'] ?? '') === 'RSA') {
            $number = fn (string $value) => self::part(2, (ord($value[0] ?? "\0") > 127 ? "\0" : '').$value);
            $inner = self::part(0x30, $number($bytes('n')).$number($bytes('e')));
            $der = self::part(0x30, self::part(0x30, hex2bin('06092a864886f70d0101010500')).self::part(3, "\0".$inner));
        } elseif (($key['kty'] ?? '') === 'EC' && ($key['crv'] ?? '') === 'P-256') {
            $der = self::part(0x30, self::part(0x30, hex2bin('06072a8648ce3d020106082a8648ce3d030107')).self::part(3, "\0\x04".str_pad($bytes('x'), 32, "\0", STR_PAD_LEFT).str_pad($bytes('y'), 32, "\0", STR_PAD_LEFT)));
        } else {
            return null;
        }

        return "-----BEGIN PUBLIC KEY-----\n".chunk_split(base64_encode($der), 64, "\n")."-----END PUBLIC KEY-----\n";
    }

    /**
     * @param  list<array>  $keys
     * @return ?array<string,mixed> the claims, when one of the keys signed the token and it is still valid
     */
    public static function verify(string $token, array $keys): ?array
    {
        $claims = self::signed($token, $keys);

        return isset($claims['exp']) && ! Jwt::expired($claims) ? $claims : null;
    }

    /** @param list<array> $keys @return ?array<string,mixed> the claims, when one of the keys signed the token, also when it has run out */
    public static function signed(string $token, array $keys): ?array
    {
        $parts = explode('.', $token);
        $header = count($parts) === 3 ? json_decode(Jwt::unpack($parts[0]) ?? '', true) : null;
        $claims = count($parts) === 3 ? json_decode(Jwt::unpack($parts[1]) ?? '', true) : null;
        $signature = Jwt::unpack($parts[2] ?? '') ?? '';
        if (! is_array($header) || ! is_array($claims) || ! in_array($header['alg'] ?? '', ['RS256', 'ES256'], true)) {
            return null;
        }
        if ($header['alg'] === 'ES256') {
            if (strlen($signature) !== 64) {
                return null;
            }
            $number = function (string $value): string {
                $value = ltrim($value, "\0");

                return self::part(2, ($value === '' || ord($value[0]) > 127 ? "\0" : '').$value);
            };
            $signature = self::part(0x30, $number(substr($signature, 0, 32)).$number(substr($signature, 32)));
        }
        foreach ($keys as $key) {
            if (isset($header['kid'], $key['kid']) && $header['kid'] !== $key['kid']) {
                continue;
            }
            if (($key['kty'] ?? '') !== ($header['alg'] === 'RS256' ? 'RSA' : 'EC')) {
                continue;
            }
            $pem = self::pem($key);
            if ($pem !== null && openssl_verify("{$parts[0]}.{$parts[1]}", $signature, $pem, OPENSSL_ALGO_SHA256) === 1) {
                return $claims;
            }
        }

        return null;
    }
}
