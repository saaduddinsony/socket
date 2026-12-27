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
        if (! in_array($_SERVER['REQUEST_METHOD'], ['GET', 'HEAD'], true)) {
            return Answer::of(ProjectApi::failed('There is nothing at this address', 404, 'not_found'));
        }
        $path = Address::path();
        $asset = $pages->asset($path);
        if ($asset !== null) {
            return $asset;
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
