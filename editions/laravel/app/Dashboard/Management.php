<?php

namespace App\Dashboard;

use App\Socket\Address;
use App\Socket\Install;
use App\Socket\Projects;
use Socket\Core\Caller;
use Socket\Core\Dashboard\Audit;
use Socket\Core\Dashboard\ProjectApi;
use Socket\Core\Dashboard\Query;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Functions\Store;
use Socket\Core\Http\Multipart;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Migrations;
use Socket\Core\Rest\Describe;
use Socket\Core\Schema\Tables;
use Socket\Core\Schema\TypeScript;

/**
 * The part of Supabase's management API that its command line and its Terraform provider use, at /v1.
 *
 * Each route names the permission it needs. A token for some projects gets the same answer for any
 * other project as for one that is not there. What Socket has nothing behind says so.
 */
final class Management
{
    private Grant $grant;

    private Request $request;

    /** @var array<string,mixed> */
    private array $body = [];

    /** For the activity log: who asked, and about which project */
    public ?Who $who = null;

    public ?string $ref = null;

    /** What to call it there, where the address doesn't say. An empty list: nothing worth a line. @var ?array */
    public ?array $named = null;

    public function __construct(private Install $install, private Projects $projects, private AccountApi $account, private Tokens $tokens) {}

    /** The twenty small letters that the command line takes for a project's ID */
    public static function letters(string $ref): string
    {
        return Project::letters($ref);
    }

    /** What the command line needs to know of this install. It holds no secret. */
    public static function profile(string $url): string
    {
        $host = (string) parse_url($url, PHP_URL_HOST);

        return implode("\n", [
            "# Supabase command line profile for the Socket at {$host}", '# Use it with:  supabase --profile ./socket.yaml <command>', '# or:           export SUPABASE_PROFILE=$PWD/socket.yaml',
            'name: socket-'.preg_replace('/[^a-z0-9.-]/i', '-', $host), "api_url: {$url}", "dashboard_url: {$url}", "project_host: {$host}", '',
        ]);
    }

    public function answer(string $path): Reply
    {
        $this->request = Address::request();
        $method = $this->request->method;
        if ($method === 'GET' && $path === '/cli/profile.yaml') {
            return new Reply(200, self::profile($this->install->get('url')), ['content-type' => 'application/yaml; charset=utf-8', 'content-disposition' => 'attachment; filename="socket.yaml"']);
        }
        // Before anything is looked up: without a token the answer says nothing of what is here
        $grant = $this->tokens->read(Tokens::sent($this->request->headers));
        if ($grant === null) {
            return ProjectApi::failed('Send an access token as "Authorization: Bearer sbp_...". Make one in the dashboard under Account, Access Tokens.', 401, 'unauthorized');
        }
        $this->grant = $grant;
        $this->who = $grant->who(Who::ADMINISTRATOR);
        [$kind] = $this->request->contentType();
        if (! in_array($method, ['GET', 'HEAD'], true) && $kind !== 'multipart/form-data') {
            $sent = $this->request->json();
            $this->body = is_object($sent) || is_array($sent) ? json_decode(json_encode($sent), true) : [];
        }
        $ref = null;
        $rest = '';
        if (preg_match('#^/projects/([a-z0-9-]+)(/.*)?$#D', $path, $m)) {
            $ref = array_key_first(array_filter($this->seen(), fn ($entry) => $entry['ref'] === $m[1] || self::letters($entry['ref']) === $m[1]));
            if ($ref === null) {
                throw new Fail(404, 'not_found', 'Project not found');
            }
            $rest = $m[2] ?? '';
            $this->ref = $ref;
        }
        $reply = $ref === null ? $this->install($method, $path) : $this->project($method, $rest, $ref);
        $reply ??= ProjectApi::failed("Socket's management API has no {$method} /v1{$path}. The guide to shared hosting says what it offers.", 501, 'not_implemented');
        $reply->headers['cache-control'] = 'no-store';

        return $reply;
    }

    private function needs(string $permission): void
    {
        if (! $this->grant->allows($permission)) {
            throw new Fail(403, 'forbidden', "This access token is not allowed to do that. It needs \"{$permission}\".");
        }
    }

    /** @return array<string,array> the projects that this token may know of */
    private function seen(): array
    {
        return array_filter(array_column($this->projects->all(), null, 'ref'), fn ($entry) => $this->grant->covers($entry['ref']));
    }

    private function show(string $ref, array $entry, string $version = ''): array
    {
        $letters = self::letters($ref);

        return ['id' => $letters, 'ref' => $letters, 'socket_ref' => $ref, 'organization_id' => AccountApi::SLUG, 'organization_slug' => AccountApi::SLUG, 'name' => $entry['name'], 'region' => $entry['region'] ?? 'local', 'created_at' => $entry['created_at'], 'status' => 'ACTIVE_HEALTHY',
            'database' => ['host' => '', 'version' => '', 'postgres_engine' => $version, 'release_channel' => 'ga']];
    }

    private function install(string $method, string $path): ?Reply
    {
        switch ("{$method} {$path}") {
            case 'GET /profile':
                $this->needs('projects_read');
                $who = $this->grant->who(Who::READ_ONLY);

                return Reply::json(['gotrue_id' => $who->id, 'primary_email' => $who->email, 'username' => $who->username]);
            case 'GET /organizations':
                $this->needs('projects_read');

                return Reply::json([['id' => AccountApi::SLUG, 'slug' => AccountApi::SLUG, 'name' => (string) $this->account->org()['name']]]);
            case 'GET /projects':
                $this->needs('projects_read');
                $seen = array_filter($this->seen(), fn ($entry) => ! isset($entry['branch']));

                return Reply::json(array_map($this->show(...), array_keys($seen), $seen));
            case 'POST /projects':
                $this->needs('projects_write');
                if ($this->grant->projects !== null) {
                    throw new Fail(403, 'forbidden', 'This access token is limited to some projects, so it cannot create another one. Use a token for all projects.');
                }
                if (! is_string($this->body['name'] ?? null) || trim($this->body['name']) === '') {
                    throw new Fail(400, 'invalid_name', 'name is required: 1 to 256 characters');
                }
                if (($this->body['organization_slug'] ?? $this->body['organization_id'] ?? null) !== AccountApi::SLUG) {
                    throw new Fail(400, 'invalid_organization', 'There is no such organization here. It has: '.AccountApi::SLUG.'.');
                }
                // A label: every project runs on this server. Terraform wants it back as it gave it.
                $region = $this->body['region'] ?? $this->body['region_selection']['code'] ?? null;
                if ($region !== null && (! is_string($region) || ! preg_match('/^[a-z][a-z0-9-]{1,39}$/D', $region))) {
                    throw new Fail(400, 'invalid_region', 'region must be a region code such as us-east-1');
                }
                $ref = $this->account->makeProject(['name' => $this->body['name']]);
                if ($region !== null) {
                    $this->install->change(function (array $config) use ($ref, $region) {
                        $config['projects'][$ref]['region'] = $region;

                        return $config;
                    });
                }

                return Reply::json($this->show($ref, array_column($this->projects->all(), null, 'ref')[$ref]), 201);
        }

        return null;
    }

    // ------------------------------------------------------------------ one project

    private function project(string $method, string $path, string $ref): ?Reply
    {
        $entry = $this->seen()[$ref];
        $asked = "{$method} {$path}";
        $short = ['id' => crc32($ref), 'ref' => self::letters($ref), 'name' => $entry['name']];
        if ($asked === 'PATCH ' || $asked === 'DELETE ') {
            $this->needs('projects_write');
            $this->account->changeProject($method, $ref, $this->body, $this->grant->who(Who::ADMINISTRATOR));

            return Reply::json(['name' => $method === 'PATCH' ? trim((string) $this->body['name']) : $entry['name']] + $short);
        }
        // What the dashboard shows to developers only. Every token may see the project, so its permissions don't say this.
        if ($this->grant->role() > Who::DEVELOPER && preg_match('#^/(functions|secrets|api-keys|postgrest|config|database)(/|$)#D', $path)) {
            throw new Fail(403, 'forbidden', 'Members who may only look do not see this in the dashboard, and neither does their access token.');
        }
        $project = $this->projects->find($ref) ?? throw new Fail(404, 'not_found', 'Project not found');
        app()->instance('socket.ref', $ref);
        app()->terminating(fn () => \Socket\Core\Jobs\Runner::after($project));
        if (preg_match('#^/(functions|secrets)(?:/|$)#', $path)) {
            return $this->functions($method, $path, $project);
        }
        if (str_starts_with($path, '/api-keys')) {
            return $this->keys($method, $path, $project);
        }
        if (preg_match('#^GET /database/migrations/([^/]+)$#D', $asked, $m)) {
            $this->needs('database_read');

            return Reply::json((new Migrations($project))->find($m[1]) ?? throw new Fail(404, 'not_found', 'No migration has that version'));
        }
        switch ($asked) {
            case 'GET ':
                $this->needs('projects_read');

                return Reply::json($this->show($ref, $entry, $project->db->mysql ? '' : explode('.', $project->db->version)[0]));
            case 'GET /types/typescript':
                $this->needs('database_read');
                $schemas = array_values(array_filter(array_map(trim(...), explode(',', (string) $this->request->param('included_schemas')))));
                if (array_filter($schemas, fn ($name) => ! preg_match('/^[A-Za-z_][A-Za-z0-9_$]*$/D', $name)) !== []) {
                    throw new Fail(400, 'invalid_schemas', 'included_schemas must be schema names separated by commas');
                }

                return Reply::json(['types' => (new TypeScript($project->catalog()))->write($schemas ?: ['public'])]);
            case 'POST /database/query':
                $this->needs('database_read');

                return $this->query($project, ($this->body['read_only'] ?? false) === true || ! $this->grant->allows('database_write'));
            case 'POST /database/query/read-only':
                $this->needs('database_read');

                return $this->query($project, true);
            case 'GET /database/migrations':
                $this->needs('database_read');

                return Reply::json((new Migrations($project))->all());
            case 'GET /database/openapi':
                $this->needs('database_read');
                $exposed = $project->setting('api.schemas', ['public', 'storage']);
                $schema = (string) $this->request->param('schema') ?: $exposed[0];
                if (! in_array($schema, $exposed, true)) {
                    throw new Fail(400, 'invalid_schema', 'Only these schemas are open to the API: '.implode(', ', $exposed));
                }

                return Reply::json((new Describe($project))->openApi($schema, Caller::service()));
            case 'GET /database/context':
                $this->needs('database_read');

                return Reply::json((new Tables($project->catalog()))->context());
            case 'GET /storage/buckets':
                $this->needs('projects_read');

                return Reply::json($this->ask($project, 'storage', 'GET', '/buckets'));
            case 'POST /database/migrations':
                $this->needs('database_write');
                $sql = $this->body['query'] ?? null;
                if (! is_string($sql) || trim($sql) === '' || ! is_string($this->body['name'] ?? '')) {
                    throw new Fail(400, 'invalid_request', 'query is required, and name must be text');
                }
                $this->named = ['token.sql', ['sql' => mb_substr($sql, 0, 20_000)]];
                (new Migrations($project))->apply($sql, (string) ($this->body['name'] ?? ''));

                return Reply::json(new \stdClass, 201);
            case 'POST /cli/login-role':
                $this->needs(($this->body['read_only'] ?? false) === true ? 'database_read' : 'database_write');
                throw new Fail(501, 'not_implemented', 'A database on shared hosting has no address that the command line can reach. Send migrations through the management API or the MCP server, or paste them into the SQL editor.');
            case 'GET /config/database/pooler':
            case 'GET /branches':
                $this->needs('projects_read');

                return Reply::json([]);
            case 'POST /network-bans/retrieve':
                $this->needs('projects_read');

                return Reply::json(['banned_ipv4_addresses' => []], 201);
            case 'GET /postgrest':
            case 'PATCH /postgrest':
                $this->needs($method === 'GET' ? 'projects_read' : 'settings_write');
                foreach (['db_pool', 'db_pool_acquisition_timeout', 'db_pool_max_lifetime', 'db_pool_max_idletime'] as $pool) {
                    if (isset($this->body[$pool])) {
                        throw new Fail(400, 'invalid_setting', "This edition keeps no pool of connections: leave out {$pool}.");
                    }
                }
                $now = $this->ask($project, 'projects', $method, '/config/postgrest', $this->body);

                return Reply::json(['db_schema' => str_replace(' ', '', $now['db_schema']), 'max_rows' => $now['max_rows'], 'db_extra_search_path' => str_replace(' ', '', $now['db_extra_search_path']), 'db_pool' => null, 'db_pool_acquisition_timeout' => null, 'db_pool_max_lifetime' => null, 'db_pool_max_idletime' => null]);
            case 'GET /config/storage':
            case 'PATCH /config/storage':
                $this->needs($method === 'GET' ? 'projects_read' : 'settings_write');
                $wanted = array_keys(array_filter((array) ($this->body['features'] ?? []), fn ($feature, $name) => ! in_array($name, ['imageTransformation', 's3Protocol'], true) && ($feature['enabled'] ?? false) === true, ARRAY_FILTER_USE_BOTH));
                if ($wanted !== []) {
                    throw new Fail(400, 'invalid_setting', 'Not in this edition yet: '.implode(', ', $wanted).'. Nothing was saved.');
                }

                return Reply::json($this->ask($project, 'projects', $method, '/config/storage', $this->body));
            case 'GET /config/auth':
            case 'PATCH /config/auth':
                // Mail accounts are in here, so seeing the project is not enough
                $this->needs('settings_write');
                $long = 'security_update_password_require_reauthentication';
                $names = fn (string $name) => $name === $long ? 'PASSWORD_REQUIRE_REAUTHENTICATION' : strtoupper($name);
                $now = $this->ask($project, 'auth', $method, '/config', array_combine(array_map($names, array_keys($this->body)), $this->body));
                $shown = [];
                foreach ($now as $name => $value) {
                    $shown[$name === 'PASSWORD_REQUIRE_REAUTHENTICATION' ? $long : strtolower($name)] = $value === '' || preg_match('/_(SECRETS?|PASS|AUTH_TOKEN|ACCESS_KEY|API_KEY)$/', $name) ? null : ($name === 'SMTP_PORT' ? (string) $value : $value);
                }

                return Reply::json($shown);
            case 'GET /health':
                $this->needs('projects_read');
                $services = array_filter(explode(',', (string) $this->request->param('services'))) ?: ['auth', 'rest', 'realtime', 'storage', 'db'];

                return Reply::json(array_map(fn ($name) => ['name' => $name, 'healthy' => true, 'status' => 'ACTIVE_HEALTHY'], array_values($services)));
            case 'GET /billing/addons':
                $this->needs('projects_read');

                return Reply::json(['selected_addons' => [], 'available_addons' => []]);
            case 'GET /custom-hostname':
                $this->needs('projects_read');
                throw new Fail(404, 'not_found', 'Domains are added in your host\'s control panel');
            case 'GET /config/database/postgres':
            case 'GET /ssl-enforcement':
            case 'GET /network-restrictions':
                $this->needs('projects_read');
                throw new Fail(404, 'not_found', 'Your host sets this, not Socket');
        }

        return null;
    }

    private function query(Project $project, bool $looks): Reply
    {
        $sql = $this->body['query'] ?? null;
        if (! is_string($sql) || trim($sql) === '') {
            throw new Fail(400, 'invalid_request', 'query is required');
        }
        if (($this->body['parameters'] ?? []) !== []) {
            throw new Fail(400, 'invalid_request', 'Write the values into the query. This edition takes no parameters here.');
        }
        $this->named = $looks || Audit::reads($sql) ? [] : ['token.sql', ['sql' => mb_substr($sql, 0, 20_000)]];
        $reply = (new Query($project, $this->grant->who($looks ? Who::READ_ONLY : Who::DEVELOPER)))->run($sql);
        if ($reply->status === 200) {
            $reply->status = 201;
        }

        return $reply;
    }

    /** Asks the code behind the dashboard's pages. What it refuses, it says itself. */
    private function ask(Project $project, string $area, string $method, string $path, array $body = []): array
    {
        $write = $method !== 'GET';
        $reply = (new ProjectApi($project, $this->grant->who($write ? Who::ADMINISTRATOR : Who::DEVELOPER)))->handle($area, $path, new Request($method, $path, $this->request->query, [], $write ? json_encode((object) $body) : ''));
        $answer = json_decode((string) $reply->body, true) ?? [];
        if ($reply->status >= 400) {
            throw new Fail($reply->status, 'refused', $answer['message'] ?? 'It did not work');
        }

        return $answer;
    }

    // ------------------------------------------------------------------ keys

    private function keys(string $method, string $path, Project $project): ?Reply
    {
        $this->needs($method === 'GET' ? 'projects_read' : 'api_keys_write');
        $secrets = $this->grant->allows('api_keys_read');
        $shown = function (array $key) use ($secrets) {
            unset($key['hash']);

            return $secrets || $key['type'] !== 'secret' ? $key : ['api_key' => null] + $key;
        };
        if ($path === '/api-keys/legacy') {
            return $method === 'GET' ? Reply::json(['enabled' => true]) : throw new Fail(501, 'not_implemented', 'The first keys cannot be turned off in this edition yet');
        }
        if ($path === '/api-keys' && $method === 'POST') {
            $role = $this->body['secret_jwt_template']['role'] ?? 'service_role';
            if ($role !== 'service_role') {
                throw new Fail(400, 'invalid_role', 'A secret key on Socket acts as service_role only.');
            }
            $made = $this->ask($project, 'v1', 'POST', '/api-keys', $this->body);

            // Whoever makes a key sees it once, whole, as in the dashboard
            return Reply::json($made, 201);
        }
        $all = $this->ask($project, 'v1', 'GET', '/api-keys');
        // The keys that pass every policy, and that there are any, are only for a token that may read them
        $all = $secrets ? $all : array_values(array_filter($all, fn ($key) => $key['type'] !== 'secret' && $key['name'] !== 'service_role'));
        if ($path === '/api-keys') {
            return $method === 'GET' ? Reply::json(array_map($shown, $all)) : null;
        }
        $id = substr($path, 10);
        $key = array_values(array_filter($all, fn ($key) => $key['id'] === $id && $key['type'] !== 'legacy'))[0] ?? throw new Fail(404, 'not_found', 'There is no such key in this project.');
        if ($method === 'DELETE') {
            $this->ask($project, 'v1', 'DELETE', "/api-keys/{$id}");
        } elseif ($method === 'PATCH') {
            $key = $this->ask($project, 'v1', 'PATCH', "/api-keys/{$id}", $this->body);
        }

        return in_array($method, ['GET', 'DELETE', 'PATCH'], true) ? Reply::json($shown($key)) : null;
    }

    // ------------------------------------------------------------------ functions

    /**
     * A function runs with the project's service key. So whatever changes a function or shows its code
     * asks for a token that may read that key: such a token gains nothing here.
     */
    private function functions(string $method, string $path, Project $project): ?Reply
    {
        $store = new Store($project);
        $open = $method === 'GET' && ! str_ends_with($path, '/body');
        $this->needs($open ? 'projects_read' : 'api_keys_read');
        if ($path === '/secrets') {
            return match ($method) {
                'GET' => Reply::json(array_map(fn ($row) => ['name' => $row['name'], 'value' => '', 'updated_at' => $row['updated_at']], $store->secrets())),
                'POST' => $store->setSecrets($this->body) !== null ? Reply::json(new \stdClass, 201) : null,
                'DELETE' => $store->deleteSecrets($this->body) !== null ? Reply::json(new \stdClass) : null,
                default => null,
            };
        }
        $bundle = 'Socket runs a function from its files and takes no bundle. Use: supabase functions deploy --use-api';
        $missing = fn (string $slug) => new Fail(404, 'not_found', "There is no function \"{$slug}\"");
        if ($path === '/functions') {
            return match ($method) {
                'GET' => Reply::json(array_map(self::showFunction(...), $store->all())),
                'POST' => throw new Fail(400, 'invalid_request', $bundle),
                // The second half of deploying several: each is there already, with its settings
                'PUT' => Reply::json(['functions' => array_map(fn ($item) => self::showFunction($store->update((string) ($item['slug'] ?? ''), array_intersect_key($item, ['name' => 1, 'verify_jwt' => 1])) ?? throw $missing((string) ($item['slug'] ?? ''))), array_slice(array_values(array_filter($this->body, fn ($one) => is_array($one))), 0, 200))]),
                default => null,
            };
        }
        if ($path === '/functions/deploy' && $method === 'POST') {
            return $this->deploy($project, $store);
        }
        if (! preg_match('#^/functions/([A-Za-z0-9_-]+)(/body)?$#D', $path, $m)) {
            return null;
        }
        $slug = $m[1];
        $one = $store->get($slug) ?? throw $missing($slug);
        if (isset($m[2])) {
            return $method === 'GET' ? self::download($one) : null;
        }
        if ($method === 'PATCH') {
            $set = array_intersect_key($this->body, ['name' => 1, 'verify_jwt' => 1]);
            if ($set === []) {
                throw new Fail(400, 'invalid_request', $bundle);
            }

            return Reply::json(self::showFunction($store->update($slug, $set)));
        }
        if ($method === 'DELETE') {
            $store->delete($slug);

            return Reply::json(new \stdClass);
        }

        return $method === 'GET' ? Reply::json(self::showFunction($one)) : null;
    }

    private static function showFunction(array $one): array
    {
        $map = null;
        foreach (array_keys((array) ($one['files'] ?? [])) as $file) {
            $map ??= in_array(basename((string) $file), ['deno.json', 'deno.jsonc', 'import_map.json'], true) ? (string) $file : null;
        }

        return ['id' => $one['id'], 'slug' => $one['slug'], 'name' => $one['name'], 'status' => 'ACTIVE', 'version' => $one['version'], 'created_at' => strtotime($one['created_at']) * 1000, 'updated_at' => strtotime($one['updated_at']) * 1000,
            'verify_jwt' => $one['verify_jwt'], 'entrypoint_path' => $one['entrypoint'], 'import_map' => $map !== null] + ($map === null ? [] : ['import_map_path' => $map]);
    }

    /** From the folder that the command line was started in, on Windows with backslashes */
    private static function clean(string $path): string
    {
        return ltrim(preg_replace('#^(\./)+#', '', str_replace('\\', '/', preg_replace('#^file://#', '', $path))), '/');
    }

    /** One part `metadata` and one part `file` for each file */
    private function deploy(Project $project, Store $store): Reply
    {
        [$kind, $options] = $this->request->contentType();
        if ($kind !== 'multipart/form-data') {
            throw new Fail(400, 'invalid_request', 'Send the function as files. With the Supabase command line: supabase functions deploy --use-api');
        }
        if ($this->request->form !== null) {
            throw new Fail(400, 'invalid_request', 'PHP on this server reads forms before Socket can, and loses the files\' folders. Set post_max_size to 1 for the folder that Socket is in, or save the function in the dashboard.');
        }
        if ((int) $this->request->header('content-length') > 6_291_456) {
            throw new Fail(413, 'too_large', 'The files are larger than 4 MB together');
        }
        $folder = $project->path('storage/tmp');
        @mkdir($folder, 0700, true);
        $form = Multipart::read($this->request->stream(), $options['boundary'] ?? '', $folder, 1_048_576);
        $files = [];
        $about = $form['fields']['metadata'] ?? null;
        foreach ($form['files'] as $file) {
            $text = $file['error'] === 0 ? (string) file_get_contents($file['path']) : '';
            @unlink($file['path']);
            if ($file['error'] !== 0 || ! mb_check_encoding($text, 'UTF-8')) {
                throw new Fail(400, 'invalid_request', "\"{$file['name']}\" is too large or not a text file. Functions hold text files only.");
            }
            if ($file['name'] === 'metadata' || $file['name'] === 'blob') {
                $about ??= $text;
            } else {
                $files[self::clean($file['name'])] = $text;
            }
        }
        $about = json_decode($about ?? '{}', true) ?? throw new Fail(400, 'invalid_request', 'The part "metadata" is not JSON');
        $entry = self::clean(is_string($about['entrypoint_path'] ?? null) ? $about['entrypoint_path'] : 'index.ts');
        $map = is_string($about['import_map_path'] ?? null) && $about['import_map_path'] !== '' ? self::clean($about['import_map_path']) : null;
        $beside = str_contains($entry, '/') ? dirname($entry).'/' : '';
        if ($map !== null && ! str_ends_with($map, 'deno.json') && ! str_ends_with($map, 'deno.jsonc') && ! isset($files[$beside.'deno.json'])) {
            if (! isset($files[$map])) {
                throw new Fail(400, 'invalid_request', "The import map \"{$map}\" is not among the files");
            }
            $files[$beside.'deno.json'] = json_encode(['importMap' => self::between($beside, $map)], JSON_UNESCAPED_SLASHES);
        }
        $slug = $this->request->param('slug') ?? $about['name'] ?? '';
        $input = ['name' => $about['name'] ?? null, 'entrypoint' => $entry, 'files' => $files] + (is_bool($about['verify_jwt'] ?? null) ? ['verify_jwt' => $about['verify_jwt']] : []);

        return Reply::json(self::showFunction((is_string($slug) ? $store->update($slug, $input) : null) ?? $store->create(['slug' => $slug] + $input)), 201);
    }

    /** From a folder to a file, such as ../import_map.json */
    private static function between(string $folder, string $file): string
    {
        $from = array_values(array_filter(explode('/', $folder)));
        $to = explode('/', $file);
        while ($from !== [] && count($to) > 1 && $from[0] === $to[0]) {
            array_shift($from);
            array_shift($to);
        }

        return ($from === [] ? './' : str_repeat('../', count($from))).implode('/', $to);
    }

    /** The files in the parts that `supabase functions download` reads. Their names need no quoting, see Store. */
    private static function download(array $one): Reply
    {
        $line = 'socket-'.bin2hex(random_bytes(16));
        $part = fn (string $head, string $type, string $text) => "--{$line}\r\nContent-Disposition: form-data; {$head}\r\nContent-Type: {$type}\r\n\r\n{$text}\r\n";
        $all = $part('name="metadata"', 'application/json', json_encode(['entrypoint_path' => $one['entrypoint']], JSON_UNESCAPED_SLASHES));
        foreach ((array) $one['files'] as $name => $text) {
            $all .= $part("name=\"file\"; filename=\"{$name}\"", 'text/plain; charset=utf-8', $text);
        }

        return new Reply(200, "{$all}--{$line}--\r\n", ['content-type' => "multipart/form-data; boundary={$line}"]);
    }
}
