<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Access;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Jwt;

/**
 * Replaces the secret that a project signs its tokens with, and gives it a key pair for the tokens of
 * people. Nobody is locked out by accident: a new key is first accepted next to the old one, then used,
 * and the old one ends only when somebody says so.
 *
 *   prepared   signs with the old key    accepts both
 *   switched   signs with the new key    accepts both
 *   settled    signs with one key        accepts that one
 *
 * The key in use stays where it always was, as "jwt_secret", "anon_key" and "service_key" of the
 * project. Everything else is in its "signing".
 */
final class Signing
{
    public const ACTIONS = ['prepare', 'switch', 'retire', 'undo', 'replace', 'pair', 'pair_stop', 'pair_end'];

    /** How long a key that ended can be accepted again, and the longest a token of a pair can live */
    private const DAYS = 7;

    private const MOST_PAST = 5;

    private const YEARS = 10 * 365 * 86_400;

    public function __construct(private Project $project) {}

    // ------------------------------------------------------------------ what the page shows

    public function view(): array
    {
        $this->tidy();
        $config = $this->project->config;
        $signing = $config['signing'] ?? [];
        $step = $signing['step'] ?? 'first';
        $current = ['id' => $signing['kid'] ?? $this->first(), 'use' => 'signs', 'createdAt' => $signing['made'] ?? null];
        $other = isset($signing['other']) ? ['id' => $signing['other']['kid'], 'use' => 'accepted', 'createdAt' => $signing['other']['made'] ?? null] : null;
        $ended = isset($signing['retired']) ? ['id' => $signing['retired']['kid'], 'use' => 'ended', 'createdAt' => $signing['retired']['made'] ?? null] : null;
        $ending = $step === 'switched' ? $signing['other'] : ($signing['retired'] ?? null);
        $pair = $signing['pair'] ?? null;

        return [
            'available' => true, 'reason' => null, 'step' => $step, 'changedAt' => $signing['changed'] ?? null,
            'keys' => array_values(array_filter($step === 'switched' ? [$other, $current] : [$current, $other, $ended])),
            'busy' => null, 'error' => null, 'canUndo' => in_array($step, ['prepared', 'switched'], true) || isset($signing['retired']),
            'undoUntil' => isset($signing['retired']) ? self::at(strtotime($signing['retired']['ended']) + self::DAYS * 86_400) : null,
            'oldKeyUse' => $step === 'switched' ? $this->use($signing['changed']) : null,
            'sqlWithOldKey' => $ending === null ? [] : $this->sqlWith($ending),
            'linksSafeSince' => $this->project->settings['storage']['link_own_at'] ?? null,
            'signIns' => ['pair' => $pair === null ? null : ['id' => $pair['jwk']['kid'], 'createdAt' => $pair['made']], 'past' => array_map(fn ($one) => ['id' => $one['jwk']['kid'], 'until' => $one['until']], $signing['past'] ?? [])],
        ];
    }

    /** The keys to put into apps: the next ones while they are prepared, then the ones in use */
    public function newest(): array
    {
        $config = $this->project->config;
        $next = ($config['signing']['step'] ?? '') === 'prepared' ? $config['signing']['other'] : ['anon' => $config['anon_key'], 'service' => $config['service_key'], 'secret' => $config['jwt_secret']];

        return ['anonKey' => $next['anon'], 'serviceKey' => $next['service'], 'secret' => $next['secret']];
    }

    /** The name for the key that a project started with. The same every time, and it tells nothing. */
    private function first(): string
    {
        return 'socket-first-'.substr(hash('sha256', $this->project->ref()), 0, 8);
    }

    private static function at(int $time): string
    {
        return gmdate('Y-m-d\TH:i:s.000\Z', $time);
    }

    // ------------------------------------------------------------------ the steps

    public function take(string $action): array
    {
        in_array($action, self::ACTIONS, true) || throw new Fail(400, 'refused', 'Name one of: '.implode(', ', self::ACTIONS));
        if ($action === 'prepare' || $action === 'replace') {
            $this->ownLinks();
        }
        $this->project->host->changeKeys($this->project, fn (array $now) => match ($action) {
            'prepare' => $this->prepare($now), 'switch' => $this->switch($now), 'retire' => $this->retire($now), 'undo' => $this->back($now),
            // Everything at once, for a secret that got out. Whatever was done already is done.
            'replace' => $this->retire(($now['signing']['step'] ?? '') === 'switched' ? $now : $this->switch(($now['signing']['step'] ?? '') === 'prepared' ? $now : $this->prepare($now))),
            'pair' => $this->pair($now), 'pair_stop' => $this->stopPair($now), 'pair_end' => $this->endPairs($now),
        });
        if ($action !== 'pair' && $action !== 'pair_stop' && $action !== 'pair_end') {
            foreach (Access::KINDS as $kind) {
                @unlink($this->project->path("old-{$kind}.seen"));
            }
        }

        return $this->view();
    }

    private static function no(string $why): never
    {
        throw new Fail(409, 'refused', $why);
    }

    /** @param array{jwt_secret:string,anon_key:string,service_key:string,signing?:array} $now */
    private static function changed(array $now, array $signing): array
    {
        return ['signing' => array_filter($signing, fn ($value) => $value !== null && $value !== []) + ['changed' => self::at(time())]] + $now;
    }

    private function prepare(array $now): array
    {
        $was = $now['signing'] ?? [];
        ($was['step'] ?? 'settled') === 'settled' || self::no('A replacement of this secret is under way already. Finish it or undo it first.');
        $secret = bin2hex(random_bytes(32));
        $kid = 'socket-'.bin2hex(random_bytes(6));
        // The new keys say the same as the ones in use
        $key = function (string $role, string $old) use ($secret, $kid) {
            $claims = json_decode(Jwt::unpack(explode('.', $old)[1] ?? '') ?? '', true);

            return Jwt::sign(['role' => $role, 'iat' => time(), 'exp' => time() + self::YEARS] + (is_array($claims) ? $claims : ['iss' => 'socket', 'ref' => $this->project->ref()]), $secret, ['kid' => $kid]);
        };

        return self::changed($now, ['step' => 'prepared', 'retired' => null, 'changed' => null, 'other' => ['kid' => $kid, 'secret' => $secret, 'anon' => $key('anon', $now['anon_key']), 'service' => $key('service_role', $now['service_key']), 'made' => self::at(time())]] + $was);
    }

    /** The key in use and the other one change places */
    private function swapped(array $now, string $step): array
    {
        $was = $now['signing'];
        $new = $was['other'];

        return self::changed(['jwt_secret' => $new['secret'], 'anon_key' => $new['anon'], 'service_key' => $new['service']] + $now, [
            'step' => $step, 'kid' => $new['kid'], 'made' => $new['made'] ?? null, 'changed' => null,
            'other' => ['kid' => $was['kid'] ?? $this->first(), 'secret' => $now['jwt_secret'], 'anon' => $now['anon_key'], 'service' => $now['service_key'], 'made' => $was['made'] ?? null],
        ] + $was);
    }

    private function switch(array $now): array
    {
        ($now['signing']['step'] ?? '') === 'prepared' || self::no('There is no new secret to switch to. Prepare one first.');

        return $this->swapped($now, 'switched');
    }

    private function retire(array $now): array
    {
        $was = $now['signing'] ?? [];
        ($was['step'] ?? '') === 'switched' || self::no('The project does not sign with a new secret yet, so the old one cannot end.');

        return self::changed($now, ['step' => 'settled', 'other' => null, 'changed' => null, 'retired' => ['ended' => self::at(time())] + $was['other']] + $was);
    }

    /** One step back. From the end this accepts the key that ended again, while it is kept. */
    private function back(array $now): array
    {
        $was = $now['signing'] ?? [];
        switch ($was['step'] ?? '') {
            case 'prepared':
                return self::changed($now, ['step' => 'settled', 'other' => null, 'changed' => null] + $was);
            case 'switched':
                return $this->swapped($now, 'prepared');
            default:
                isset($was['retired']) || self::no('There is nothing to undo.');

                return self::changed($now, ['step' => 'switched', 'retired' => null, 'changed' => null, 'other' => array_diff_key($was['retired'], ['ended' => 1])] + $was);
        }
    }

    // ------------------------------------------------------------------ the pair for the tokens of people

    private function past(array $was): array
    {
        return isset($was['pair']) ? [...$was['past'] ?? [], ['jwk' => $was['pair']['jwk'], 'until' => self::at(time() + self::DAYS * 86_400)]] : ($was['past'] ?? []);
    }

    private function pair(array $now): array
    {
        $was = $now['signing'] ?? [];
        count($was['past'] ?? []) < self::MOST_PAST || self::no('Several earlier key pairs are still accepted. End them first, or wait until they run out.');
        $key = openssl_pkey_new(['private_key_type' => OPENSSL_KEYTYPE_EC, 'curve_name' => 'prime256v1']);
        if ($key === false || ! openssl_pkey_export($key, $private)) {
            throw new Fail(500, 'unexpected_failure', 'This server could not make a key pair: '.(openssl_error_string() ?: 'openssl gives no reason'));
        }
        $point = openssl_pkey_get_details($key)['ec'];
        $jwk = ['kty' => 'EC', 'crv' => 'P-256', 'alg' => 'ES256', 'use' => 'sig', 'kid' => 'socket-pair-'.bin2hex(random_bytes(6)), 'x' => Jwt::pack(str_pad($point['x'], 32, "\0", STR_PAD_LEFT)), 'y' => Jwt::pack(str_pad($point['y'], 32, "\0", STR_PAD_LEFT))];

        return self::changed($now, ['pair' => ['jwk' => $jwk, 'private' => $private, 'made' => self::at(time())], 'past' => $this->past($was)] + $was + ['step' => 'settled']);
    }

    private function stopPair(array $now): array
    {
        $was = $now['signing'] ?? [];
        isset($was['pair']) || self::no('This project signs its tokens with the secret already.');

        return self::changed($now, ['pair' => null, 'past' => $this->past($was)] + $was);
    }

    private function endPairs(array $now): array
    {
        $was = $now['signing'] ?? [];
        ($was['past'] ?? []) !== [] || self::no('No earlier key pair is accepted any more.');

        return self::changed($now, ['past' => null] + $was);
    }

    /** Erases a key that ended long enough ago, and pairs whose last token has run out */
    public function tidy(): void
    {
        $old = fn (array $signing) => isset($signing['retired']) && strtotime($signing['retired']['ended']) < time() - self::DAYS * 86_400;
        $over = fn (array $one) => strtotime($one['until']) < time();
        $signing = $this->project->config['signing'] ?? [];
        if (! $old($signing) && array_filter($signing['past'] ?? [], $over) === []) {
            return;
        }
        $this->project->host?->changeKeys($this->project, function (array $now) use ($old, $over) {
            $signing = $now['signing'] ?? [];
            if ($old($signing)) {
                unset($signing['retired']);
            }
            $signing['past'] = array_values(array_filter($signing['past'] ?? [], fn ($one) => ! $over($one)));

            return ['signing' => array_filter($signing, fn ($value) => $value !== [])] + $now;
        });
    }

    // ------------------------------------------------------------------ what would stop

    /** Links to files get a key of their own before the first change, so that new ones outlive the old secret */
    private function ownLinks(): void
    {
        $this->project->host->refresh($this->project);
        $settings = $this->project->settings;
        if (! isset($settings['storage']['link_own'])) {
            $settings['storage'] = ['link_own' => bin2hex(random_bytes(32)), 'link_own_at' => self::at(time())] + ($settings['storage'] ?? []);
            $this->project->host->saveSettings($this->project, $settings);
        }
    }

    /** When something last came with an old key, or with a token that somebody got before the switch */
    private function use(string $since): array
    {
        $seen = [];
        foreach (Access::KINDS as $kind) {
            clearstatcache(true, $file = $this->project->path("old-{$kind}.seen"));
            $time = @filemtime($file);
            $seen[$kind] = $time !== false && $time >= strtotime($since) ? self::at($time) : null;
        }

        return $seen;
    }

    /** The project's own SQL that holds one of these keys, by name. Nothing of it is changed. */
    private function sqlWith(array $key): array
    {
        $has = fn (string $text) => str_contains($text, $key['anon']) || str_contains($text, $key['service']) || str_contains($text, $key['secret']);
        $catalog = $this->project->catalog();
        $found = [];
        foreach ($catalog->functions as $name => $list) {
            foreach ($list as $function) {
                $has((string) ($function['sql'] ?? $function['body'] ?? '')) && $found[] = "function {$name}";
            }
        }
        foreach ($catalog->triggers as $table => $list) {
            foreach ($list as $trigger) {
                $has(implode("\n", array_map(fn ($one) => is_string($one) ? $one : (string) json_encode($one, JSON_UNESCAPED_SLASHES), $trigger['args'] ?? []))) && $found[] = "trigger {$trigger['name']} on {$table}";
            }
        }
        foreach ($this->project->db->all($this->project->sql('select jobid, jobname, command from {cron.job}')) as $job) {
            $has((string) $job['command']) && $found[] = 'scheduled job '.($job['jobname'] ?? $job['jobid']);
        }
        $found = array_values(array_unique($found));
        sort($found);

        return array_slice($found, 0, 50);
    }
}
