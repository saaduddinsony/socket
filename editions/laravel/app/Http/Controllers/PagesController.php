<?php

namespace App\Http\Controllers;

use App\Dashboard\Pages;
use App\Socket\Address;
use App\Socket\Answer;
use App\Socket\Install;
use App\Socket\Sessions;
use Socket\Core\Dashboard\ProjectApi;
use Symfony\Component\HttpFoundation\RedirectResponse;
use Symfony\Component\HttpFoundation\Response;

/** The dashboard's pages. They are plain files that hold nothing of the owner's: all of that comes from /api. */
final class PagesController
{
    public function __invoke(Install $install, Pages $pages, Sessions $sessions): Response
    {
        $base = Address::base();
        if (! $install->done()) {
            return new RedirectResponse("{$base}/install");
        }
        if ($_SERVER['REQUEST_METHOD'] === 'POST' && str_starts_with((string) ($_SERVER['CONTENT_TYPE'] ?? ''), 'application/x-www-form-urlencoded')) {
            // A form of the dashboard that the browser sent by itself, because the page's own program did not run
            return new Response('<!doctype html><meta name="viewport" content="width=device-width"><title>Socket</title><p>Nothing was done. The dashboard needs JavaScript. Turn it on, then <a href="'.e($base).'/">start again</a>.</p>', 400, ['Content-Type' => 'text/html; charset=utf-8', 'Cache-Control' => 'no-store']);
        }
        if (! in_array($_SERVER['REQUEST_METHOD'], ['GET', 'HEAD'], true)) {
            return Answer::of(ProjectApi::failed('There is nothing at this address', 404, 'not_found'));
        }
        $path = Address::path();
        $asset = $pages->asset($path);
        if ($asset !== null) {
            return $asset;
        }
        if (preg_grep('/password/i', array_keys($_GET))) {
            // What somebody typed does not belong in an address: it would stay in the browser's history
            return new RedirectResponse($base.'/'.ltrim($path, '/\\'), 302, ['Cache-Control' => 'no-store', 'Referrer-Policy' => 'no-referrer']);
        }
        $query = ($_SERVER['QUERY_STRING'] ?? '') === '' ? '' : '?'.$_SERVER['QUERY_STRING'];
        $to = $pages->redirect($path);
        if ($to !== null) {
            return new RedirectResponse($base.$to.($query !== '' && str_contains($to, '?') ? '&'.substr($query, 1) : $query));
        }
        if ($sessions->user() === null && ! $pages->isOpen($path)) {
            return new RedirectResponse("{$base}/sign-in".($path === '/' || $path === '/project/default' ? '' : '?returnTo='.rawurlencode($path.$query)));
        }

        return $pages->page($path);
    }
}
