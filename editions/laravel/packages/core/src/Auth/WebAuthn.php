<?php

namespace Socket\Core\Auth;

use Socket\Core\Fail;
use Socket\Core\Support\Cbor;
use Socket\Core\Support\Json;
use Socket\Core\Support\Jwt;

/** The checks of WebAuthn: what a browser sends when a passkey is made, and when one is used. */
final class WebAuthn
{
    private const PRESENT = 1;

    private const CHECKED = 4;

    private const HAS_KEY = 64;

    /** @param list<string> $origins */
    public function __construct(private string $site, private array $origins) {}

    /** The kinds of key that this PHP can check. @return list<int> */
    public static function kinds(): array
    {
        return function_exists('sodium_crypto_sign_verify_detached') ? [-7, -8, -257] : [-7, -257];
    }

    private static function wrong(string $why): Fail
    {
        return new Fail(400, 'validation_failed', "The passkey was not accepted: {$why}");
    }

    private static function bytes(mixed $text, string $name): string
    {
        $bytes = is_string($text) && strlen($text) < 100_000 && preg_match('/^[A-Za-z0-9_-]+={0,2}$/D', $text) ? base64_decode(strtr(rtrim($text, '='), '-_', '+/'), true) : false;
        if (! is_string($bytes) || $bytes === '') {
            throw self::wrong("{$name} is missing or cannot be read");
        }

        return $bytes;
    }

    /** @return array{0:string,1:array} the name of the credential, and its answer */
    public static function parts(mixed $credential): array
    {
        $credential = is_array($credential) || is_object($credential) ? json_decode(Json::encode($credential), true) : [];
        if (($credential['type'] ?? '') !== 'public-key' || ! is_array($credential['response'] ?? null)) {
            throw self::wrong('it is no public key credential');
        }
        $id = self::bytes($credential['rawId'] ?? $credential['id'] ?? null, 'id');
        if (strlen($id) > 1023) {
            throw self::wrong('its name is too long');
        }

        return [$id, $credential['response']];
    }

    /** What the browser says it did. @return string its own words, which are signed */
    private function client(array $response, string $type, string $challenge): string
    {
        $text = self::bytes($response['clientDataJSON'] ?? null, 'clientDataJSON');
        $client = json_decode($text, true);
        if (($client['type'] ?? '') !== $type) {
            throw self::wrong('it was made for something else');
        }
        if (! is_string($client['challenge'] ?? null) || ! hash_equals($challenge, rtrim($client['challenge'], '='))) {
            throw self::wrong('it does not answer this challenge');
        }
        if (! in_array($client['origin'] ?? '', $this->origins, true)) {
            throw self::wrong('the page it comes from is not among the allowed origins');
        }
        if (($client['crossOrigin'] ?? false) !== false) {
            throw self::wrong('it comes from a page inside another page');
        }

        return $text;
    }

    /** @return array{flags:int,count:int,rest:string} */
    private function authenticator(string $data): array
    {
        if (strlen($data) < 37) {
            throw self::wrong('the authenticator said too little');
        }
        if (! hash_equals(hash('sha256', $this->site, true), substr($data, 0, 32))) {
            throw self::wrong('it belongs to another website');
        }
        $flags = ord($data[32]);
        if (! ($flags & self::PRESENT)) {
            throw self::wrong('nobody was there');
        }

        return ['flags' => $flags, 'count' => unpack('N', substr($data, 33, 4))[1], 'rest' => substr($data, 37)];
    }

    /** @return array{id:string,key:string,count:int,checked:bool} */
    public function made(mixed $credential, string $challenge): array
    {
        [$id, $response] = self::parts($credential);
        $this->client($response, 'webauthn.create', $challenge);
        try {
            [$attestation] = Cbor::read(self::bytes($response['attestationObject'] ?? null, 'attestationObject'));
            if (! is_array($attestation) || ! is_string($attestation['authData'] ?? null)) {
                throw self::wrong('the authenticator said nothing');
            }
            $said = $this->authenticator($attestation['authData']);
            if (! ($said['flags'] & self::HAS_KEY) || strlen($said['rest']) < 18) {
                throw self::wrong('it brings no key');
            }
            $length = unpack('n', substr($said['rest'], 16, 2))[1];
            if (! hash_equals(substr($said['rest'], 18, $length), $id)) {
                throw self::wrong('its name does not fit its key');
            }
            [$key] = Cbor::read(substr($said['rest'], 18 + $length));
        } catch (\UnexpectedValueException $error) {
            throw self::wrong('it cannot be read');
        }

        return ['id' => $id, 'key' => Json::encode(self::key($key)), 'count' => $said['count'], 'checked' => (bool) ($said['flags'] & self::CHECKED)];
    }

    /** @return array{count:int,checked:bool} */
    public function used(array $response, string $challenge, string $key): array
    {
        $client = $this->client($response, 'webauthn.get', $challenge);
        $data = self::bytes($response['authenticatorData'] ?? null, 'authenticatorData');
        $said = $this->authenticator($data);
        if (! self::verify(json_decode($key, true), $data.hash('sha256', $client, true), self::bytes($response['signature'] ?? null, 'signature'))) {
            throw self::wrong('its signature is wrong');
        }

        return ['count' => $said['count'], 'checked' => (bool) ($said['flags'] & self::CHECKED)];
    }

    /** A COSE key as this class keeps it. @return array<string,int|string> */
    private static function key(mixed $key): array
    {
        $kind = is_array($key) ? ($key[3] ?? null) : null;
        $long = fn (int $name, int $length) => is_string($key[$name] ?? null) && strlen($key[$name]) === $length ? Jwt::pack($key[$name]) : throw self::wrong('its key is broken');
        $kept = match (true) {
            $kind === -7 && ($key[1] ?? null) === 2 && ($key[-1] ?? null) === 1 => ['kind' => -7, 'x' => $long(-2, 32), 'y' => $long(-3, 32)],
            $kind === -8 && ($key[1] ?? null) === 1 && ($key[-1] ?? null) === 6 && in_array(-8, self::kinds(), true) => ['kind' => -8, 'x' => $long(-2, 32)],
            $kind === -257 && ($key[1] ?? null) === 3 && is_string($key[-1] ?? null) && is_string($key[-2] ?? null) && strlen(ltrim($key[-1], "\0")) >= 256 && strlen($key[-1]) <= 1024 && strlen($key[-2]) <= 8 => ['kind' => -257, 'n' => Jwt::pack($key[-1]), 'e' => Jwt::pack($key[-2])],
            default => throw self::wrong('it uses a kind of key that is not taken here'),
        };
        if ($kind !== -8 && openssl_pkey_get_public(self::pem($kept)) === false) {
            throw self::wrong('its key is broken');
        }

        return $kept;
    }

    private static function der(int $tag, string $content): string
    {
        $length = strlen($content);
        $long = ltrim(pack('N', $length), "\0");

        return chr($tag).($length < 128 ? chr($length) : chr(128 + strlen($long)).$long).$content;
    }

    private static function pem(array $key): string
    {
        $raw = fn (string $name) => base64_decode(strtr($key[$name], '-_', '+/'));
        if ($key['kind'] === -7) {
            $der = hex2bin('3059301306072a8648ce3d020106082a8648ce3d03010703420004').$raw('x').$raw('y');
        } else {
            $whole = function (string $number) {
                $number = ltrim($number, "\0");

                return self::der(2, ($number === '' || ord($number[0]) > 127 ? "\0" : '').$number);
            };
            $der = self::der(0x30, hex2bin('300d06092a864886f70d0101010500').self::der(3, "\0".self::der(0x30, $whole($raw('n')).$whole($raw('e')))));
        }

        return "-----BEGIN PUBLIC KEY-----\n".chunk_split(base64_encode($der), 64, "\n")."-----END PUBLIC KEY-----\n";
    }

    private static function verify(array $key, string $signed, string $signature): bool
    {
        if ($key['kind'] === -8) {
            return strlen($signature) === 64 && function_exists('sodium_crypto_sign_verify_detached') && sodium_crypto_sign_verify_detached($signature, $signed, base64_decode(strtr($key['x'], '-_', '+/')));
        }

        return openssl_verify($signed, $signature, self::pem($key), OPENSSL_ALGO_SHA256) === 1;
    }
}
