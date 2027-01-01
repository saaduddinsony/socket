<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Backup\Backups;
use Socket\Core\Contract\Bundle;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Functions\Runner as FunctionRunner;
use Socket\Core\Functions\Store;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Schema\Dump;
use Socket\Core\Schema\Migrations;
use Socket\Core\Schema\TypeScript;
use Socket\Core\Server;
use Socket\Core\Sql\SqlError;
use Socket\Core\Storage\Away;
use Socket\Core\Storage\S3;
use Socket\Core\Stripe\Stripe;
use Socket\Core\Support\Json;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * What the pages of one project ask for. The dashboard is Socket's own, built as plain files. It
 * asks the same questions here that it asks a full install.
 */
final class ProjectApi
{
    private Own $own;

    private Request $request;

    /** @var array<string,mixed> */
    private array $body = [];

    public function __construct(private Project $project, private Who $who, private string $organization = 'default-org')
    {
        $this->own = new Own($project);
    }

    /** @param string $area the part before the project's ref, such as "projects" or "storage" @param string $path what comes after it */
    public function handle(string $area, string $path, Request $request): Reply
    {
        $this->request = $request;
        $method = $request->method;
        if ($method !== 'GET' && $method !== 'HEAD') {
            $body = json_decode($request->body() === '' ? '{}' : $request->body(), true, 512, JSON_BIGINT_AS_STRING);
            $this->body = is_array($body) ? $body : [];
        }
        $this->guard($area, $method, $path);
        try {
            $reply = match ($area) {
                'projects' => $this->projects($method, $path),
                'pg-meta' => $this->database($method, $path),
                'auth' => $this->auth($method, $path),
                'storage' => $this->storage($method, $path),
                'functions' => $this->functions($method, $path),
                'database' => preg_match('#^/backups(/.*)?$#', $path, $m) ? (new Backups($this->project))->answer($method, $m[1] ?? '', $this->body, $this->who->atLeast(Who::ADMINISTRATOR), $request) : null,
                'props' => $path === '/api' ? Reply::json($this->props()) : Reply::json(['project' => $this->describe()]),
                'v1' => $this->management($method, $path),
                default => null,
            };
        } catch (Fail $fail) {
            return self::failed($fail->getMessage(), $fail->status, $fail->errorCode);
        } catch (SqlError|DbError $error) {
            return self::failed($error->getMessage(), 400, $error->sqlstate);
        }

        return $reply ?? self::failed('This page asks for something that this edition does not have yet', 404, 'not_found');
    }

    public static function failed(string $message, int $status, string $code = ''): Reply
    {
        return Reply::json(['message' => $message, 'formattedError' => $message, 'error' => ['message' => $message, 'code' => $code]], $status);
    }

    /** Somebody who may only look can look, and nothing else. The keys that pass every rule are not shown to them. */
    private function guard(string $area, string $method, string $path): void
    {
        if ($this->who->atLeast(Who::DEVELOPER) || $method === 'GET' || $method === 'HEAD') {
            return;
        }
        // Names of files are shown to everyone on the team, the files themselves are not
        $reads = $area === 'storage' && preg_match('#/objects/(list|public-url)$#', $path);
        if (! $reads) {
            throw new Fail(403, 'forbidden', 'Your role in this project is read-only');
        }
    }

    private function admin(): void
    {
        if (! $this->who->atLeast(Who::ADMINISTRATOR)) {
            throw new Fail(403, 'forbidden', 'Only owners and administrators change this');
        }
    }

    /** One of the project's own APIs, asked as the owner */
    private function ask(string $method, string $path, mixed $body = null, array $headers = [], string $query = ''): Reply
    {
        $headers += ['apikey' => $this->project->config['service_key'], 'authorization' => 'Bearer '.$this->project->config['service_key'], 'content-type' => 'application/json'];

        return (new Server($this->project))->handle(new Request($method, $path, $query, $headers, $body === null ? '' : (is_string($body) ? $body : json_encode($body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)), $this->request->ip));
    }

    /** GraphQL from the dashboard, as the role that is chosen there, or as the owner */
    private function graphql(): Reply
    {
        $token = preg_match('/^bearer\s+(\S+)$/i', $this->request->header('x-graphql-authorization'), $m) ? $m[1] : '';
        $caller = $token === '' ? Caller::service() : (new Access($this->project))->user($token, $this->request);

        return (new GraphQl($this->project))->ask($caller, json_encode($this->body, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES));
    }

    /** Hands an answer of the project's API on, in the words the pages understand */
    private function pass(Reply $reply): Reply
    {
        if ($reply->status < 400) {
            return $reply;
        }
        $body = json_decode($reply->text(), true);

        return self::failed((string) ($body['message'] ?? $body['msg'] ?? $body['error_description'] ?? 'It did not work'), 400);
    }

    private function saveSettings(string $part, array $values): void
    {
        $settings = $this->project->settings;
        $settings[$part] = $values + ($settings[$part] ?? []);
        $this->project->settings = $settings;
        $this->project->host->saveSettings($this->project, $settings);
    }

    // ------------------------------------------------------------------ the project itself

    private function host(): string
    {
        return preg_replace('#^https?://#', '', $this->project->url());
    }

    public function describe(): array
    {
        $config = $this->project->config;
        $keys = $this->who->atLeast(Who::DEVELOPER);

        return [
            'id' => $config['id'] ?? 1, 'ref' => $config['ref'], 'name' => $config['name'], 'organization_id' => 1, 'cloud_provider' => 'localhost', 'status' => 'ACTIVE_HEALTHY', 'region' => 'local', 'inserted_at' => $config['created_at'] ?? '2027-01-01T00:00:00.000Z',
            'is_branch_enabled' => true, 'connectionString' => '', 'restUrl' => $this->project->url().'/rest/v1/', 'dbVersion' => $this->project->db->version,
            'service_api_keys' => [['api_key' => $keys ? $config['service_key'] : '', 'name' => 'service_role key', 'tags' => 'service_role'], ['api_key' => $config['anon_key'], 'name' => 'anon key', 'tags' => 'anon']],
        ] + (isset($config['branch_of']) ? ['parent_project_ref' => $config['branch_of']] : []);
    }

    private function settings(): array
    {
        $about = $this->describe();

        return [
            'app_config' => ['db_schema' => 'public', 'endpoint' => $this->host(), 'storage_endpoint' => $this->host(), 'protocol' => parse_url($this->project->url(), PHP_URL_SCHEME)],
            'cloud_provider' => 'localhost', 'db_dns_name' => '-', 'db_host' => 'localhost', 'db_ip_addr_config' => 'legacy', 'db_name' => 'postgres', 'db_port' => 5432, 'db_user' => 'postgres', 'inserted_at' => $about['inserted_at'],
            'jwt_secret' => $this->who->atLeast(Who::ADMINISTRATOR) ? $this->project->config['jwt_secret'] : '', 'name' => $about['name'], 'ref' => $about['ref'], 'region' => 'local', 'service_api_keys' => $about['service_api_keys'], 'ssl_enforced' => false, 'status' => 'ACTIVE_HEALTHY',
        ];
    }

    private function props(): array
    {
        $about = $this->describe();
        $app = ['db_schema' => 'public', 'endpoint' => $this->host(), 'realtime_enabled' => true];
        $hidden = [['api_key_encrypted' => '-', 'name' => 'service_role key', 'tags' => 'service_role'], ['api_key_encrypted' => '-', 'name' => 'anon key', 'tags' => 'anon']];
        $service = ['id' => 1, 'name' => "{$about['name']} API", 'app' => ['id' => 1, 'name' => 'Auto API'], 'app_config' => $app, 'service_api_keys' => $hidden];

        return ['project' => ['api_key_supabase_encrypted' => '', 'db_host' => 'localhost', 'db_name' => 'postgres', 'db_port' => 5432, 'db_ssl' => false, 'db_user' => 'postgres', 'services' => [$service]] + $about,
            'autoApiService' => $service + ['project' => ['ref' => $about['ref']], 'protocol' => parse_url($this->project->url(), PHP_URL_SCHEME), 'endpoint' => $this->host(), 'restUrl' => $about['restUrl'], 'defaultApiKey' => $this->project->config['anon_key'], 'serviceApiKey' => $about['service_api_keys'][0]['api_key']]];
    }

    private function projects(string $method, string $path): ?Reply
    {
        $param = $this->request->param(...);
        if (preg_match('#^/content(?:/(.*))?$#', $path, $m)) {
            return $this->content($method, $m[1] ?? '');
        }
        if (preg_match('#^/notebooks(/.+)?$#', $path, $m)) {
            return (new Notebooks($this->project, $this->who))->answer($method, $m[1] ?? '', $this->body);
        }
        if (preg_match('#^/logs(?:/(chart))?$#', $path, $m)) {
            if (! $this->who->atLeast(Who::DEVELOPER) && (! isset($m[1]) || (string) $param('search') !== '')) {
                throw new Fail(403, 'forbidden', 'Members who may only look cannot read or search the logs');
            }
            return (new Logs($this->project))->answer(isset($m[1]), $this->request);
        }
        if (str_starts_with($path, '/analytics/endpoints/')) {
            return Reply::json(['result' => [], 'error' => null]);
        }

        return match ("{$method} {$path}") {
            'GET ' => Reply::json($this->describe()),
            'GET /settings' => Reply::json($this->settings()),
            'GET /databases' => Reply::json([['cloud_provider' => 'localhost', 'connectionString' => '', 'connection_string_read_only' => '', 'db_host' => 'localhost', 'db_name' => 'postgres', 'db_port' => 5432, 'db_user' => 'postgres', 'identifier' => $this->project->ref(), 'inserted_at' => '', 'region' => 'local', 'restUrl' => $this->project->url().'/rest/v1/', 'size' => '', 'status' => 'ACTIVE_HEALTHY']]),
            'GET /status' => Reply::json(['status' => 'ACTIVE_HEALTHY']),
            'GET /config' => Reply::json(['db_extra_search_path' => 'public'] + $this->dataApi()),
            'GET /config/postgrest' => Reply::json($this->dataApi()),
            'PATCH /config/postgrest' => $this->saveDataApi(),
            'GET /config/storage' => Reply::json($this->storageSettings()),
            'PATCH /config/storage' => $this->saveStorageSettings(),
            'GET /config/realtime' => Reply::json(['private_only' => false, 'max_concurrent_users' => 200, 'connection_pool' => null, 'suspend' => false, 'max_events_per_second' => 100, 'max_joins_per_second' => 100, 'max_channels_per_client' => 100, 'max_bytes_per_second' => 100_000, 'max_presence_events_per_second' => 100, 'max_payload_size_in_kb' => 256]),
            'GET /api/rest' => $this->ask('GET', '/rest/v1/'),
            'HEAD /api/rest' => new Reply(200),
            'POST /api/graphql' => $this->graphql(),
            'GET /billing/addons' => Reply::json(['ref' => $this->project->ref(), 'selected_addons' => [], 'available_addons' => []]),
            'GET /run-lints' => Reply::json((new Advisors($this->project))->look()),
            'GET /services' => Reply::json(['ref' => $this->project->ref(), 'ownStack' => false, 'services' => [], 'job' => null, 'outdated' => [], 'updateJob' => null]),
            'GET /copy' => Reply::json(['problem' => 'Copying a project is not part of this edition yet.', 'copy' => null]),
            'GET /daily-stats' => Reply::json(Traffic::days($this->project, $param('attribute'), $param('startDate'), $param('endDate'))),
            'GET /metrics/auth' => Reply::json(Traffic::auth($this->project, (string) $this->request->param('range'))),
            'GET /metrics/storage' => Reply::json(['buckets' => Traffic::storage($this->project)]),
            'GET /config/storage-location' => Reply::json((new Away($this->project))->status()),
            'POST /config/storage-location' => $this->moveFiles(),
            'GET /signing-keys' => $this->signing(fn (Signing $signing) => $signing->view()),
            'GET /signing-keys/newest' => $this->signing(fn (Signing $signing) => $signing->newest()),
            'POST /signing-keys' => $this->signing(fn (Signing $signing) => $signing->take((string) (is_string($this->body['action'] ?? null) ? $this->body['action'] : ''))),
            'GET /config/storage-link-key' => Reply::json($this->linkKey()),
            'POST /config/storage-link-key' => $this->newLinkKey(),
            'GET /branches/merges', 'GET /pipelines', 'GET /webhooks' => Reply::json([]),
            'GET /metrics' => Reply::json(Traffic::metrics($this->project, (string) $this->request->param('range'))),
            'GET /infra-monitoring' => Reply::json(['data' => [], 'series' => new \stdClass]),
            'GET /copies' => Reply::json(['copies' => [], 'servers' => []]),
            'GET /custom-domain' => Reply::json(['domain' => null, 'record' => null, 'mode' => 'unavailable', 'reason' => 'Add the domain in your host\'s control panel and point it at the folder that Socket is in.', 'forward' => ['path' => '']]),
            'GET /integrations/cloudflare' => $this->cloudflare(fn (Cloudflare $cloudflare) => $cloudflare->view()),
            'POST /integrations/cloudflare' => $this->cloudflare(fn (Cloudflare $cloudflare) => ($this->body['action'] ?? '') === 'purge' ? $cloudflare->purge() : $cloudflare->connect($this->body['zone'] ?? null, $this->body['token'] ?? null)),
            'DELETE /integrations/cloudflare' => $this->cloudflare(fn (Cloudflare $cloudflare) => $cloudflare->forget()),
            'GET /integrations/stripe' => $this->stripe(fn (Stripe $stripe) => null),
            'POST /integrations/stripe' => $this->stripe(fn (Stripe $stripe) => ($this->body['action'] ?? '') === 'sync' ? $stripe->startNow() : $stripe->install($this->body['stripeSecretKey'] ?? null)),
            'DELETE /integrations/stripe' => $this->stripe(fn (Stripe $stripe) => $stripe->uninstall()),
            'GET /integrations/vercel' => $this->vercel(fn (Vercel $vercel) => $param('list') === 'projects' ? Reply::json($vercel->projects((string) $param('search'))) : null),
            'POST /integrations/vercel' => $this->vercel($this->vercelStep(...)),
            'DELETE /integrations/vercel' => $this->vercel(fn (Vercel $vercel) => $vercel->forget($param('remove') === 'true')),
            'POST /api-keys/temporary' => Reply::json(['api_key' => $this->temporaryKey((int) ($param('authorization_exp') ?? 300))]),
            default => null,
        };
    }

    private function temporaryKey(int $seconds): string
    {
        return \Socket\Core\Support\Jwt::sign(['role' => 'service_role', 'iss' => 'socket', 'iat' => time(), 'exp' => time() + min(3600, max(30, $seconds))], $this->project->config['jwt_secret'], isset($this->project->config['signing']['kid']) ? ['kid' => $this->project->config['signing']['kid']] : []);
    }

    private function dataApi(): array
    {
        return ['db_anon_role' => 'anon', 'db_extra_search_path' => implode(', ', $this->project->setting('api.search_path', ['public'])), 'db_schema' => implode(', ', $this->project->setting('api.schemas', ['public', 'storage'])),
            'jwt_secret' => $this->who->atLeast(Who::ADMINISTRATOR) ? $this->project->config['jwt_secret'] : '', 'max_rows' => (int) $this->project->setting('api.max_rows', 1000), 'role_claim_key' => '.role'];
    }

    private function saveDataApi(): Reply
    {
        $this->admin();
        $set = [];
        $names = fn (mixed $text) => array_values(array_unique(array_filter(array_map(trim(...), explode(',', (string) $text)))));
        if (isset($this->body['db_schema'])) {
            $schemas = $names($this->body['db_schema']);
            foreach ($schemas as $schema) {
                if (! in_array($schema, ['public', 'storage', 'graphql_public'], true) && ! in_array($schema, $this->project->catalog()->schemas, true)) {
                    throw new Fail(400, 'invalid_schema', "There is no schema \"{$schema}\"");
                }
                if (in_array($schema, ['auth', 'socket', 'realtime', 'cron', 'net', 'vault', 'ai'], true)) {
                    throw new Fail(400, 'invalid_schema', "The schema \"{$schema}\" belongs to Socket and stays closed");
                }
            }
            $set['schemas'] = $schemas === [] ? ['public'] : $schemas;
        }
        if (isset($this->body['max_rows'])) {
            $set['max_rows'] = min(1_000_000, max(1, (int) $this->body['max_rows']));
        }
        if (isset($this->body['db_extra_search_path'])) {
            $set['search_path'] = $names($this->body['db_extra_search_path']);
        }
        $this->saveSettings('api', $set);

        return Reply::json($this->dataApi());
    }

    private function storageSettings(): array
    {
        return ['capabilities' => ['iceberg_catalog' => false, 'list_v2' => true], 'databasePoolMode' => 'single_use', 'external' => ['upstreamTarget' => 'main'],
            'features' => ['icebergCatalog' => ['enabled' => false, 'maxCatalogs' => 0, 'maxNamespaces' => 0, 'maxTables' => 0], 'imageTransformation' => ['enabled' => extension_loaded('gd')], 's3Protocol' => ['enabled' => S3::isOn($this->project)], 'vectorBuckets' => ['enabled' => false, 'maxBuckets' => 0, 'maxIndexes' => 0]],
            'fileSizeLimit' => (int) $this->project->setting('storage.file_size_limit', 52_428_800), 'migrationVersion' => ''];
    }

    /** Files on this host, or in a bucket of an S3 service */
    private function moveFiles(): Reply
    {
        $this->admin();

        return Reply::json((new Away($this->project))->answer($this->body));
    }

    /** @param \Closure(Vercel):?Reply $do what to answer, or nothing for the state after it */
    private function vercel(\Closure $do): Reply
    {
        $this->admin();
        $vercel = new Vercel($this->project);

        return $do($vercel) ?? Reply::json($vercel->view(), headers: ['cache-control' => 'no-store']);
    }

    private function vercelStep(Vercel $vercel): ?Reply
    {
        switch ($this->body['action'] ?? null) {
            case 'teams':
                return Reply::json($vercel->teams($this->body['token'] ?? null));
            case 'connect':
                $vercel->connect($this->body['token'] ?? null, $this->body['teamId'] ?? null);

                return null;
            case 'send':
                $others = $vercel->send($this->body);
                if ($others === null) {
                    return null;
                }
                $message = 'The Vercel project already has '.implode(', ', $others).', set by someone else. Send again and choose to replace '.(count($others) === 1 ? 'it' : 'them').'.';

                return Reply::json(['message' => $message, 'error' => ['message' => $message], 'variables' => $others], 409);
            default:
                throw new Fail(400, 'refused', 'action must be teams, connect or send');
        }
    }

    private function stripe(\Closure $do): Reply
    {
        $this->admin();
        $stripe = new Stripe($this->project);
        $do($stripe);

        return Reply::json($stripe->view(), headers: ['cache-control' => 'no-store']);
    }

    private function cloudflare(\Closure $do): Reply
    {
        $this->admin();

        return Reply::json($do(new Cloudflare($this->project)));
    }

    private function signing(\Closure $do): Reply
    {
        $this->admin();

        return Reply::json($do(new Signing($this->project)), headers: ['cache-control' => 'no-store']);
    }

    private function linkKey(): array
    {
        return ['available' => true, 'createdAt' => $this->project->settings['storage']['link_key_at'] ?? null];
    }

    /** Ends every signed address at once */
    private function newLinkKey(): Reply
    {
        $this->admin();
        $this->saveSettings('storage', ['link_key' => bin2hex(random_bytes(32)), 'link_key_at' => gmdate('c')]);

        return Reply::json($this->linkKey());
    }

    /** The keys that programs use at the S3 address. The secret is shown once, when a key is made. */
    private function s3Keys(string $method, string $id): ?Reply
    {
        $show = fn (array $row) => ['id' => $row['id'], 'description' => $row['description'], 'access_key' => $row['access_key'], 'created_at' => Time::json($row['created_at'])];
        if ($method === 'GET' && $id === '') {
            return Reply::json(['data' => array_map($show, $this->own->all('storage.s3_access_keys', [], 'created_at'))]);
        }
        $this->admin();
        if ($method === 'POST' && $id === '') {
            $about = is_string($this->body['description'] ?? null) ? trim($this->body['description']) : '';
            if ($about === '' || mb_strlen($about) > 200) {
                throw new Fail(400, 'invalid_description', 'Describe the key in up to 200 letters');
            }
            if (count($this->own->all('storage.s3_access_keys')) >= 100) {
                throw new Fail(400, 'too_many', 'A project has up to 100 access keys. Delete one that nobody uses any more.');
            }
            $id = Uuid::v4();
            $secret = bin2hex(random_bytes(32));
            $this->own->insert('storage.s3_access_keys', ['id' => $id, 'description' => $about, 'access_key' => bin2hex(random_bytes(16)), 'secret_key' => Seal::close($this->project, "s3-key:{$id}", $secret)]);

            return Reply::json($show($this->own->one('storage.s3_access_keys', ['id' => $id])) + ['secret_key' => $secret], 201);
        }
        if ($method === 'DELETE' && preg_match('#^/([0-9a-f-]{36})$#D', $id, $m)) {
            return $this->own->delete('storage.s3_access_keys', ['id' => $m[1]]) === 0 ? throw new Fail(404, 'not_found', 'There is no such key') : Reply::json(new \stdClass);
        }

        return null;
    }

    private function saveStorageSettings(): Reply
    {
        $this->admin();
        if (isset($this->body['fileSizeLimit'])) {
            $limit = (int) $this->body['fileSizeLimit'];
            if ($limit < 1 || $limit > 500 * 1024 ** 3) {
                throw new Fail(400, 'invalid_limit', 'The largest file is between 1 byte and 500 GB');
            }
            $this->saveSettings('storage', ['file_size_limit' => $limit]);
        }
        if (is_bool($this->body['features']['s3Protocol']['enabled'] ?? null)) {
            $this->saveSettings('storage', ['s3' => $this->body['features']['s3Protocol']['enabled']]);
        }

        return Reply::json($this->storageSettings());
    }

    // ------------------------------------------------------------------ the database

    private function database(string $method, string $path): ?Reply
    {
        if ($method === 'POST' && $path === '/query') {
            $sql = $this->body['query'] ?? '';

            return (new Query($this->project, $this->who))->run(is_string($sql) ? $sql : '');
        }
        if ($method === 'GET' && $path === '/socket-schema') {
            return $this->schema();
        }

        return null;
    }

    /**
     * The whole schema as Postgres SQL, the way a Supabase project has it. The dashboard loads it
     * into a small Postgres in the browser, which then answers the pages' questions about tables,
     * policies and the rest. MySQL has no such catalog, and in the Postgres of a shared host the
     * roles are missing.
     */
    private function schema(): Reply
    {
        $catalog = $this->project->catalog();
        $same = $this->request->param('version') === (string) $catalog->version;

        return Reply::json(['version' => $catalog->version, 'sizes' => $this->sizes(), 'extensions' => $this->extensions(),
            'buckets' => array_map(fn ($row) => ['id' => $row['id'], 'name' => $row['name'], 'public' => (bool) $row['public']], $this->project->db->all($this->project->sql('select id, name, public from {storage.buckets}')))] + (! $same ? ['sql' => (new Dump($catalog))->everything($this->who->atLeast(Who::DEVELOPER))] : []), 200, ['cache-control' => 'private, no-store']);
    }

    /** @return list<array{name:string,version:string,comment:string,schema:?string}> what can be switched on, and what is */
    private function extensions(): array
    {
        $list = array_map(fn ($comment) => ['version' => '1.0', 'comment' => $comment], Catalog::STAND_INS);
        $list['pgmq']['version'] = '1.5.1';
        if ($this->project->db->mysql) {
            $list += array_map(fn ($comment) => ['version' => '1.0', 'comment' => $comment], ['pgcrypto' => 'Cryptographic functions', 'citext' => 'Text that does not tell big letters from small ones']);
        } else {
            foreach ($this->project->db->all("select e.name, e.default_version as version, coalesce(e.comment, '') as comment from pg_available_extensions as e where e.name <> 'plpgsql'
                and (e.installed_version is not null or exists (select 1 from pg_available_extension_versions as v where v.name = e.name and v.trusted))") as $row) {
                $list[$row['name']] = ['version' => $row['version'], 'comment' => $row['comment']];
            }
        }
        // Always there: the address answers without the extension being made
        $list['pg_graphql'] = ['version' => '1.5.11', 'comment' => 'GraphQL for the tables of the project, done by Socket'];
        ksort($list);
        $on = $this->project->catalog()->extensions + ['pg_graphql' => ['schema' => 'graphql']];

        return array_map(fn ($name, $item) => ['name' => $name, 'schema' => isset($on[$name]) ? ($on[$name]['schema'] ?? 'extensions') : null] + $item, array_keys($list), $list);
    }

    /** About how many rows and bytes each table has, as the database remembers it */
    private function sizes(): object
    {
        if (! $this->project->db->mysql) {
            $rows = $this->project->db->all("select n.nspname || '.' || c.relname as n, pg_total_relation_size(c.oid)::bigint as d, greatest(c.reltuples, 0)::bigint as r from pg_class as c join pg_namespace as n on n.oid = c.relnamespace where c.relkind in ('r', 'p', 'm') and n.nspname !~ '^(pg_|information_schema$)'");

            return (object) array_map(fn ($row) => [(int) $row['d'], (int) $row['r']], array_column($rows, null, 'n'));
        }
        $by = [];
        foreach ($this->project->db->all('select table_name as n, table_rows as r, data_length as d, index_length as i from information_schema.tables where table_schema = database()') as $row) {
            $by[$row['n']] = [(int) $row['d'] + (int) $row['i'], (int) $row['r']];
        }
        $sizes = [];
        foreach ($this->project->catalog()->tables as $name => $table) {
            if (isset($by[$table['phys']])) {
                $sizes[$name] = $by[$table['phys']];
            }
        }

        return (object) $sizes;
    }

    // ------------------------------------------------------------------ saved queries

    private function content(string $method, string $path): ?Reply
    {
        $param = $this->request->param(...);
        $whose = new Content($this->project);
        $read = fn (array $filter) => array_values(array_filter($this->own->all('socket.content', $filter), fn ($row) => $whose->mayRead($row, $this->who)));
        $ids = array_values(array_filter(array_map(Uuid::normal(...), explode(',', (string) $param('ids')))));
        if ($path === '' && $method === 'PUT') {
            return Reply::json($this->saveContent());
        }
        if ($path === '' && $method === 'DELETE') {
            $ids = $ids === [] ? [] : array_column($read(['id' => $ids]), 'id');
            if ($ids !== []) {
                $this->own->delete('socket.content', ['id' => $ids]);
            }

            return Reply::json(array_map(fn ($id) => ['id' => $id], $ids));
        }
        if ($path === '' && $method === 'GET') {
            [$rows, $cursor] = $this->contents(['type' => $param('type') ?? 'sql', 'visibility' => $param('visibility'), 'name' => $param('name'), 'favorite' => $param('favorite')]);

            return Reply::json(['data' => $rows, 'cursor' => $cursor]);
        }
        // Every project of this edition has had its own saved queries from the start, so none waits for one
        if ($path === 'unassigned') {
            return Reply::json($method === 'POST' ? ['moved' => 0] : ['data' => []]);
        }
        if ($path === 'count' && $method === 'GET') {
            $rows = $read(['type' => $param('type') ?? 'sql']);
            if ($param('name') !== null) {
                return Reply::json(['count' => count(array_filter($rows, fn ($row) => stripos($row['name'], $param('name')) !== false))]);
            }

            return Reply::json(['shared' => count(array_filter($rows, fn ($row) => $row['visibility'] === 'project')), 'favorites' => count(array_filter($rows, fn ($row) => (bool) $row['favorite'])), 'private' => count(array_filter($rows, fn ($row) => $row['visibility'] === 'user'))]);
        }
        if (preg_match('#^item/([^/]+)$#', $path, $m) && $method === 'GET') {
            if (! $this->who->atLeast(Who::DEVELOPER)) {
                throw new Fail(403, 'forbidden', 'Members who may only look see the names of saved queries, not their SQL');
            }
            $row = Uuid::normal($m[1]) === null ? null : $read(['id' => $m[1]])[0] ?? null;

            return $row === null ? Reply::json(['message' => 'Content not found.'], 404) : Reply::json($this->showContent($row, true));
        }
        if ($path === 'folders') {
            if ($method === 'POST') {
                $name = trim((string) ($this->body['name'] ?? ''));
                if ($name === '') {
                    throw new Fail(400, 'invalid_name', 'A folder has a name');
                }
                $id = Uuid::v4();
                $this->own->insert('socket.content_folders', ['id' => $id, 'name' => mb_substr($name, 0, 255)]);

                return Reply::json($this->showFolder(['id' => $id, 'name' => $name]), 201);
            }
            if ($method === 'DELETE') {
                if ($ids !== []) {
                    // Folders are everybody's. Only what is the person's own goes along. All else stays, outside of a folder.
                    $mine = array_column(array_filter($read(['folder_id' => $ids]), fn ($row) => $row['owner'] === Content::owner($this->who)), 'id');
                    $mine === [] || $this->own->delete('socket.content', ['id' => $mine]);
                    $this->own->update('socket.content', ['folder_id' => $ids], ['folder_id' => null]);
                    $this->own->delete('socket.content_folders', ['id' => $ids]);
                }

                return Reply::json(new \stdClass);
            }
            [$rows, $cursor] = $this->contents(['type' => 'sql', 'folder' => null, 'name' => $param('name'), 'visibility' => $param('visibility')]);

            return Reply::json(['data' => ['folders' => $param('visibility') === 'project' ? [] : array_map($this->showFolder(...), $this->own->all('socket.content_folders', [], 'name')), 'contents' => $rows], 'cursor' => $cursor]);
        }
        if (preg_match('#^folders/([^/]+)$#', $path, $m)) {
            if ($method === 'PATCH') {
                $this->own->update('socket.content_folders', ['id' => $m[1]], ['name' => mb_substr((string) ($this->body['name'] ?? ''), 0, 255)]);

                return Reply::json(new \stdClass);
            }
            [$rows, $cursor] = $this->contents(['type' => 'sql', 'folder' => $m[1], 'name' => $param('name')]);

            return Reply::json(['data' => ['folders' => [], 'contents' => $rows], 'cursor' => $cursor]);
        }

        return null;
    }

    private function showFolder(array $row): array
    {
        return ['id' => $row['id'], 'name' => $row['name'], 'owner_id' => 1, 'parent_id' => null, 'project_id' => 1];
    }

    private function showContent(array $row, bool $whole): array
    {
        $person = ['id' => 1, 'username' => (new Content($this->project))->name($row)];

        return ['id' => $row['id'], 'inserted_at' => Time::zulu($row['inserted_at']), 'updated_at' => Time::zulu($row['updated_at']), 'type' => $row['type'], 'name' => $row['name'], 'description' => $row['description'] ?? '', 'favorite' => (bool) $row['favorite'],
            'visibility' => $row['visibility'], 'project_id' => 1, 'folder_id' => $row['folder_id'], 'owner_id' => 1, 'owner' => $person, 'updated_by' => $person] + ($whole ? ['content' => Json::decode($row['content'])] : []);
    }

    /** @return array{0:list<array>,1:?string} */
    private function contents(array $filter): array
    {
        $rows = $this->own->all('socket.content', array_filter(['type' => $filter['type'], 'visibility' => $filter['visibility'] ?? null], fn ($value) => $value !== null));
        $whose = new Content($this->project);
        $rows = array_filter($rows, fn ($row) => $whose->mayRead($row, $this->who) && (! array_key_exists('folder', $filter) || ($filter['name'] ?? null) !== null || $row['folder_id'] === $filter['folder']) && (($filter['name'] ?? null) === null || stripos($row['name'], $filter['name']) !== false)
            && (($filter['favorite'] ?? null) !== 'true' || (bool) $row['favorite']));
        $by = $this->request->param('sort_by') === 'name' ? 'name' : 'inserted_at';
        usort($rows, fn ($a, $b) => strnatcasecmp($a[$by], $b[$by]) ?: strcmp($a['id'], $b['id']));
        if (($this->request->param('sort_order') ?? ($by === 'name' ? 'asc' : 'desc')) === 'desc') {
            $rows = array_reverse($rows);
        }
        $after = $this->request->param('cursor');
        if ($after !== null) {
            $at = array_search($after, array_column($rows, 'id'), true);
            $rows = $at === false ? $rows : array_slice($rows, $at + 1);
        }
        $limit = min(500, max(1, (int) ($this->request->param('limit') ?? 100)));
        $page = array_slice($rows, 0, $limit);

        return [array_map(fn ($row) => $this->showContent($row, $this->who->atLeast(Who::DEVELOPER)), $page), count($rows) > $limit ? end($page)['id'] : null];
    }

    private function saveContent(): array
    {
        $id = Uuid::normal((string) ($this->body['id'] ?? '')) ?? throw new Fail(400, 'invalid_id', 'What is saved has an id');
        $content = json_decode($this->request->body());
        $set = ['updated_at' => Time::now()];
        foreach (['name', 'description', 'visibility', 'folder_id'] as $field) {
            if (array_key_exists($field, $this->body)) {
                $set[$field] = $this->body[$field] === null ? null : mb_substr((string) $this->body[$field], 0, $field === 'description' ? 5000 : 255);
            }
        }
        if (isset($this->body['favorite'])) {
            $set['favorite'] = $this->body['favorite'] === true;
        }
        if (isset($content->content)) {
            $set['content'] = Json::encode($content->content);
        }
        $row = $this->own->one('socket.content', ['id' => $id]);
        if ($row !== null) {
            $whose = new Content($this->project);
            if (! $whose->mayRead($row, $this->who)) {
                throw new Fail(404, 'not_found', 'Content not found.');
            }
            if (($set['visibility'] ?? 'project') !== 'project' && ! $whose->isTheirs($row, $this->who)) {
                throw new Fail(403, 'forbidden', 'Only who saved it can make it private');
            }
            $this->own->update('socket.content', ['id' => $id], $set);
        } else {
            $this->own->insert('socket.content', ['id' => $id, 'type' => (string) ($this->body['type'] ?? 'sql'), 'owner' => Content::owner($this->who)] + $set + ['name' => 'Untitled', 'content' => '{}']);
        }

        return $this->showContent($this->own->one('socket.content', ['id' => $id]), true);
    }

    // ------------------------------------------------------------------ sign-in

    private function auth(string $method, string $path): ?Reply
    {
        if ($path === '/config' && $method === 'GET') {
            return Reply::json((new AuthSettings($this->project))->all());
        }
        if ($path === '/config' && $method === 'PATCH' || $path === '/config/hooks' && $method === 'PATCH') {
            $this->admin();
            $this->saveSettings('auth', (new AuthSettings($this->project))->check($this->body));

            return Reply::json((new AuthSettings($this->project))->all());
        }
        if ($path === '/version') {
            return Reply::json(['version' => \Socket\Core\Contract\Api::VERSION]);
        }
        if ($path === '/audit-log' && $method === 'GET') {
            return Reply::json(SignInLog::page($this->project, fn (string $name) => $this->request->param($name)));
        }
        if ($path === '/users' && $method === 'POST') {
            return $this->pass($this->ask('POST', '/auth/v1/admin/users', $this->request->body()));
        }
        if (preg_match('#^/users/([^/]+)$#', $path, $m)) {
            return $method === 'DELETE' ? $this->pass($this->ask('DELETE', "/auth/v1/admin/users/{$m[1]}")) : ($method === 'PATCH' ? $this->pass($this->ask('PUT', "/auth/v1/admin/users/{$m[1]}", ['ban_duration' => $this->body['ban_duration'] ?? 'none'])) : null);
        }
        if (preg_match('#^/users/([^/]+)/factors$#', $path, $m) && $method === 'DELETE') {
            foreach (json_decode($this->ask('GET', "/auth/v1/admin/users/{$m[1]}/factors")->text(), true) ?: [] as $factor) {
                $this->ask('DELETE', "/auth/v1/admin/users/{$m[1]}/factors/{$factor['id']}");
            }

            return Reply::json(['data' => null, 'error' => null]);
        }
        if ($method === 'POST' && in_array($path, ['/invite', '/magiclink', '/otp', '/recover'], true)) {
            $body = array_filter(['email' => $this->body['email'] ?? null, 'phone' => $this->body['phone'] ?? null]) + ($path === '/otp' ? ['create_user' => false] : []);

            return $this->pass($this->ask('POST', "/auth/v1{$path}", $body));
        }
        if (preg_match('#^/sso-providers(?:/([^/]+))?$#', $path, $m)) {
            return $this->companies($method, $m[1] ?? null);
        }

        return null;
    }

    /** The identity providers of companies, as the page "Company SSO" shows them */
    private function companies(string $method, ?string $id): Reply
    {
        $show = fn (array $row) => ['id' => $row['id'], 'domains' => array_column($row['domains'] ?? [], 'domain'), 'entityId' => $row['saml']['entity_id'] ?? '', 'metadataUrl' => $row['saml']['metadata_url'] ?? null, 'createdAt' => $row['created_at']];
        $at = '/auth/v1/admin/sso/providers'.($id === null ? '' : "/{$id}");
        if ($method === 'POST' && $id === null) {
            [$url, $xml] = [trim((string) ($this->body['metadataUrl'] ?? '')), trim((string) ($this->body['metadataXml'] ?? ''))];
            if (($url === '') === ($xml === '')) {
                return self::failed('Give the metadata address of the identity provider, or its metadata file', 400);
            }
            $domains = is_array($this->body['domains'] ?? null) ? $this->body['domains'] : preg_split('/[\s,]+/', (string) ($this->body['domains'] ?? ''), -1, PREG_SPLIT_NO_EMPTY);
            $made = $this->ask('POST', $at, ['type' => 'saml', 'domains' => $domains] + ($url === '' ? ['metadata_xml' => $xml] : ['metadata_url' => $url]));

            return $made->status < 400 ? Reply::json($show(json_decode($made->text(), true)), 201) : $this->pass($made);
        }
        $said = $this->ask($method, $at);
        if ($said->status >= 400) {
            return $this->pass($said);
        }

        return $id === null ? Reply::json(array_map($show, json_decode($said->text(), true)['items'])) : Reply::json(['deleted' => $method === 'DELETE']);
    }

    // ------------------------------------------------------------------ files

    private function storage(string $method, string $path): ?Reply
    {
        $body = $this->body;
        $bucketBody = fn () => array_intersect_key($body, array_flip(['public', 'allowed_mime_types', 'file_size_limit']));
        if ($path === '/buckets') {
            if ($method === 'POST') {
                return $this->pass($this->ask('POST', '/storage/v1/bucket', ['id' => $body['id'] ?? '', 'name' => $body['id'] ?? ''] + $bucketBody()));
            }
            $rows = json_decode($this->ask('GET', '/storage/v1/bucket')->text(), true) ?: [];
            $search = (string) $this->request->param('search');
            $rows = array_values(array_filter($rows, fn ($row) => $search === '' || stripos($row['name'], $search) !== false));
            $by = in_array($this->request->param('sortColumn'), ['id', 'created_at', 'name'], true) ? $this->request->param('sortColumn') : 'name';
            usort($rows, fn ($a, $b) => strnatcasecmp($a[$by], $b[$by]));
            if ($this->request->param('sortOrder') === 'desc') {
                $rows = array_reverse($rows);
            }

            return Reply::json(array_slice($rows, (int) $this->request->param('offset'), (int) ($this->request->param('limit') ?: 1000)));
        }
        if ($path === '/bucket-types') {
            return Reply::json(['files' => true, 'analytics' => false, 'vectors' => false]);
        }
        if ($path === '/credentials' || str_starts_with($path, '/credentials/')) {
            return $this->s3Keys($method, substr($path, 12));
        }
        if (str_starts_with($path, '/analytics-buckets') || str_starts_with($path, '/vector-buckets')) {
            return $method === 'GET' ? Reply::json(['data' => [], 'vectorBuckets' => []]) : self::failed('This kind of bucket needs a server that keeps programs running', 400);
        }
        if (! preg_match('#^/buckets/([^/]+)(/.*)?$#', $path, $m)) {
            return null;
        }
        $id = rawurldecode($m[1]);
        $safe = rawurlencode($id);
        $rest = $m[2] ?? '';
        $name = fn (string $file) => implode('/', array_map(rawurlencode(...), explode('/', $file)));
        $url = $this->project->url().'/storage/v1';
        $versions = new Versions($this->project);

        return match ("{$method} {$rest}") {
            'GET ' => $this->pass($this->ask('GET', "/storage/v1/bucket/{$safe}")),
            'PATCH ' => $this->pass($this->ask('PUT', "/storage/v1/bucket/{$safe}", $bucketBody())),
            'DELETE ' => $this->pass($this->ask('DELETE', "/storage/v1/bucket/{$safe}")),
            'POST /empty' => $this->pass($this->ask('POST', "/storage/v1/bucket/{$safe}/empty")),
            'POST /objects/list' => $this->pass($this->ask('POST', "/storage/v1/object/list/{$safe}", ['prefix' => $body['path'] ?? ''] + (array) ($body['options'] ?? []) + ['limit' => 100, 'offset' => 0, 'sortBy' => ['column' => 'name', 'order' => 'asc']])),
            'DELETE /objects' => $this->pass($this->ask('DELETE', "/storage/v1/object/{$safe}", ['prefixes' => $body['paths'] ?? []])),
            'POST /objects/move' => $this->pass($this->ask('POST', '/storage/v1/object/move', ['bucketId' => $id, 'sourceKey' => $body['from'] ?? '', 'destinationKey' => $body['to'] ?? ''])),
            'POST /objects/download' => $this->pass($this->ask('GET', "/storage/v1/object/authenticated/{$safe}/".$name((string) ($body['path'] ?? '')))),
            'POST /objects/public-url' => Reply::json(['publicUrl' => "{$url}/object/public/{$safe}/".$name((string) ($body['path'] ?? ''))]),
            'POST /objects/sign' => $this->signed($this->ask('POST', "/storage/v1/object/sign/{$safe}/".$name((string) ($body['path'] ?? '')), ['expiresIn' => (int) ($body['expiresIn'] ?? 86_400)]), $url),
            'POST /objects/sign-multi' => $this->signedMany($this->ask('POST', "/storage/v1/object/sign/{$safe}", ['paths' => $body['path'] ?? [], 'expiresIn' => (int) ($body['expiresIn'] ?? 86_400)]), $url),
            'GET /versions' => Reply::json($versions->bucket($id)),
            'PATCH /versions' => Reply::json($versions->switch($id, $body)),
            'PUT /clean-up' => Reply::json($versions->rule($id, $body)),
            'DELETE /clean-up' => Reply::json($versions->rule($id, null)),
            'GET /clean-up/preview' => Reply::json($versions->preview($id, ['days' => $this->request->param('days'), 'keep' => $this->request->param('keep')])),
            'GET /objects/versions' => Reply::json($versions->file($id, (string) $this->request->param('path'))),
            'DELETE /objects/versions' => Reply::json($versions->remove($id, (string) ($body['path'] ?? ''), (string) ($body['versionId'] ?? ''))),
            'POST /objects/versions/restore' => Reply::json($versions->restore($id, (string) ($body['path'] ?? ''), (string) ($body['versionId'] ?? ''))),
            'GET /objects/versions/download' => $versions->download($id, (string) $this->request->param('path'), (string) $this->request->param('versionId')),
            'GET /objects/deleted' => Reply::json($versions->deleted($id, (string) $this->request->param('search'), (string) $this->request->param('after'))),
            default => null,
        };
    }

    private function signed(Reply $reply, string $url): Reply
    {
        $body = json_decode($reply->text(), true);

        return $reply->status >= 400 ? self::failed($body['message'] ?? 'It did not work', 400) : Reply::json(['signedUrl' => $url.$body['signedURL']]);
    }

    private function signedMany(Reply $reply, string $url): Reply
    {
        $body = json_decode($reply->text(), true);

        return $reply->status >= 400 ? self::failed($body['message'] ?? 'It did not work', 400) : Reply::json(array_map(fn ($item) => ['error' => $item['error'], 'path' => $item['path'], 'signedUrl' => $item['signedURL'] === null ? null : $url.$item['signedURL']], $body), 201);
    }

    // ------------------------------------------------------------------ functions

    private function functions(string $method, string $path): ?Reply
    {
        $store = new Store($this->project);
        $body = $this->body;
        if ($path === '/status') {
            $deno = FunctionRunner::deno($this->project) !== null;
            $php = $this->project->setting('functions.php') === true;

            return Reply::json(['running' => $deno || $php, 'url' => $this->project->url().'/functions/v1', 'version' => null, 'project' => $this->project->ref(), 'shared' => false, 'typescript' => $deno, 'php' => $php]);
        }
        if ($path === '/runtime' && $method === 'PATCH') {
            // PHP functions may do whatever the hosting account may do. Only the owner lets them in.
            if (! $this->who->atLeast(Who::OWNER)) {
                throw new Fail(403, 'forbidden', 'Only an owner switches PHP functions on');
            }
            $this->saveSettings('functions', ['php' => ($body['php'] ?? false) === true]);

            return Reply::json(['php' => $this->project->setting('functions.php') === true]);
        }
        if ($path === '/secrets') {
            return match ($method) {
                'GET' => Reply::json(['secrets' => $store->secrets()]),
                'POST' => Reply::json(['secrets' => $store->setSecrets($body['secrets'] ?? null)]),
                'DELETE' => Reply::json(['secrets' => $store->deleteSecrets($body['names'] ?? null)]),
                default => null,
            };
        }
        if ($path === '/stats') {
            return Reply::json($this->functionStats());
        }
        if ($path === '/items') {
            return $method === 'POST' ? Reply::json($this->allow($store, $store->create($body, $this->who->atLeast(Who::OWNER))), 201) : Reply::json(['functions' => $store->all()]);
        }
        if (! preg_match('#^/items/([^/]+)(?:/(\w+))?$#', $path, $m)) {
            return null;
        }
        $slug = rawurldecode($m[1]);
        $missing = fn () => throw new Fail(404, 'not_found', "There is no function \"{$slug}\"");
        switch ("{$method} ".($m[2] ?? '')) {
            case 'GET ':
                return Reply::json(($store->get($slug) ?? $missing()) + self::waits($store, $slug));
            case 'PATCH ':
            case 'PUT ':
                return Reply::json($this->allow($store, $store->update($slug, $body, $this->who->atLeast(Who::OWNER)) ?? $missing()) + self::waits($store, $slug));
            case 'DELETE ':
                return $store->delete($slug) ? Reply::json(['deleted' => $slug]) : $missing();
            case 'GET logs':
                return Reply::json(['lines' => $store->logs($slug, (int) ($this->request->param('limit') ?: 100), $this->request->param('before') === null ? null : (int) $this->request->param('before'), $this->request->param('level'))]);
            case 'GET schedules':
                return Reply::json(['schedules' => $store->schedules($slug)]);
            case 'POST schedules':
                return Reply::json($store->addSchedule($slug, $body), 201);
            case 'PATCH schedules':
                return Reply::json($store->changeSchedule($this->request->param('id') ?? (string) ($body['id'] ?? ''), $body) ?? throw new Fail(404, 'not_found', 'There is no such schedule'));
            case 'DELETE schedules':
                $id = $this->request->param('id') ?? (string) ($body['id'] ?? '');

                return $store->deleteSchedule($id) ? Reply::json(['deleted' => $id]) : throw new Fail(404, 'not_found', 'There is no such schedule');
            case 'POST invoke':
                return $this->invoke($slug, $body);
        }

        return null;
    }

    /** Whether no owner has let this version run yet */
    private static function waits(Store $store, string $slug): array
    {
        $row = $store->row($slug);

        $waits = $row !== null && FunctionRunner::isPhp($row) && ! $store->isAllowed($row);

        return ['waits_for_owner' => $waits] + ($waits ? ['waiting' => Store::fingerprint($row)] : []);
    }

    /**
     * An owner who saves the code of a function in PHP lets this version of it run. Code that came another way
     * runs once an owner has named the very version that the page showed. A new name alone allows nothing.
     */
    private function allow(Store $store, array $saved): array
    {
        $row = $store->row($saved['slug']);
        if ($row === null || ! FunctionRunner::isPhp($row) || ! $this->who->atLeast(Who::OWNER)) {
            return $saved;
        }
        $now = Store::fingerprint($row);
        $read = isset($this->body['files'])
            ? Store::fingerprint(['slug' => $row['slug'], 'entrypoint' => $this->body['entrypoint'] ?? $saved['entrypoint'], 'files' => Json::encode($this->body['files'])])
            : $this->body['allow'] ?? null;
        if (is_string($read) && hash_equals($now, $read)) {
            $this->saveSettings('functions', ['allowed' => [$row['slug'] => $now] + $this->project->setting('functions.allowed', [])]);
        }

        return $saved;
    }

    private function invoke(string $slug, array $body): Reply
    {
        $method = strtoupper((string) ($body['method'] ?? 'POST'));
        $headers = array_change_key_case(array_filter((array) ($body['headers'] ?? []), fn ($one) => is_string($one)));
        $key = $body['key'] ?? 'service';
        $headers['authorization'] ??= $key === 'none' ? '' : 'Bearer '.$this->project->config[$key === 'anon' ? 'anon_key' : 'service_key'];
        $headers += ['apikey' => $key === 'none' ? '' : $this->project->config[$key === 'anon' ? 'anon_key' : 'service_key'], 'content-type' => 'application/json'];
        [$path, $query] = explode('?', (string) ($body['path'] ?? ''), 2) + ['', ''];
        $began = microtime(true);
        $reply = $this->ask($method, "/functions/v1/{$slug}".($path === '' ? '' : '/'.ltrim($path, '/')), is_string($body['body'] ?? null) ? $body['body'] : '', $headers, $query);

        return Reply::json(['status' => $reply->status, 'headers' => (object) $reply->headers, 'body' => mb_scrub($reply->text()), 'duration_ms' => (int) round((microtime(true) - $began) * 1000)]);
    }

    private function functionStats(): array
    {
        $rows = $this->project->db->all($this->project->sql("select slug, at, status, duration_ms from {socket.function_logs} where kind = 'request' and at > ? order by id desc limit 20000"), [Time::in(-86_400)]);
        $functions = [];
        $hours = [];
        foreach ($rows as $row) {
            $bad = (int) $row['status'] >= 500 ? 1 : 0;
            $f = &$functions[$row['slug']];
            $f ??= ['slug' => $row['slug'], 'requests' => 0, 'errors' => 0, 'total' => 0];
            $f['requests']++;
            $f['errors'] += $bad;
            $f['total'] += (int) $row['duration_ms'];
            unset($f);
            $hour = substr($row['at'], 0, 13).':00:00Z';
            $hour = str_replace(' ', 'T', $hour);
            $hours[$hour] ??= ['hour' => $hour, 'requests' => 0, 'errors' => 0];
            $hours[$hour]['requests']++;
            $hours[$hour]['errors'] += $bad;
        }
        ksort($hours);

        return ['functions' => array_values(array_map(fn ($f) => ['slug' => $f['slug'], 'requests' => $f['requests'], 'errors' => $f['errors'], 'average_ms' => (int) round($f['total'] / max(1, $f['requests']))], $functions)), 'hours' => array_values($hours)];
    }

    // ------------------------------------------------------------------ the management part: keys and the like

    private function management(string $method, string $path): ?Reply
    {
        if ($path === '/api-keys') {
            if ($method === 'POST') {
                $this->admin();

                return Reply::json($this->makeKey(), 201);
            }
            $reveal = $this->request->param('reveal') === 'true' && $this->who->atLeast(Who::DEVELOPER);
            $first = fn (string $name, string $key) => ['name' => $name, 'api_key' => $key, 'id' => $name, 'type' => 'legacy', 'hash' => '', 'prefix' => '', 'description' => "Legacy {$name} API key"];

            return Reply::json([$first('anon', $this->project->config['anon_key']), $first('service_role', $this->who->atLeast(Who::DEVELOPER) ? $this->project->config['service_key'] : ''), ...array_map(fn ($row) => $this->showKey($row, $reveal), $this->own->all('socket.api_keys', [], 'inserted_at'))]);
        }
        if ($path === '/api-keys/legacy') {
            return Reply::json(['enabled' => true]);
        }
        if (preg_match('#^/api-keys/([0-9a-f-]{36})$#', $path, $m)) {
            $row = $this->own->one('socket.api_keys', ['id' => $m[1]]) ?? throw new Fail(404, 'not_found', 'There is no such key');
            if ($method === 'DELETE') {
                $this->admin();
                $this->own->delete('socket.api_keys', ['id' => $m[1]]);
            } elseif ($method === 'PATCH') {
                $row = $this->renameKey($row);
            }

            return Reply::json($this->showKey($row, $this->request->param('reveal') === 'true' && $this->who->atLeast(Who::DEVELOPER)));
        }
        if (preg_match('#^/config/auth/third-party-auth(?:/([^/]+))?$#D', $path, $m)) {
            return (new \Socket\Core\Auth\ThirdParty($this->project))->answer($method, $m[1] ?? '', $this->body);
        }
        if ($method === 'GET' && $path === '/branches') {
            return Reply::json([]);
        }
        if ($method === 'GET' && $path === '/types/typescript') {
            $schemas = array_values(array_filter(array_map(trim(...), explode(',', (string) $this->request->param('included_schemas'))))) ?: ['public'];

            return Reply::json(['types' => (new TypeScript($this->project->catalog()))->write($schemas)]);
        }
        if ($method === 'GET' && $path === '/database/migrations') {
            return Reply::json((new Migrations($this->project))->all());
        }
        if ($method === 'GET' && in_array($path, ['/compute/nodes', '/storage/gateways', '/database/mysql-connectors'], true)) {
            return Reply::json([]);
        }

        return null;
    }

    private function showKey(array $row, bool $reveal): array
    {
        $key = (string) Seal::open($this->project, "api-key:{$row['id']}", $row['key_sealed']);
        $secret = $row['type'] === 'secret';

        return ['id' => $row['id'], 'type' => $row['type'], 'name' => $row['name'], 'description' => $row['description'], 'prefix' => substr($key, 0, $secret ? 15 : 20), 'hash' => $row['key_hash'], 'api_key' => $secret && ! $reveal ? substr($key, 0, 15).str_repeat('·', 16) : $key,
            'inserted_at' => Time::zulu($row['inserted_at']), 'updated_at' => Time::zulu($row['updated_at']), 'secret_jwt_template' => $secret ? ['role' => 'service_role'] : null];
    }

    private function keyName(mixed $name, ?string $of = null): string
    {
        if (! is_string($name) || ! preg_match('/^[a-z_][a-z0-9_]{3,63}$/D', $name) || in_array($name, ['anon', 'service_role'], true)) {
            throw new Fail(400, 'invalid_name', 'A key name has 4 to 64 characters: lowercase letters, digits and underscores, not starting with a digit.');
        }
        $other = $this->own->one('socket.api_keys', ['name' => $name]);

        return $other === null || $other['id'] === $of ? $name : throw new Fail(409, 'taken', "There is already a key \"{$name}\"");
    }

    /** Another name or description. The key itself stays what it is. */
    private function renameKey(array $row): array
    {
        $this->admin();
        $new = [];
        if (array_key_exists('name', $this->body)) {
            $new['name'] = $this->keyName($this->body['name'], $row['id']);
        }
        if (array_key_exists('description', $this->body)) {
            $new['description'] = is_string($this->body['description']) ? mb_substr($this->body['description'], 0, 1000) : null;
        }
        $new !== [] || throw new Fail(400, 'nothing_to_change', 'Send a name or a description');
        $this->own->update('socket.api_keys', ['id' => $row['id']], $new + ['updated_at' => Time::now()]);

        return $new + $row;
    }

    private function makeKey(): array
    {
        $type = $this->body['type'] ?? null;
        $name = $this->body['name'] ?? null;
        if (! in_array($type, ['publishable', 'secret'], true)) {
            throw new Fail(400, 'invalid_type', 'A key is publishable or secret');
        }
        $name = $this->keyName($name);
        $id = Uuid::v4();
        $key = "sb_{$type}_".rtrim(strtr(base64_encode(random_bytes(24)), '+/', '-_'), '=');
        $this->own->insert('socket.api_keys', ['id' => $id, 'type' => $type, 'name' => $name, 'description' => is_string($this->body['description'] ?? null) ? mb_substr($this->body['description'], 0, 1000) : null, 'key_hash' => hash('sha256', $key), 'key_sealed' => Seal::close($this->project, "api-key:{$id}", $key)]);

        return $this->showKey($this->own->one('socket.api_keys', ['id' => $id]), true);
    }
}
