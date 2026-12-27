<?php

namespace Socket\Core\Storage;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Multipart;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;
use Socket\Core\Support\Jwt;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Files at /storage/v1, as the storage part of supabase-js speaks to it. */
final class Api
{
    /** The names supabase-js looks at, for instance to tell a missing file from a refusal */
    private const CODES = ['Object not found' => 'NoSuchKey', 'Bucket not found' => 'NoSuchBucket', 'The resource already exists' => 'KeyAlreadyExists'];

    private Request $request;

    private Buckets $buckets;

    private Objects $objects;

    private Disk $disk;

    public function __construct(private Project $project)
    {
        $this->buckets = new Buckets($project);
        $this->objects = new Objects($project);
        $this->disk = new Disk($project);
    }

    public function handle(Request $request): Reply
    {
        $this->request = $request;
        try {
            return $this->route($request->method, $request->path);
        } catch (Fail $fail) {
            // The service of Supabase answers 400 and puts the real number in the body.
            // A request for the head alone has no body, so there the number itself counts.
            $status = $request->method === 'HEAD' || in_array($fail->status, [401, 410, 412, 416, 423, 507], true) || $fail->status >= 500 ? $fail->status : ($this->isUpload() ? $fail->status : 400);

            return Reply::json(['statusCode' => (string) $fail->status, 'code' => self::CODES[$fail->getMessage()] ?? $fail->errorCode, 'error' => $fail->errorCode, 'message' => $fail->getMessage()], $status, $fail->headers + ($this->isUpload() ? ['tus-resumable' => '1.0.0'] : []));
        }
    }

    private function isUpload(): bool
    {
        return str_starts_with($this->request->path, '/upload/resumable');
    }

    private function caller(): Caller
    {
        return (new Access($this->project))->caller($this->request);
    }

    /** @return array{0:string,1:string} the bucket and the name of the file */
    private static function split(string $rest): array
    {
        $parts = explode('/', ltrim($rest, '/'), 2);
        if (($parts[1] ?? '') === '') {
            throw new Fail(400, 'invalid_request', 'The name of the file is missing');
        }

        return [rawurldecode($parts[0]), Objects::name(rawurldecode($parts[1]))];
    }

    private function body(): array
    {
        $text = $this->request->body();
        if (trim($text) === '') {
            return [];
        }
        try {
            $value = Json::decode($text);
        } catch (\JsonException) {
            throw new Fail(400, 'invalid_request', 'The body is not valid JSON');
        }

        return $value instanceof JsonObject ? array_map(fn ($item) => $item instanceof JsonObject ? $item->fields : $item, $value->fields) : (is_array($value) ? $value : []);
    }

    private function route(string $method, string $path): Reply
    {
        if ($path === '/status' || $path === '/version') {
            return new Reply(200, 'socket', ['content-type' => 'text/plain']);
        }
        if (preg_match('#^/bucket(?:/([^/]+))?(?:/(empty|lifecycle))?/?$#', $path, $m)) {
            return $this->bucket($method, isset($m[1]) ? rawurldecode($m[1]) : null, $m[2] ?? null);
        }
        if (preg_match('#^/upload/resumable(/sign)?(?:/([^/]+))?/?$#', $path, $m)) {
            return (new Resumable($this->project, $this->objects, $this->buckets, $this->disk))->handle($this->request, $m[2] ?? null, ($m[1] ?? '') !== '' ? $this->signature() : null);
        }
        if (preg_match('#^/render/image/(public|authenticated|sign)/(.+)$#', $path, $m)) {
            $wanted = [];
            foreach ($this->request->pairs() as [$name, $value]) {
                $wanted[$name] = $value;
            }

            return $this->serve($m[1], $m[2], $wanted);
        }
        if (str_starts_with($path, '/vector') || str_starts_with($path, '/iceberg') || str_starts_with($path, '/s3')) {
            $this->caller();
            throw new Fail(400, 'FeatureNotEnabled', 'This kind of storage is not available on this install');
        }
        if (! str_starts_with($path, '/object')) {
            throw new Fail(404, 'not_found', 'There is nothing at this address');
        }
        $rest = substr($path, 8);
        if ($method === 'GET' || $method === 'HEAD') {
            if (preg_match('#^info/(?:(public|authenticated)/)?(.+)$#', $rest, $m)) {
                return $this->info($m[1] === 'public', $m[2]);
            }

            return preg_match('#^(public|authenticated|sign)/(.+)$#', $rest, $m) ? $this->serve($m[1], $m[2], null) : $this->serve('authenticated', $rest, null);
        }
        if ($method === 'POST') {
            if ($rest === 'move' || $rest === 'copy') {
                return $this->relocate($rest);
            }
            if (preg_match('#^(list|list-v2)/([^/]+)$#', $rest, $m)) {
                $caller = $this->caller();
                $bucket = rawurldecode($m[2]);

                return Reply::json($m[1] === 'list' ? $this->objects->list($caller, $bucket, $this->body()) : $this->objects->listV2($caller, $bucket, $this->body()));
            }
            if (preg_match('#^upload/sign/(.+)$#', $rest, $m)) {
                return $this->signUpload($m[1]);
            }
            if (preg_match('#^sign/([^/]+)$#', $rest, $m)) {
                return $this->signMany(rawurldecode($m[1]));
            }
            if (preg_match('#^sign/(.+)$#', $rest, $m)) {
                return $this->sign($m[1]);
            }

            return $this->upload($rest, $this->caller(), strtolower($this->request->header('x-upsert')) === 'true');
        }
        if ($method === 'PUT') {
            if (preg_match('#^upload/sign/(.+)$#', $rest, $m)) {
                return $this->uploadSigned($m[1]);
            }

            return $this->upload($rest, $this->caller(), true, true);
        }
        if ($method === 'DELETE') {
            $caller = $this->caller();
            if (! str_contains($rest, '/')) {
                $names = $this->body()['prefixes'] ?? null;
                if (! is_array($names) || count($names) > 1000) {
                    throw new Fail(400, 'invalid_request', 'Send the names of up to 1000 files as { "prefixes": [ ... ] }');
                }

                return Reply::json(array_map(Objects::show(...), $this->objects->remove($caller, rawurldecode($rest), array_map(fn ($name) => ltrim((string) $name, '/'), $names))));
            }
            [$bucket, $name] = self::split($rest);
            if ($this->objects->remove($caller, $bucket, [$name]) === []) {
                throw Objects::missing();
            }

            return Reply::json(['message' => 'Successfully deleted']);
        }
        throw new Fail(405, 'invalid_request', 'Method not allowed');
    }

    private function bucket(string $method, ?string $id, ?string $part): Reply
    {
        $caller = $this->caller();
        if ($id === null) {
            return $method === 'POST' ? Reply::json($this->buckets->create($caller, $this->body())) : Reply::json(array_map(Buckets::show(...), $this->buckets->visible($caller)));
        }
        if ($part === 'empty') {
            $this->buckets->empty($caller, $id);

            return Reply::json(['message' => 'Successfully emptied']);
        }
        if ($part === 'lifecycle') {
            if ($method === 'GET') {
                $bucket = $caller->isService() ? $this->buckets->find($id) : null;

                return Reply::json($bucket === null ? throw Buckets::missing() : ($bucket['lifecycle'] === null ? ['rules' => []] : Json::decode($bucket['lifecycle'])));
            }
            if (! $caller->isService()) {
                throw new Fail(403, 'Unauthorized', 'Clean-up rules are set with the service key');
            }
            $this->buckets->lifecycle($caller, $id, $method === 'DELETE' ? null : Lifecycle::check(json_decode($this->request->body(), true)));

            return Reply::json(['message' => 'Successfully updated']);
        }
        if ($method === 'PUT' || $method === 'PATCH') {
            $this->buckets->update($caller, $id, $this->body());

            return Reply::json(['message' => 'Successfully updated']);
        }
        if ($method === 'DELETE') {
            $this->buckets->delete($caller, $id);

            return Reply::json(['message' => 'Successfully deleted']);
        }

        return Reply::json(Buckets::show($this->buckets->visible($caller, $id)[0] ?? throw Buckets::missing()));
    }

    // ------------------------------------------------------------------ signed addresses

    /** A key of its own, so that a signed address is never a sign-in token, nor the other way round */
    private function secret(): string
    {
        return hash_hmac('sha256', 'socket storage addresses'.($this->project->settings['storage']['link_key'] ?? ''), $this->project->config['jwt_secret'], true);
    }

    private function token(string $bucket, string $name, int $seconds, array $more = []): string
    {
        return Jwt::sign(['url' => "{$bucket}/{$name}", 'iat' => time(), 'exp' => time() + $seconds] + $more, $this->secret());
    }

    /** @return array<string,mixed> */
    private function checkToken(string $token, string $bucket, string $name, bool $upload): array
    {
        $claims = Jwt::read($token, $this->secret());
        if ($claims === null || ($claims['url'] ?? null) !== "{$bucket}/{$name}" || isset($claims['upload']) !== $upload) {
            throw new Fail(400, 'InvalidSignature', 'The signature of this address is not valid');
        }
        if (! isset($claims['exp']) || $claims['exp'] <= time()) {
            throw new Fail(400, 'InvalidJWT', '"exp" claim timestamp check failed');
        }

        return $claims;
    }

    /** The claims of a signed upload that arrives in pieces */
    private function signature(): array
    {
        $claims = Jwt::read($this->request->header('x-signature'), $this->secret());
        if ($claims === null || ! isset($claims['upload'], $claims['exp']) || $claims['exp'] <= time()) {
            throw new Fail(400, 'InvalidSignature', 'The signature of this upload is not valid');
        }

        return $claims;
    }

    private static function seconds(mixed $value): int
    {
        if (! is_int($value) || $value < 1) {
            throw new Fail(400, 'invalid_request', 'expiresIn is a number of seconds above 0');
        }

        return min($value, 100 * 365 * 86_400);
    }

    private static function address(string $bucket, string $name, string $token, bool $picture = false): string
    {
        return '/'.($picture ? 'render/image' : 'object').'/sign/'.rawurlencode($bucket).'/'.implode('/', array_map(rawurlencode(...), explode('/', $name)))."?token={$token}";
    }

    private function sign(string $rest): Reply
    {
        $caller = $this->caller();
        [$bucket, $name] = self::split($rest);
        $body = $this->body();
        $seconds = self::seconds($body['expiresIn'] ?? null);
        $this->objects->find($caller, $bucket, $name) ?? throw Objects::missing();
        $how = is_array($body['transform'] ?? null) ? Images::read($body['transform']) : null;

        return Reply::json(['signedURL' => self::address($bucket, $name, $this->token($bucket, $name, $seconds, $how === null ? [] : ['transformations' => $how]), $how !== null)]);
    }

    private function signMany(string $bucket): Reply
    {
        $caller = $this->caller();
        $body = $this->body();
        $seconds = self::seconds($body['expiresIn'] ?? null);
        $paths = is_array($body['paths'] ?? null) ? array_slice($body['paths'], 0, 1000) : [];

        return Reply::json(array_map(function (mixed $path) use ($caller, $bucket, $seconds) {
            $name = ltrim((string) $path, '/');
            $found = $this->objects->find($caller, $bucket, $name) !== null;

            return ['error' => $found ? null : 'Either the object does not exist or you do not have access to it', 'path' => $path, 'signedURL' => $found ? self::address($bucket, $name, $this->token($bucket, $name, $seconds)) : null];
        }, $paths));
    }

    private function signUpload(string $rest): Reply
    {
        $caller = $this->caller();
        [$bucket, $name] = self::split($rest);
        $upsert = strtolower($this->request->header('x-upsert')) === 'true';
        $this->objects->mayWrite($caller, $bucket, $name, $upsert);
        $token = $this->token($bucket, $name, 7200, ['upload' => true, 'upsert' => $upsert, 'owner' => $caller->id()]);

        return Reply::json(['url' => '/object/upload/sign/'.rawurlencode($bucket).'/'.implode('/', array_map(fn ($one) => rawurlencode($one), explode('/', $name)))."?token={$token}", 'token' => $token]);
    }

    private function uploadSigned(string $rest): Reply
    {
        [$bucket, $name] = self::split($rest);
        $claims = $this->checkToken($this->request->param('token') ?? '', $bucket, $name, true);

        return $this->upload($rest, self::signer($claims), ($claims['upsert'] ?? false) === true);
    }

    /** The policies were asked when the address was signed */
    public static function signer(array $claims): Caller
    {
        return new Caller('service_role', ['role' => 'service_role'] + (isset($claims['owner']) ? ['sub' => $claims['owner']] : []));
    }

    // ------------------------------------------------------------------ uploading

    public function limit(array $bucket): int
    {
        $most = (int) $this->project->setting('storage.file_size_limit', 52_428_800);

        return $bucket['file_size_limit'] === null ? $most : min($most, (int) $bucket['file_size_limit']);
    }

    public static function checkType(array $bucket, string $type): void
    {
        $allowed = Buckets::types($bucket);
        if ($allowed === null || $allowed === []) {
            return;
        }
        $plain = strtolower(trim(explode(';', $type)[0]));
        foreach ($allowed as $one) {
            if ($one === '*/*' || strtolower($one) === $plain || (str_ends_with($one, '/*') && str_starts_with($plain, strtolower(substr($one, 0, -1))))) {
                return;
            }
        }
        throw new Fail(415, 'invalid_mime_type', "mime type {$type} is not supported");
    }

    public static function describe(string $path, int $size, string $type, string $cache): array
    {
        $cache = preg_match('/^\d+$/', $cache) ? "max-age={$cache}" : ($cache === '' ? 'no-cache' : $cache);

        return ['eTag' => '"'.md5_file($path).'"', 'size' => $size, 'mimetype' => $type, 'cacheControl' => preg_replace('/[^\w=, -]/', '', $cache), 'lastModified' => gmdate('Y-m-d\TH:i:s.000\Z'), 'contentLength' => $size, 'httpStatusCode' => 200];
    }

    private static function type(string $type, string $name): string
    {
        $type = trim(preg_replace('/[^\w\/;=.+ "*-]/', '', $type));

        return $type === '' || ! str_contains($type, '/') ? (self::TYPES[strtolower(pathinfo($name, PATHINFO_EXTENSION))] ?? 'application/octet-stream') : $type;
    }

    private const TYPES = ['txt' => 'text/plain', 'html' => 'text/html', 'css' => 'text/css', 'csv' => 'text/csv', 'json' => 'application/json', 'js' => 'text/javascript', 'png' => 'image/png', 'jpg' => 'image/jpeg', 'jpeg' => 'image/jpeg', 'gif' => 'image/gif', 'webp' => 'image/webp', 'avif' => 'image/avif', 'svg' => 'image/svg+xml', 'pdf' => 'application/pdf', 'mp4' => 'video/mp4', 'webm' => 'video/webm', 'mp3' => 'audio/mpeg', 'wav' => 'audio/wav', 'zip' => 'application/zip'];

    private function upload(string $rest, Caller $caller, bool $upsert, bool $replace = false): Reply
    {
        [$bucketId, $name] = self::split($rest);
        $bucket = $this->buckets->find($bucketId) ?? throw Buckets::missing();
        $most = $this->limit($bucket);
        // A visitor who may not write here does not get to fill the disk either
        $this->objects->mayWrite($caller, $bucketId, $name, $upsert);
        if ((int) $this->request->header('content-length') > $most + 1_000_000) {
            throw new Fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
        }
        [$kind, $options] = $this->request->contentType();
        $metadata = null;
        $cache = '';
        if ($kind === 'multipart/form-data') {
            $form = $this->request->form ?? Multipart::read($this->request->stream(), $options['boundary'] ?? '', $this->disk->folder('tmp'), $most);
            $file = $form['files'][0] ?? null;
            if ($file === null || in_array($file['error'], [UPLOAD_ERR_INI_SIZE, UPLOAD_ERR_FORM_SIZE], true)) {
                $this->request->form !== null && ($file !== null || $form['fields'] === [])
                    ? throw new Fail(413, 'Payload too large', 'The file is larger than this server accepts in one request. Use a resumable upload.')
                    // PHP drops a file whose field has no name, as supabase-js sends it
                    : throw new Fail(400, 'invalid_request', 'The form holds no file. If you did send one, PHP on this server reads forms before Socket can: set post_max_size to 1 for the folder that Socket is in.');
            }
            if ($file['error'] !== 0) {
                throw new Fail(500, 'internal', 'The upload did not arrive whole');
            }
            $temporary = $file['path'];
            $size = $file['size'];
            $type = self::type($file['type'], $name);
            $cache = $form['fields']['cacheControl'] ?? '';
            if (isset($form['fields']['metadata'])) {
                $metadata = $form['fields']['metadata'];
            }
            foreach (array_slice($form['files'], 1) as $extra) {
                @unlink($extra['path']);
            }
        } else {
            [$temporary, $size] = $this->disk->receive($this->request->stream(), $most);
            $said = $this->request->header('content-length');
            if ($size <= $most && (($said !== '' && (int) $said !== $size) || ($said === '' && $size === 0 && $this->request->header('transfer-encoding') !== ''))) {
                @unlink($temporary);
                throw new Fail(400, 'invalid_request', 'The upload did not arrive whole');
            }
            $type = self::type($this->request->header('content-type'), $name);
            $cache = preg_match('/max-age=(\d+)/', $this->request->header('cache-control'), $m) ? $m[1] : '';
            if ($this->request->header('x-metadata') !== '') {
                $metadata = base64_decode($this->request->header('x-metadata'), true) ?: null;
            }
        }
        try {
            if ($size > $most) {
                throw new Fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
            }
            self::checkType($bucket, $type);
            $row = $this->finish($caller, $bucketId, $name, $temporary, self::describe($temporary, $size, $type, $cache), $metadata === null ? null : json_decode($metadata), $upsert);
        } finally {
            if (is_file($temporary)) {
                @unlink($temporary);
            }
        }

        return Reply::json(['Id' => $row['id'], 'Key' => "{$bucketId}/{$name}"]);
    }

    private function finish(Caller $caller, string $bucket, string $name, string $temporary, array $about, mixed $metadata, bool $upsert): array
    {
        $version = Uuid::v4();
        $this->disk->keep($temporary, $version);
        try {
            return $this->objects->write($caller, $bucket, $name, $version, $about, $metadata, $upsert);
        } catch (\Throwable $error) {
            @unlink($this->disk->path($version));
            throw $error;
        }
    }

    private function relocate(string $what): Reply
    {
        $caller = $this->caller();
        $body = $this->body();
        $text = fn (string $name) => is_string($body[$name] ?? null) ? $body[$name] : '';
        $bucket = $text('bucketId');
        $toBucket = $text('destinationBucket') ?: $bucket;
        $from = Objects::name($text('sourceKey'));
        $to = Objects::name($text('destinationKey'));
        if ($toBucket !== $bucket || $what === 'copy') {
            $source = $this->objects->find($caller, $bucket, $from);
            $about = Json::arrays($source['metadata'] ?? null);
            $target = $this->buckets->find($toBucket) ?? throw Buckets::missing();
            if ($source !== null) {
                self::checkType($target, (string) ($about['mimetype'] ?? ''));
                if (($about['size'] ?? 0) > $this->limit($target)) {
                    throw new Fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
                }
            }
        }
        if ($what === 'move') {
            $row = $this->objects->move($caller, $bucket, $from, $toBucket, $to);

            return Reply::json(['message' => 'Successfully moved', 'Id' => $row['id'], 'Key' => "{$toBucket}/{$to}"]);
        }
        $row = $this->objects->copy($caller, $bucket, $from, $toBucket, $to, strtolower($this->request->header('x-upsert')) === 'true', $text('sourceVersionId') ?: null, null, ($body['copyMetadata'] ?? true) === false ? new \stdClass : null);

        return Reply::json(['Id' => $row['id'], 'Key' => "{$toBucket}/{$to}"] + Objects::show($row));
    }

    // ------------------------------------------------------------------ reading

    /** @return array{0:array,1:?array} the file, and how a signed address wants the picture */
    private function open(string $way, string $rest): array
    {
        [$bucket, $name] = self::split($rest);
        if ($way === 'public') {
            $home = $this->buckets->find($bucket);
            if ($home === null || ! (bool) $home['public']) {
                throw Buckets::missing();
            }

            return [$this->objects->there($bucket, $name) ?? throw Objects::missing(), null];
        }
        if ($way === 'sign') {
            $claims = $this->checkToken($this->request->param('token') ?? '', $bucket, $name, false);

            return [$this->objects->there($bucket, $name) ?? throw Objects::missing(), $claims['transformations'] ?? null];
        }

        return [$this->objects->find($this->caller(), $bucket, $name) ?? throw Objects::missing(), null];
    }

    private function info(bool $public, string $rest): Reply
    {
        [$row] = $this->open($public ? 'public' : 'authenticated', $rest);
        $about = Json::arrays($row['metadata']);
        $headers = ['etag' => $about['eTag'] ?? '', 'last-modified' => gmdate('D, d M Y H:i:s', Time::unix($row['updated_at'])).' GMT'];
        if ($this->request->method === 'HEAD') {
            return new Reply(200, '', $headers + ['content-type' => $about['mimetype'] ?? '', 'content-length' => (string) ($about['size'] ?? 0)]);
        }

        return Reply::json(['id' => $row['id'], 'name' => $row['name'], 'version' => $row['version'], 'bucket_id' => $row['bucket_id'], 'size' => $about['size'] ?? 0, 'content_type' => $about['mimetype'] ?? null, 'cache_control' => $about['cacheControl'] ?? null,
            'etag' => $about['eTag'] ?? null, 'metadata' => $row['user_metadata'] === null ? new \stdClass : Json::decode($row['user_metadata']), 'last_modified' => Time::zulu($row['updated_at']), 'created_at' => Time::zulu($row['created_at'])], 200, $headers);
    }

    private function serve(string $way, string $rest, ?array $wanted): Reply
    {
        [$row, $signed] = $this->open($way, $rest);
        $about = Json::arrays($row['metadata']);
        $type = (string) ($about['mimetype'] ?? 'application/octet-stream');
        $path = $this->disk->path($row['version']);
        $etag = (string) ($about['eTag'] ?? '');
        if (! is_file($path)) {
            $this->project->host?->log('storage', 'error', 'A file is missing on the disk', ['object' => $row['id']]);
            throw Objects::missing();
        }
        $how = $wanted === null ? null : ($way === 'sign' ? $signed : Images::read($wanted));
        if ($how !== null) {
            [$path, $type] = (new Images($this->project))->get($path, $row['version'], strtolower(explode(';', $type)[0]), $how, str_contains($this->request->header('accept'), 'image/webp'));
            $etag = '"'.basename($path).'"';
        }
        $size = (int) filesize($path);
        $headers = [
            'content-type' => $type, 'etag' => $etag, 'accept-ranges' => 'bytes', 'last-modified' => gmdate('D, d M Y H:i:s', Time::unix($row['updated_at'])).' GMT',
            'cache-control' => $way === 'public' ? (string) ($about['cacheControl'] ?? 'no-cache') : 'private, '.($about['cacheControl'] ?? 'no-cache'), 'x-content-type-options' => 'nosniff',
        ];
        // The dashboard may have the same address as the files. A page or a drawing that somebody
        // uploaded opens without scripts and without the address's own rights.
        if (! preg_match('#^(image/(png|jpeg|gif|webp|avif|bmp)|video/|audio/|application/pdf|font/|text/(plain|csv))#', $type)) {
            $headers['content-security-policy'] = "sandbox; default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; frame-ancestors 'self'";
        }
        $download = $this->request->param('download');
        if ($download !== null) {
            $name = str_replace(['"', '\\', "\r", "\n"], '', $download === '' || $download === 'true' ? basename($row['name']) : $download);
            $headers['content-disposition'] = 'attachment; filename="'.preg_replace('/[^\x20-\x7e]/', '_', $name)."\"; filename*=UTF-8''".rawurlencode($name);
        }
        if ($etag !== '' && in_array($etag, array_map(trim(...), explode(',', str_replace('W/', '', $this->request->header('if-none-match')))), true)) {
            return new Reply(304, '', $headers);
        }
        [$start, $end, $status] = [0, $size - 1, 200];
        if (preg_match('/^bytes=(\d*)-(\d*)$/', $this->request->header('range'), $m) && ($m[1] !== '' || $m[2] !== '') && $size > 0) {
            $start = $m[1] === '' ? max(0, $size - (int) $m[2]) : (int) $m[1];
            $end = $m[1] === '' || $m[2] === '' ? $size - 1 : min((int) $m[2], $size - 1);
            if ($start > $end) {
                throw new Fail(416, 'InvalidRange', 'The requested range is not satisfiable', headers: ['content-range' => "bytes */{$size}"]);
            }
            $status = 206;
            $headers['content-range'] = "bytes {$start}-{$end}/{$size}";
        }
        $headers['content-length'] = (string) max(0, $end - $start + 1);

        return new Reply($status, function () use ($path, $start, $end) {
            $file = fopen($path, 'rb');
            fseek($file, $start);
            for ($left = $end - $start + 1; $left > 0 && ! feof($file) && ! connection_aborted();) {
                $part = (string) fread($file, min(262_144, $left));
                $left -= strlen($part);
                echo $part;
                flush();
            }
            fclose($file);
        }, $headers);
    }
}
