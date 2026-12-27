<?php

namespace App\Socket;

use Symfony\Component\HttpFoundation\Cookie;

/** Who is signed in to the dashboard. A session is a file named after a secret that only the browser has. */
final class Sessions
{
    public const COOKIE = 'socket_dashboard';

    private const LASTS = 7 * 86_400;

    public function __construct(private Install $install) {}

    private function file(string $token): string
    {
        return $this->install->path('sessions/'.hash('sha256', $token));
    }

    private static function cookie(string $value, int $until): Cookie
    {
        return Cookie::create(self::COOKIE, $value, $until, (Address::base() ?: '').'/', null, Address::secure(), true, false, Cookie::SAMESITE_LAX);
    }

    public function start(string $user): Cookie
    {
        $token = rtrim(strtr(base64_encode(random_bytes(32)), '+/', '-_'), '=');
        file_put_contents($this->file($token), json_encode(['user' => $user, 'until' => time() + self::LASTS, 'began' => time()]));
        @chmod($this->file($token), 0600);
        if (random_int(1, 20) === 1) {
            foreach (glob($this->install->path('sessions/*')) ?: [] as $file) {
                if (@filemtime($file) < time() - self::LASTS) {
                    @unlink($file);
                }
            }
        }

        return self::cookie($token, time() + self::LASTS);
    }

    /** @return ?string the id of whoever is signed in */
    public function user(): ?string
    {
        $token = $_COOKIE[self::COOKIE] ?? '';
        if (! is_string($token) || strlen($token) !== 43) {
            return null;
        }
        $session = json_decode((string) @file_get_contents($this->file($token)), true);

        return is_array($session) && $session['until'] > time() ? $session['user'] : null;
    }

    public function stop(): Cookie
    {
        $token = $_COOKIE[self::COOKIE] ?? '';
        if (is_string($token) && strlen($token) === 43) {
            @unlink($this->file($token));
        }

        return self::cookie('', 1);
    }

    /** Ends every session of somebody, as after a new password */
    public function stopAll(string $user): void
    {
        foreach (glob($this->install->path('sessions/*')) ?: [] as $file) {
            if ((json_decode((string) @file_get_contents($file), true)['user'] ?? null) === $user) {
                @unlink($file);
            }
        }
    }
}
