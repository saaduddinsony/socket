<?php

namespace App\Http\Controllers;

use App\Dashboard\AccountApi;
use App\Dashboard\Accounts;
use App\Dashboard\Branches;
use App\Dashboard\Management;
use App\Dashboard\Mcp;
use App\Dashboard\PullRequests;
use App\Dashboard\Tokens;
use App\Dashboard\Webhooks;
use App\Dashboard\Rules;
use App\Socket\Address;
use App\Socket\Answer;
use App\Socket\Install;
use App\Socket\Projects;
use App\Socket\Sessions;
use Illuminate\Support\Facades\Log;
use Socket\Core\Ai\Api;
use Socket\Core\Dashboard\Audit;
use Socket\Core\Dashboard\Copilot\ProjectCopilot;
use Socket\Core\Dashboard\ProjectApi;
use Socket\Core\Dashboard\Who;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Jobs\Runner;
use Socket\Core\Server;
use Socket\Core\Sql\SqlError;
use Symfony\Component\HttpFoundation\Response;

/** Everything the dashboard's pages ask for, at /api. */
final class DashboardController
{
    /** What answers before anybody signed in, and asks for its own proof */
    private const OPEN = '#^/(self-hosted/(sign-in|sign-out|gateway-check|company-sign-in/(available|start|callback))|platform/organizations/[^/]+/members/invitations/[a-f0-9]{48})$#D';

    private ?Who $who = null;

    private Management|Mcp|null $tool = null;

    private ?ProjectCopilot $copilot = null;

    /** @var array<string,mixed> */
    private array $body = [];

    /** @var array<string,string> who was in the team before this request */
    private array $names = [];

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
            $reply->headers = $fail->headers + $reply->headers;
        } catch (SqlError|DbError $error) {
            $reply = ProjectApi::failed($error->getMessage(), 400, $error->sqlstate);
        } catch (\Throwable $error) {
            Log::error($error);
            $reply = ProjectApi::failed('Something went wrong in Socket. The log says what: '.Install::shown($install->data).'/laravel/logs', 500, 'internal');
        }
        $this->record($projects, $accounts, $account, $method, $path, $reply);
        $response = Answer::of($reply);
        foreach ($account->cookies as $cookie) {
            $response->headers->setCookie($cookie);
        }
        $response->headers->set('X-Frame-Options', 'DENY');

        return $response;
    }

    /** Writes down who did what. The answer never waits for it, and never fails because of it. */
    private function record(Projects $projects, Accounts $accounts, AccountApi $account, string $method, string $path, Reply $reply): void
    {
        try {
            if ($this->tool !== null) {
                $this->recordTool($projects, $method, $path, $reply);

                return;
            }
            $named = $this->copilot?->named ?? $account->named ?? Audit::name($method, $path, $this->body, $reply->status, $account->signedIn !== null);
            if ($named === null) {
                return;
            }
            [$action, $detail] = $named;
            $who = $account->signedIn !== null ? $accounts->find($account->signedIn) : $this->who;
            if ($who === null && $action !== 'sign_in.failed') {
                return; // nobody was signed in, so nothing was done
            }
            if (isset($detail['id'])) {
                $detail['member'] = $this->names[$detail['id']] ?? null;
                unset($detail['id']);
            }
            $ref = preg_match('#^/(?:platform/(?:projects|pg-meta|auth|storage|functions|database|project-api|props/project)|v1/projects)/([a-z0-9-]+)#', $path, $m) ? $m[1] : null;
            (new Audit($projects->find('default')))->add($who === null ? null : ['id' => $who->id, 'email' => $who->email ?: $who->username, 'role' => $who->role], $action, array_filter($detail, fn ($value) => $value !== null), $method, $path, $reply->status, $ref, Address::ip());
        } catch (\Throwable $error) {
            Log::error($error);
        }
    }

    private function recordTool(Projects $projects, string $method, string $path, Reply $reply): void
    {
        $who = $this->tool->who;
        $named = $who === null ? null : ($this->tool->named ?? Audit::name($method, $path, [], $reply->status));
        if ($named !== null && $named !== []) {
            (new Audit($projects->find('default')))->add(['id' => $who->id, 'email' => $who->username, 'role' => $who->role], $named[0], $named[1], $method, $path, $reply->status, $this->tool->ref, Address::ip());
        }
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

    /** Tools show a token. It is no session, so no other website can make a browser send it along. */
    private static function isTool(string $path, ?string $user): bool
    {
        if ($path === '/mcp' || preg_match('#^/projects/[a-z0-9-]+/mcp$#D', $path)) {
            return true;
        }

        return str_starts_with($path, '/v1/') && ($user === null || str_starts_with(Tokens::sent(Address::headers()), 'sbp_'));
    }

    private function route(string $method, string $path, Install $install, Projects $projects, Accounts $accounts, Sessions $sessions, AccountApi $account): Reply
    {
        if (self::isTool($path, $sessions->user())) {
            $tool = $this->tool = app($path === '/mcp' || str_ends_with($path, '/mcp') ? Mcp::class : Management::class);

            return $tool->answer(str_starts_with($path, '/v1/') ? substr($path, 3) : $path);
        }
        if (in_array(explode('/', $path)[1] ?? '', Api::AREAS, true)) {
            // The AI service of the first project. It asks for that project's service key.
            $project = $projects->find('default');
            app()->terminating(function () use ($project) {
                Runner::after($project);
                \App\Socket\Health::after();
            });

            return (new Server($project))->handle(Address::request("/api{$path}"));
        }
        if (self::foreign($method)) {
            return ProjectApi::failed('This request came from another website', 403, 'foreign');
        }
        $who = $this->who = $accounts->find($sessions->user());
        $body = [];
        if ($method !== 'GET' && ! preg_match('#^/platform/database/[^/]+/import$#', $path)) {
            $body = json_decode((string) file_get_contents('php://input'), true);
            $body = $this->body = is_array($body) ? $body : [];
            $this->names = str_contains($path, '/members/') ? array_map(fn ($person) => ($person['email'] ?? '') ?: $person['username'], $accounts->all()) : [];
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
        if (preg_match('#^/(?:(?:platform|v1)/projects/([a-z0-9-]+)|v1)/branches(/.*)?$#D', $path, $m)) {
            if ($who === null) {
                return ProjectApi::failed('Unauthorized', 401, 'unauthorized');
            }
            $reply = $m[1] !== '' && str_starts_with($m[2] ?? '', '/github') ? app(PullRequests::class)->answer($method, $m[1], $m[2], $body) : app(Branches::class)->answer($method, $m[1], $m[2] ?? '', $body);
        } elseif (preg_match('#^/platform/project-api/([a-z0-9-]+)(/.*)$#', $path, $m)) {
            if ($who === null) {
                return ProjectApi::failed('Unauthorized', 401, 'unauthorized');
            }
            $project = $projects->find($m[1]) ?? throw new Fail(404, 'not_found', 'Project not found');
            app()->instance('socket.ref', $m[1]);
            if (preg_match('#^/project-copilot(/.+)$#D', $m[2], $copilot)) {
                $this->copilot = new ProjectCopilot($project, $who, fn (string $method, string $address) => $who->atLeast(Rules::role($method, $address)));

                return $this->copilot->answer($method, $copilot[1], $body);
            }
            $reply = (new Api($project))->handle(Address::request($m[2]), true);
        } elseif ($area !== null) {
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
            $reply = $area === 'projects' && preg_match('#^/webhooks(/.*)?$#D', $rest, $m)
                ? app(Webhooks::class)->answer($method, $m[1] ?? '', $ref, $body, $who->email ?: $who->username)
                : (new ProjectApi($project, $who))->handle($area, $rest, Address::request($rest));
            app()->terminating(function () use ($project) {
                Runner::after($project);
                \App\Socket\Health::after();
            });
        } else {
            $reply = $account->handle($method, $path, $body, $who) ?? ($who === null ? ProjectApi::failed('Unauthorized', 401, 'unauthorized') : ProjectApi::failed('This page asks for something that this edition does not have yet', 404, 'not_found'));
        }
        if ($reply->status === 404 && getenv('SOCKET_NOTE_MISSING')) {
            error_log("[missing] {$method} {$path}");
        }

        return $reply;
    }
}
