<?php

namespace App\Http\Controllers;

use App\Dashboard\AccountApi;
use App\Dashboard\Accounts;
use App\Dashboard\Rules;
use App\Socket\Address;
use App\Socket\Answer;
use App\Socket\Install;
use App\Socket\Projects;
use App\Socket\Sessions;
use Illuminate\Support\Facades\Log;
use Socket\Core\Dashboard\ProjectApi;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Jobs\Runner;
use Symfony\Component\HttpFoundation\Response;

/** Everything the dashboard's pages ask for, at /api. */
final class DashboardController
{
    /** What answers before anybody signed in, and asks for its own proof */
    private const OPEN = '#^/(self-hosted/(sign-in|sign-out|gateway-check)|platform/organizations/[^/]+/members/invitations/[a-f0-9]{48})$#D';

    public function __invoke(Install $install, Projects $projects, Accounts $accounts, Sessions $sessions, AccountApi $account): Response
    {
        if (! $install->done()) {
            return Answer::of(ProjectApi::failed('Socket is not installed yet', 503));
        }
        $path = Address::path();
        $path = str_starts_with($path, '/api/') ? substr($path, 4) : $path;
        $method = $_SERVER['REQUEST_METHOD'];
        try {
            $reply = $this->route($method, $path, $install, $projects, $accounts, $sessions, $account);
        } catch (Fail $fail) {
            $reply = ProjectApi::failed($fail->getMessage(), $fail->status, $fail->errorCode);
        } catch (\Throwable $error) {
            Log::error($error);
            $reply = ProjectApi::failed('Something went wrong in Socket. The log says what: '.Install::shown($install->data).'/laravel/logs', 500, 'internal');
        }
        $response = Answer::of($reply);
        foreach ($account->cookies as $cookie) {
            $response->headers->setCookie($cookie);
        }
        $response->headers->set('X-Frame-Options', 'DENY');

        return $response;
    }

    /** The browser sends the session along with requests that other sites make. Only the dashboard's own pages may change something with it. */
    private static function foreign(string $method): bool
    {
        if (in_array($method, ['GET', 'HEAD', 'OPTIONS'], true)) {
            return false;
        }
        $site = strtolower($_SERVER['HTTP_SEC_FETCH_SITE'] ?? '');
        if ($site !== '') {
            return ! in_array($site, ['same-origin', 'none'], true);
        }
        $origin = $_SERVER['HTTP_ORIGIN'] ?? '';

        return $origin !== '' && strcasecmp((string) parse_url($origin, PHP_URL_HOST), (string) parse_url(Address::seen(), PHP_URL_HOST)) !== 0;
    }

    private function route(string $method, string $path, Install $install, Projects $projects, Accounts $accounts, Sessions $sessions, AccountApi $account): Reply
    {
        if (self::foreign($method)) {
            return ProjectApi::failed('This request came from another website', 403, 'foreign');
        }
        $who = $accounts->find($sessions->user());
        if ($who === null && isset($_SERVER['HTTP_APIKEY']) && ! preg_match('#^/(platform|v1|self-hosted)/#', $path)) {
            // An app's key means that it looks for a service of the full edition, such as the AI service
            return ProjectApi::failed('This edition does not have this service yet', 404, 'not_found');
        }
        $body = [];
        if ($method !== 'GET' && ! preg_match('#^/platform/database/[^/]+/import$#', $path)) {
            $body = json_decode((string) file_get_contents('php://input'), true);
            $body = is_array($body) ? $body : [];
        }
        if ($who !== null && ! preg_match(self::OPEN, $path)) {
            $needs = Rules::role($method, "/api{$path}");
            if (! $who->atLeast($needs)) {
                $name = fn (int $role) => Accounts::ROLES[$role][0];

                return ProjectApi::failed("Your role is {$name($who->role)}. This needs {$name($needs)}".($needs === Who::OWNER ? '.' : ' or higher.'), 403, 'forbidden');
            }
        }
        $area = null;
        if (preg_match('#^/platform/(projects|pg-meta|auth|storage|functions|database)/([a-z0-9-]+)(/.*)?$#', $path, $m)) {
            [, $area, $ref] = $m;
            $rest = $m[3] ?? '';
        } elseif (preg_match('#^/platform/props/project/([a-z0-9-]+)(/api)?$#', $path, $m)) {
            [$area, $ref, $rest] = ['props', $m[1], $m[2] ?? ''];
        } elseif (preg_match('#^/v1/projects/([a-z0-9-]+)(/.*)?$#', $path, $m)) {
            [$area, $ref, $rest] = ['v1', $m[1], $m[2] ?? ''];
        }
        if ($area !== null) {
            if ($who === null) {
                return ProjectApi::failed('Unauthorized', 401, 'unauthorized');
            }
            $project = $projects->find($ref);
            if ($project === null) {
                return ProjectApi::failed('Project not found', 404, 'not_found');
            }
            app()->instance('socket.ref', $ref);
            if ($area === 'projects' && $rest === '' && in_array($method, ['PATCH', 'DELETE'], true)) {
                return $account->changeProject($method, $ref, $body, $who);
            }
            $reply = (new ProjectApi($project, $who))->handle($area, $rest, Address::request($rest));
            app()->terminating(fn () => Runner::after($project));
        } else {
            $reply = $account->handle($method, $path, $body, $who) ?? ($who === null ? ProjectApi::failed('Unauthorized', 401, 'unauthorized') : ProjectApi::failed('This page asks for something that this edition does not have yet', 404, 'not_found'));
        }
        if ($reply->status === 404 && getenv('SOCKET_NOTE_MISSING')) {
            error_log("[missing] {$method} {$path}");
        }

        return $reply;
    }
}
