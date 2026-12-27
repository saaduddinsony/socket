<?php

namespace App\Http\Controllers;

use App\Socket\Address;
use App\Socket\Install;
use App\Socket\Installer;
use App\Socket\Sessions;
use Symfony\Component\HttpFoundation\JsonResponse;
use Symfony\Component\HttpFoundation\RedirectResponse;
use Symfony\Component\HttpFoundation\Response;

final class InstallController
{
    public function __invoke(Install $install, Installer $installer, Sessions $sessions, ?string $step = null): Response
    {
        if ($install->done()) {
            // Whoever comes back later finds the door shut
            return $_SERVER['REQUEST_METHOD'] === 'GET' ? new RedirectResponse(Address::base().'/') : new JsonResponse(['message' => 'Socket is installed already'], 409);
        }
        if ($_SERVER['REQUEST_METHOD'] === 'GET') {
            [$file] = $installer->code();
            $probes = [];
            if ($install->dataIsBelowWeb()) {
                file_put_contents($install->path('probe.txt'), 'socket-probe');
                $probes[] = substr($install->path('probe.txt'), strlen($install->web) + 1);
            }
            if (str_starts_with($install->root, $install->web.'/')) {
                $probes[] = substr($install->root, strlen($install->web) + 1).'/composer.json';
            }

            return new Response(view('install', ['file' => $file, 'checks' => $installer->checks(), 'probes' => $probes, 'base' => Address::base(), 'drivers' => Installer::drivers()])->render(), 200, ['Cache-Control' => 'no-store', 'X-Frame-Options' => 'DENY', 'Referrer-Policy' => 'no-referrer']);
        }
        $body = json_decode((string) file_get_contents('php://input'), true);
        $text = fn (string $name) => is_string($body[$name] ?? null) ? trim($body[$name]) : '';
        try {
            if (! $installer->isRight($text('code'))) {
                throw new \RuntimeException("The setup code is not right. It is in the file {$installer->code()[0]}.");
            }
            $driver = $text('driver') === 'pgsql' && in_array('pgsql', Installer::drivers(), true) ? 'pgsql' : 'mysql';
            $db = ['driver' => $driver, 'host' => $text('host') ?: 'localhost', 'port' => (int) $text('port') ?: null, 'database' => $text('database'), 'username' => $text('user'), 'password' => is_string($body['password'] ?? null) ? $body['password'] : ''];
            if ($step === 'database') {
                return new JsonResponse($installer->tryDatabase($db));
            }
            $name = $text('login');
            $password = is_string($body['login_password'] ?? null) ? $body['login_password'] : '';
            if (! preg_match('/^[^\s:]{3,100}$/u', $name)) {
                throw new \RuntimeException('Choose a user name of at least 3 letters, without spaces.');
            }
            if (mb_strlen($password) < 10) {
                throw new \RuntimeException('Choose a password of at least 10 letters and digits.');
            }
            $installer->run($db, $name, $password);
            $response = new JsonResponse(['done' => true, 'url' => $install->get('url'), 'cron' => $install->get('url').'/cron/'.$install->get('cron_token'), 'command' => PHP_BINDIR.'/php '.$install->root.'/artisan socket:cron']);
            $response->headers->setCookie($sessions->start('owner'));

            return $response;
        } catch (\Throwable $error) {
            return new JsonResponse(['message' => $error->getMessage()], 422);
        }
    }
}
