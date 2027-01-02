<?php

namespace App\Http\Controllers;

use App\Socket\Address;
use App\Socket\Exposure;
use App\Socket\Install;
use App\Socket\Installer;
use App\Socket\NotWritable;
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
            // What somebody typed does not belong in an address: it would stay in the browser's history
            if (isset($_GET['code']) || isset($_GET['password']) || isset($_GET['login_password'])) {
                return new RedirectResponse(Address::base().'/install', 302, ['Cache-Control' => 'no-store', 'Referrer-Policy' => 'no-referrer']);
            }
            try {
                [$file] = $installer->code();
            } catch (NotWritable $error) {
                $error->show();
            }

            return new Response(self::page(['file' => $file, 'checks' => $installer->checks(), 'probes' => Exposure::probes($install), 'advice' => Exposure::advice($install), 'base' => Address::base(), 'drivers' => Installer::drivers()]), 200, ['Cache-Control' => 'no-store', 'X-Frame-Options' => 'DENY', 'Referrer-Policy' => 'no-referrer']);
        }
        $body = json_decode((string) file_get_contents('php://input'), true);
        if (! is_array($body)) {
            return new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Socket</title><p>Nothing was installed. This page needs JavaScript. Turn it on, then <a href="'.e(Address::base()).'/install">start again</a>.</p>', 400, ['Content-Type' => 'text/html; charset=utf-8', 'Cache-Control' => 'no-store']);
        }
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
            $response = new JsonResponse(['done' => true, 'url' => $install->get('url'), 'cron' => $install->get('url').'/cron/'.$install->get('cron_token'), 'command' => PHP_BINDIR.'/php '.$install->root.(is_file($install->root.'/artisan.php') ? '/artisan.php' : '/artisan').' socket:cron >/dev/null 2>&1']);
            $response->headers->setCookie($sessions->start('owner'));

            return $response;
        } catch (\Throwable $error) {
            return new JsonResponse(['message' => $error->getMessage()], 422);
        }
    }

    private static function page(array $values): string
    {
        extract($values);
        ob_start();
        require resource_path('install.php');

        return (string) ob_get_clean();
    }
}
