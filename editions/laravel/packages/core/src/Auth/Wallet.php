<?php

namespace Socket\Core\Auth;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Ethereum;

/**
 * Sign-in with a wallet: somebody signs a text that names the app and the moment, and the signature shows that the
 * address in the text is theirs. The texts are those of EIP-4361 and of Sign in with Solana.
 */
final class Wallet
{
    /** How old a signed text may be, in seconds */
    private const FRESH = 600;

    private const LETTERS = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

    public function __construct(private Project $project, private Settings $settings) {}

    private static function bad(string $why): Fail
    {
        return new Fail(400, 'validation_failed', $why);
    }

    private static function refused(string $why): Fail
    {
        return new Fail(400, 'invalid_grant', $why);
    }

    /** @return array{id:string,others:list<string>,data:array,emailOptional:bool} what the wallet says of its owner, as a provider would */
    public function read(string $chain, string $text, string $signature): array
    {
        $on = fn (string $name) => $this->settings->on("EXTERNAL_WEB3_{$name}_ENABLED");
        if (! $on('SOLANA') && ! $on('ETHEREUM')) {
            throw new Fail(422, 'web3_provider_disabled', 'Web3 provider is disabled');
        }
        $name = ['solana' => 'Solana', 'ethereum' => 'Ethereum'][$chain] ?? throw new Fail(400, 'web3_unsupported_chain', 'Unsupported chain');
        if (! $on(strtoupper($chain))) {
            throw new Fail(422, 'web3_provider_disabled', "{$name} Web3 provider is disabled");
        }
        if (strlen($text) < 64) {
            throw self::bad('message is too short');
        }
        if (strlen($text) > 20 * 1024) {
            throw self::bad('message must not exceed 20KB');
        }
        $bytes = $chain === 'solana' ? self::base64($signature) : self::hex($signature);
        $said = $this->parse($name, $text);
        if (! ($chain === 'solana' ? self::solana($said['address'], $text, $said['domain'], $bytes) : strtolower($said['address']) === Ethereum::signer($text, $bytes))) {
            throw self::refused('Signature does not match address in message');
        }
        $this->isForUs($name, $said);
        $this->isNow($name, $said);
        $this->isNew($chain, $text);
        $names = [$said['address']];
        if ($chain === 'ethereum') {
            // One address can be written in capitals and without, and it is the same person
            array_push($names, strtolower($said['address']), Ethereum::address(substr($said['address'], 2)));
        }
        $others = array_map(fn ($address) => "web3:{$chain}:{$address}", array_values(array_unique($names)));
        $id = array_shift($others);
        $claims = ['address' => $said['address'], 'chain' => $chain, 'network' => $said['chain id'] ?? '', 'domain' => $said['domain'], 'statement' => $said['statement'] ?? ($chain === 'solana' ? '' : null)];

        return ['id' => $id, 'others' => $others, 'data' => ['custom_claims' => $claims, 'email_verified' => false, 'phone_verified' => false, 'sub' => $id], 'emailOptional' => true];
    }

    /** @return array<string,mixed> the lines of the text by their small names, with the times as numbers */
    private function parse(string $name, string $text): array
    {
        $lines = explode("\n", $text);
        $ending = " wants you to sign in with your {$name} account:";
        if (count($lines) < 6) {
            throw self::bad('message needs at least 6 lines');
        }
        if (! str_ends_with($lines[0], $ending)) {
            throw self::bad('message first line does not end in expected suffix');
        }
        $said = ['domain' => trim(substr($lines[0], 0, -strlen($ending))), 'address' => trim($lines[1])];
        if (! preg_match('/^(localhost|(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,})(?::\d{1,5})?$/D', $said['domain'])) {
            throw self::bad('domain in first line of message is not valid');
        }
        if (! preg_match($name === 'Solana' ? '/^[a-zA-Z0-9]{32,44}$/D' : '/^0x[a-fA-F0-9]{40}$/D', $said['address'])) {
            throw self::bad('wallet address is not in the right format');
        }
        if ($lines[2] !== '') {
            throw self::bad('third line must be empty');
        }
        $from = 3;
        if ($lines[3] !== '' && $lines[4] === '') {
            $said['statement'] = $lines[3];
            $from = 5;
        }
        $list = false;
        foreach (array_slice($lines, $from, null, true) as $at => $line) {
            $line = trim($line);
            if ($list && str_starts_with($line, '- ')) {
                continue;
            }
            $list = $line === 'Resources:';
            if ($list || $line === '') {
                continue;
            }
            [$key, $value] = explode(':', $line, 2) + [1 => null];
            if ($value === null) {
                throw self::bad("encountered unparsable line at index {$at}");
            }
            $value = trim($value);
            $key = strtolower($key);
            if (isset($said[$key]) && in_array($key, ['domain', 'address', 'statement'], true)) {
                continue;
            }
            if (isset($said[$key])) {
                throw self::bad("line {$at} says something a second time");
            }
            if (in_array($key, ['issued at', 'expiration time', 'not before'], true)) {
                $time = preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)$/D', $value) ? strtotime($value) : false;
                $value = $time === false ? throw self::bad("{$key} is not a valid ISO8601 timestamp") : $time;
            }
            $said[$key] = $value;
        }
        if (($said['version'] ?? '') !== '1') {
            throw self::bad('message version is not supported, expected 1');
        }
        if (! isset($said['issued at'])) {
            throw self::bad('Issued At is not specified');
        }
        $url = parse_url($said['uri'] ?? '');
        if (! is_array($url) || ! isset($url['scheme'], $url['host']) || isset($url['user']) || isset($url['pass'])) {
            throw self::bad('URI is not specified or not valid');
        }
        $chain = $said['chain id'] ?? '';
        if (! preg_match($name === 'Solana' ? '/^(solana:(main|dev|test|local)net)?$/D' : '/^0*[1-9]\d{0,17}$/D', $chain)) {
            throw self::bad('Chain ID is not valid');
        }

        return $said;
    }

    /** A text that was signed for another app opens nothing here */
    private function isForUs(string $name, array $said): void
    {
        $url = parse_url($said['uri']);
        $local = strtolower($url['host']) === 'localhost';
        if (strtolower($url['scheme']) !== 'https' && ! $local) {
            throw self::refused("Signed {$name} message is using URI which does not use HTTPS");
        }
        if (! $this->settings->isAllowed($said['uri'])) {
            throw self::refused("Signed {$name} message is using URI which is not allowed on this server, message was signed for another app");
        }
        if (! $local && (strcasecmp($url['host'].(isset($url['port']) ? ":{$url['port']}" : ''), $said['domain']) !== 0 || ! $this->settings->isAllowed("https://{$said['domain']}/"))) {
            throw self::refused("Signed {$name} message is using a Domain that does not match the one in URI which is not allowed on this server");
        }
    }

    private function isNow(string $name, array $said): void
    {
        $now = time();
        if (isset($said['not before']) && $now < $said['not before']) {
            throw self::refused("Signed {$name} message becomes valid in the future");
        }
        if (isset($said['expiration time']) && $now > $said['expiration time']) {
            throw self::refused("Signed {$name} message is expired");
        }
        if ($now > $said['issued at'] + self::FRESH) {
            throw self::refused("{$name} message was issued too long ago");
        }
        if ($now < $said['issued at'] - self::FRESH) {
            throw self::refused("{$name} message was issued too far in the future");
        }
    }

    /** Whoever overhears a text and its signature cannot use them a second time */
    private function isNew(string $chain, string $text): void
    {
        $limits = new Limits($this->project);
        try {
            $limits->check('web3 text', "{$chain}\n{$text}", 1);
        } catch (Fail) {
            throw self::refused('This message was used already. Sign a new one.');
        }
        $limits->hit('web3 text', "{$chain}\n{$text}", 2 * self::FRESH + 60);
    }

    private static function base64(string $signature): string
    {
        $bytes = in_array(strlen($signature), [86, 88], true) ? base64_decode(strtr(rtrim($signature, '='), '-_', '+/'), true) : false;

        return $bytes !== false && strlen($bytes) === 64 ? $bytes : throw self::bad('signature must be 64 bytes encoded as base64 with or without padding');
    }

    private static function hex(string $signature): string
    {
        return preg_match('/^(?:0x)?([0-9a-fA-F]{130})$/D', $signature, $m) ? (string) hex2bin($m[1]) : throw self::bad('signature must be 65 bytes long, encoded as a 130 character-long hexadecimal string');
    }

    private static function solana(string $address, string $text, string $domain, string $signature): bool
    {
        if (! function_exists('sodium_crypto_sign_verify_detached')) {
            throw new Fail(501, 'not_supported', 'Solana wallets need the PHP extension sodium. Your hosting control panel can switch it on.');
        }
        $key = self::key($address);
        if ($key === null) {
            return false;
        }
        // Wallets sign the text as it stands, and Ledger devices put their own heading before it
        $ledger = "\xffsolana offchain\0".substr(str_pad($domain, 32, "\0"), 0, 32)."\0\1{$key}".pack('v', strlen($text)).$text;

        return sodium_crypto_sign_verify_detached($signature, $text, $key) || sodium_crypto_sign_verify_detached($signature, $ledger, $key);
    }

    /** @return ?string the 32 bytes that an address stands for */
    private static function key(string $address): ?string
    {
        $bytes = array_fill(0, 33, 0);
        foreach (str_split($address) as $letter) {
            $over = strpos(self::LETTERS, $letter);
            if ($over === false) {
                return null;
            }
            for ($at = 32; $at >= 0; $at--) {
                $over += $bytes[$at] * 58;
                $bytes[$at] = $over & 255;
                $over >>= 8;
            }
        }

        return $bytes[0] === 0 && $over === 0 ? pack('C*', ...array_slice($bytes, 1)) : null;
    }
}
