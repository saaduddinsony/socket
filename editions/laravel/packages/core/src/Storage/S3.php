<?php

namespace Socket\Core\Storage;

use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/**
 * The same files at /storage/v1/s3, for programs that speak S3: the AWS command line and SDKs, rclone, Cyberduck and
 * backup tools. Every change goes through the same rows and policies as the storage API's own.
 */
final class S3
{
    private const SPACE = 'http://s3.amazonaws.com/doc/2006-03-01/';

    /** An empty folder is kept as a file of this name, which the dashboard makes too. S3 programs know it as "folder/". */
    private const FOLDER = '.emptyFolderPlaceholder';

    /** How long an upload in parts may rest */
    private const REST = 86_400;

    private Request $request;

    private S3Door $door;

    private Caller $caller;

    private Buckets $buckets;

    private Objects $objects;

    private Disk $disk;

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->buckets = new Buckets($project);
        $this->objects = new Objects($project);
        $this->disk = new Disk($project);
        $this->own = new Own($project);
    }

    public static function isOn(Project $project): bool
    {
        return (bool) $project->setting('storage.s3', true);
    }

    public function handle(Request $request): Reply
    {
        $this->request = $request;
        try {
            $reply = $this->route();
        } catch (Fail $fail) {
            $reply = $this->failed($fail);
        } catch (SqlError|DbError $error) {
            $this->project->host?->log('storage', 'error', $error->getMessage(), ['code' => $error->sqlstate]);
            $reply = $this->failed(new Fail(500, 'InternalError', 'We encountered an internal error. Please try again.'));
        }
        $reply->headers += ['x-amz-request-id' => strtoupper(bin2hex(random_bytes(8))), 'access-control-expose-headers' => '*'];

        return $reply;
    }

    private function failed(Fail $fail): Reply
    {
        [$status, $code] = match (true) {
            $fail->getMessage() === 'Object not found' => [404, 'NoSuchKey'],
            $fail->getMessage() === 'Bucket not found' => [404, 'NoSuchBucket'],
            $fail->errorCode === 'PGRST303' => [400, 'ExpiredToken'],
            $fail->status === 401 => [400, 'InvalidToken'],
            $fail->status === 403 && in_array($fail->errorCode, ['Unauthorized', 'forbidden'], true) => [403, 'AccessDenied'],
            $fail->status === 413 => [400, 'EntityTooLarge'],
            $fail->status === 507 => [507, 'InsufficientStorage'],
            $fail->errorCode === 'InvalidKey' => [400, 'InvalidArgument'],
            preg_match('/^[A-Z][A-Za-z0-9]+$/D', $fail->errorCode) === 1 => [$fail->status, $fail->errorCode],
            default => [$fail->status, $fail->status >= 500 ? 'InternalError' : 'InvalidRequest'],
        };
        $body = $this->request->method === 'HEAD' || $status === 304 ? '' : self::xml('Error', ['Code' => $code, 'Message' => $fail->getMessage(), 'Resource' => $this->request->path], false);

        return new Reply($status, $body, $fail->headers + ($body === '' ? [] : ['content-type' => 'application/xml']));
    }

    // ------------------------------------------------------------------ XML

    /** @param array<string,mixed> $fields a list stands for an element that comes several times */
    private static function xml(string $name, array $fields, bool $space = true): string
    {
        return '<?xml version="1.0" encoding="UTF-8"?>'."\n<{$name}".($space ? ' xmlns="'.self::SPACE.'"' : '').'>'.self::elements($fields)."</{$name}>";
    }

    private static function elements(array $fields): string
    {
        $text = '';
        foreach ($fields as $name => $value) {
            foreach (is_array($value) && array_is_list($value) ? $value : [$value] as $one) {
                if ($one !== null) {
                    $text .= "<{$name}>".match (true) {
                        is_array($one) => self::elements($one),
                        is_bool($one) => $one ? 'true' : 'false',
                        default => str_replace("\r", '&#13;', htmlspecialchars((string) $one, ENT_XML1 | ENT_QUOTES, 'UTF-8')),
                    }."</{$name}>";
                }
            }
        }

        return $text;
    }

    private static function answer(string $name, array $fields): Reply
    {
        return new Reply(200, self::xml($name, $fields), ['content-type' => 'application/xml']);
    }

    /** @return ?\DOMElement what was sent, or null when nothing was */
    private function sent(): ?\DOMElement
    {
        $text = $this->door->text();
        if (trim($text) === '') {
            return null;
        }
        if (! class_exists(\DOMDocument::class)) {
            throw new Fail(501, 'NotImplemented', 'This server lacks the PHP extension dom, which this request needs');
        }
        $bad = new Fail(400, 'MalformedXML', 'The XML you provided was not well-formed or did not validate against our published schema');
        // Nothing that S3 programs send has a document type, and one could name files or grow without end
        if (str_contains($text, "\0") || ! mb_check_encoding($text, 'UTF-8') || preg_match('/<!(DOCTYPE|ENTITY)/i', $text) || preg_match('/^\s*<\?xml[^>]*encoding\s*=\s*["\'](?!utf-8["\'])/i', $text)) {
            throw $bad;
        }
        $document = new \DOMDocument;
        $before = libxml_use_internal_errors(true);
        $read = $document->loadXML($text, LIBXML_NONET);
        libxml_clear_errors();
        libxml_use_internal_errors($before);

        return $read && $document->documentElement !== null ? $document->documentElement : throw $bad;
    }

    /** @return list<\DOMElement> */
    private static function children(?\DOMElement $of, string $name): array
    {
        $found = [];
        foreach ($of?->childNodes ?? [] as $node) {
            $node instanceof \DOMElement && $node->localName === $name && $found[] = $node;
        }

        return $found;
    }

    private static function word(?\DOMElement $of, string $name): string
    {
        return isset(self::children($of, $name)[0]) ? self::children($of, $name)[0]->textContent : '';
    }

    // ------------------------------------------------------------------ where a request goes

    private function route(): Reply
    {
        if (! self::isOn($this->project)) {
            throw new Fail(403, 'AccessDenied', 'The S3 address of this project is switched off. It can be switched on in the dashboard under Storage, Settings.');
        }
        $this->door = new S3Door($this->project, $this->request);
        $this->caller = $this->door->caller;
        $method = $this->request->method;
        [$bucket, $key] = explode('/', substr($this->request->path, 1), 2) + ['', ''];
        $bucket = rawurldecode($bucket);
        $key = rawurldecode($key);
        // Clients name what they mean by a word in the query
        $words = array_filter(array_column($this->request->pairs(), 0), fn ($word) => ! str_starts_with(strtolower($word), 'x-amz-') && $word !== 'x-id');
        $has = fn (string $word) => in_array($word, $words, true);
        foreach (['acl', 'policy', 'policyStatus', 'cors', 'lifecycle', 'website', 'logging', 'notification', 'replication', 'encryption', 'object-lock', 'ownershipControls', 'publicAccessBlock', 'requestPayment', 'accelerate', 'analytics', 'inventory', 'metrics', 'intelligent-tiering', 'versions', 'torrent', 'restore', 'select', 'retention', 'legal-hold', 'attributes'] as $word) {
            if ($has($word)) {
                throw self::missing("\"{$word}\"");
            }
        }
        if ($has('versionId') && $this->request->param('versionId') !== 'null') {
            throw self::missing('Reading or deleting one version by its number');
        }
        if ($this->door->given('x-amz-server-side-encryption-customer-algorithm') !== '') {
            throw self::missing('A key of your own for each file');
        }
        if ($bucket === '') {
            return $method === 'GET' ? $this->list() : throw new Fail(405, 'MethodNotAllowed', 'The specified method is not allowed against this resource.');
        }
        $what = $method.($key === '' ? ' bucket' : ' file');
        foreach (['location', 'versioning', 'uploads', 'uploadId', 'delete', 'tagging'] as $word) {
            if ($has($word)) {
                $what .= " {$word}";
                break;
            }
        }

        return match ($what) {
            'GET bucket' => $this->files($bucket, $this->request->param('list-type') === '2'),
            'HEAD bucket' => $this->bucket($bucket),
            'PUT bucket' => $this->make($bucket),
            'DELETE bucket' => $this->unmake($bucket),
            'GET bucket location' => $this->bucket($bucket, fn () => self::answer('LocationConstraint', [])),
            'GET bucket versioning' => $this->bucket($bucket, fn ($row) => self::answer('VersioningConfiguration', $row['versioning_status'] === 'DISABLED' ? [] : ['Status' => $row['versioning_status'] === 'ENABLED' ? 'Enabled' : 'Suspended'])),
            'PUT bucket versioning' => $this->versioning($bucket),
            'GET bucket uploads' => $this->uploads($bucket),
            'POST bucket delete' => $this->removeMany($bucket),
            'GET file', 'HEAD file' => $this->get($bucket, self::name($key)),
            'GET file tagging' => $this->tags($bucket, self::name($key)),
            'PUT file' => $this->door->given('x-amz-copy-source') === '' ? $this->put($bucket, $key) : $this->copy($bucket, self::name($key)),
            'DELETE file' => $this->remove($bucket, self::name($key)),
            'POST file uploads' => $this->begin($bucket, self::name($key)),
            'PUT file uploadId' => $this->part($bucket, self::name($key)),
            'GET file uploadId' => $this->parts($bucket, self::name($key)),
            'POST file uploadId' => $this->complete($bucket, self::name($key)),
            'DELETE file uploadId' => $this->abort($bucket, self::name($key)),
            default => throw self::missing('This request'),
        };
    }

    private static function missing(string $what): Fail
    {
        return new Fail(501, 'NotImplemented', "{$what} is not available at this S3 address");
    }

    /** What a file is called inside, for the key that a program knows */
    private static function name(string $key): string
    {
        $name = str_ends_with($key, '/') ? $key.self::FOLDER : $key;
        if ($name !== Objects::name($name)) {
            throw new Fail(400, 'InvalidArgument', "Invalid key: {$key}");
        }

        return $name;
    }

    private static function key(string $name): string
    {
        return str_ends_with($name, '/'.self::FOLDER) ? substr($name, 0, -strlen(self::FOLDER)) : $name;
    }

    // ------------------------------------------------------------------ buckets

    private function list(): Reply
    {
        $rows = $this->buckets->visible($this->caller);

        return self::answer('ListAllMyBucketsResult', ['Owner' => $this->owner(), 'Buckets' => ['Bucket' => array_map(fn ($row) => ['Name' => $row['id'], 'CreationDate' => self::moment($row['created_at'])], $rows)]]);
    }

    private function owner(): array
    {
        return ['ID' => $this->project->ref(), 'DisplayName' => $this->project->ref()];
    }

    private static function moment(?string $time): string
    {
        return gmdate('Y-m-d\TH:i:s.000\Z', Time::unix($time) ?? 0);
    }

    /** The bucket, when the caller may know of it or of the files in it */
    private function home(string $id): array
    {
        return $this->buckets->find($id) ?? throw Buckets::missing();
    }

    private function bucket(string $id, ?\Closure $answer = null): Reply
    {
        $row = $this->buckets->visible($this->caller, $id)[0] ?? throw Buckets::missing();

        return $answer === null ? new Reply(200, '', ['x-amz-bucket-region' => $this->door->region]) : $answer($row);
    }

    private function make(string $id): Reply
    {
        // It says in which region the bucket should be, and there is one alone
        $this->sent();
        $acl = $this->door->given('x-amz-acl');
        try {
            $this->buckets->create($this->caller, ['id' => $id, 'public' => str_starts_with($acl, 'public-read')]);
        } catch (Fail $fail) {
            throw match ($fail->errorCode) {
                'Duplicate' => new Fail(409, 'BucketAlreadyOwnedByYou', 'Your previous request to create the named bucket succeeded and you already own it.'),
                'Invalid Input' => new Fail(400, 'InvalidBucketName', 'The specified bucket is not valid.'),
                default => $fail,
            };
        }

        return new Reply(200, '', ['location' => '/'.rawurlencode($id)]);
    }

    private function unmake(string $id): Reply
    {
        $this->home($id);
        $begun = $this->own->all('storage.s3_multipart_uploads', ['bucket_id' => $id]);
        try {
            $this->buckets->delete($this->caller, $id);
        } catch (Fail $fail) {
            throw $fail->status === 409 ? new Fail(409, 'BucketNotEmpty', 'The bucket you tried to delete is not empty') : $fail;
        }
        foreach ($begun as $row) {
            self::forget($this->project, $row['id']);
        }

        return Reply::none();
    }

    private function versioning(string $id): Reply
    {
        $status = ['Enabled' => 'ENABLED', 'Suspended' => 'SUSPENDED'][self::word($this->sent(), 'Status')] ?? throw new Fail(400, 'MalformedXML', 'The status is Enabled or Suspended');
        $this->buckets->update($this->caller, $id, ['versioning_status' => $status]);

        return new Reply(200);
    }

    // ------------------------------------------------------------------ lists

    private function number(string $name, int $usual, int $most): int
    {
        $value = $this->request->param($name, (string) $usual);
        if (! preg_match('/^\d{1,10}$/D', $value)) {
            throw new Fail(400, 'InvalidArgument', "Argument {$name} must be an integer between 0 and 2147483647");
        }

        return min($most, (int) $value);
    }

    /** @return array{0:\Closure(string):string,1:?string} how names are written, and the word for it */
    private function writing(): array
    {
        $type = $this->request->param('encoding-type');
        if ($type !== null && $type !== 'url') {
            throw new Fail(400, 'InvalidArgument', 'Invalid Encoding Method specified in Request');
        }

        return $type === null ? [fn (string $text) => $text, null] : [fn (string $text) => str_replace('%2F', '/', rawurlencode($text)), 'url'];
    }

    private function files(string $bucket, bool $second): Reply
    {
        $this->home($bucket);
        [$write, $type] = $this->writing();
        $prefix = $this->request->param('prefix', '');
        $delimiter = $this->request->param('delimiter', '');
        $most = $this->number('max-keys', 1000, 1000);
        $start = $second ? $this->request->param('start-after', '') : $this->request->param('marker', '');
        $token = $second ? $this->request->param('continuation-token') : null;
        $after = $start;
        if ($token !== null) {
            $after = base64_decode(strtr($token, '-_', '+/'), true) ?: throw new Fail(400, 'InvalidArgument', 'The continuation token provided is incorrect');
        } elseif (str_ends_with($after, '/')) {
            // The end of the last list: a folder with all that is in it, or the folder's own entry
            $after .= $delimiter !== '' && str_ends_with($after, $delimiter) && $after !== $prefix ? Objects::END : self::FOLDER;
        }
        foreach ([$prefix, $delimiter, $after] as $text) {
            if (! mb_check_encoding($text, 'UTF-8') || str_contains($text, "\0")) {
                throw new Fail(400, 'InvalidArgument', 'The names are not written in UTF-8');
            }
        }
        [$found, $more] = $most === 0 ? [[], false] : $this->objects->walk($this->caller, $bucket, $prefix, $after, $most, $delimiter);
        $ids = array_column($found, 'id');
        $rows = $ids === [] ? [] : array_column($this->own->all('storage.objects', ['id' => $ids]), null, 'id');
        $contents = $folders = [];
        $owner = ! $second || $this->request->param('fetch-owner') === 'true' ? ['Owner' => $this->owner()] : [];
        foreach ($found as $item) {
            if (isset($item['folder'])) {
                $folders[] = ['Prefix' => $write($item['folder'])];
            } elseif (isset($rows[$item['id']])) {
                $about = Json::arrays($rows[$item['id']]['metadata']);
                $contents[] = ['Key' => $write(self::key($item['name'])), 'LastModified' => self::moment($rows[$item['id']]['updated_at']), 'ETag' => $about['eTag'] ?? '', 'Size' => $about['size'] ?? 0, 'StorageClass' => 'STANDARD'] + $owner;
            }
        }
        $end = end($found);
        $fields = ['Name' => $bucket, 'Prefix' => $write($prefix), 'Delimiter' => $delimiter === '' ? null : $write($delimiter), 'MaxKeys' => $most, 'EncodingType' => $type, 'IsTruncated' => $more];
        $fields += $second
            ? ['KeyCount' => count($found), 'ContinuationToken' => $token, 'StartAfter' => $start === '' ? null : $write($start), 'NextContinuationToken' => $more ? rtrim(strtr(base64_encode(isset($end['folder']) ? $end['folder'].Objects::END : $end['name']), '+/', '-_'), '=') : null]
            : ['Marker' => $write($start), 'NextMarker' => $more ? $write($end['folder'] ?? self::key($end['name'])) : null];

        return self::answer('ListBucketResult', $fields + ['Contents' => $contents, 'CommonPrefixes' => $folders]);
    }

    // ------------------------------------------------------------------ one file

    /** Answers a request that asks only for a file that is, or is not, as the program knows it */
    private function agree(array $row, string $prefix = ''): void
    {
        $etag = trim((string) (Json::arrays($row['metadata'])['eTag'] ?? ''), '"');
        $at = Time::unix($row['updated_at']);
        $said = fn (string $name) => $this->door->given($prefix.$name);
        $in = fn (string $list) => $list === '*' || in_array($etag, array_map(fn ($one) => trim(preg_replace('#^\s*W/#', '', $one), " \""), explode(',', $list)), true);
        $since = fn (string $name) => $said($name) === '' ? false : strtotime($said($name));
        if ($said('if-match') !== '' ? ! $in($said('if-match')) : ($since('if-unmodified-since') !== false && $at > $since('if-unmodified-since'))) {
            throw new Fail(412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
        }
        if ($said('if-none-match') !== '' ? $in($said('if-none-match')) : ($since('if-modified-since') !== false && $at <= $since('if-modified-since'))) {
            throw $prefix === '' ? new Fail(304, 'NotModified', 'Not Modified', headers: ['etag' => "\"{$etag}\"", 'last-modified' => gmdate('D, d M Y H:i:s', $at).' GMT']) : new Fail(412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold');
        }
    }

    private function find(string $bucket, string $name): array
    {
        $this->home($bucket);

        return $this->objects->find($this->caller, $bucket, $name) ?? throw Objects::missing();
    }

    private function get(string $bucket, string $name): Reply
    {
        $row = $this->find($bucket, $name);
        $this->agree($row);
        if ((int) $this->request->param('partNumber', '1') > 1) {
            throw new Fail(416, 'InvalidPartNumber', 'The requested partnumber is not satisfiable');
        }
        $about = Json::arrays($row['metadata']);
        $file = $this->disk->open($row['version'], (int) ($about['size'] ?? 0));
        if ($file === null) {
            $this->project->host?->log('storage', 'error', 'A file is missing on the disk', ['object' => $row['id']]);
            throw Objects::missing();
        }
        $headers = ['content-type' => (string) ($about['mimetype'] ?? 'application/octet-stream'), 'etag' => (string) ($about['eTag'] ?? ''), 'last-modified' => gmdate('D, d M Y H:i:s', Time::unix($row['updated_at'])).' GMT', 'cache-control' => (string) ($about['cacheControl'] ?? 'no-cache')];
        foreach (['content-type', 'content-disposition', 'cache-control', 'content-language', 'expires'] as $header) {
            $value = $this->request->param("response-{$header}", '');
            $value === '' || $headers[$header] = preg_replace('/[\x00-\x1f\x7f]/', '', $value);
        }
        foreach ($row['user_metadata'] === null ? [] : Json::arrays($row['user_metadata']) as $key => $value) {
            $value = is_scalar($value) ? (is_bool($value) ? ($value ? 'true' : 'false') : (string) $value) : Json::encode($value);
            preg_match('/^[A-Za-z0-9._-]+$/D', (string) $key) && preg_match('/^[\x20-\x7e]*$/D', $value) ? $headers['x-amz-meta-'.strtolower($key)] = $value : $headers['x-amz-missing-meta'] = (string) (1 + (int) ($headers['x-amz-missing-meta'] ?? 0));
        }
        $reply = Sending::reply($this->request, $file[0], $headers, $file[1]);
        if ($this->request->method === 'HEAD') {
            $reply->body = '';
        }

        return $reply;
    }

    private function tags(string $bucket, string $name): Reply
    {
        $this->find($bucket, $name);

        // Tags are not kept. Programs ask for them before they copy a file.
        return self::answer('Tagging', ['TagSet' => ['']]);
    }

    /** What a program says about a file that it sends. @return array{0:string,1:string,2:?\stdClass} kind, how long it may be kept, and its own words */
    private function about(string $name): array
    {
        $own = [];
        foreach ([...array_map(fn ($key, $value) => [$key, $value], array_keys($this->request->headers), $this->request->headers), ...$this->request->pairs()] as [$key, $value]) {
            if (str_starts_with(strtolower($key), 'x-amz-meta-') && mb_check_encoding($value, 'UTF-8')) {
                $own[substr(strtolower($key), 11)] = $value;
            }
        }
        if (strlen(implode('', $own).implode('', array_keys($own))) > 8192) {
            throw new Fail(400, 'MetadataTooLarge', 'Your metadata headers exceed the maximum allowed metadata size');
        }
        $type = Api::type($this->request->header('content-type'), $name);

        return [$type, $this->request->header('cache-control'), $own === [] ? null : (object) $own];
    }

    /** @return bool whether a file that is there already may be replaced */
    private function replaces(string $bucket, string $name): bool
    {
        if ($this->request->header('if-none-match') === '*') {
            return false;
        }
        $match = $this->request->header('if-match');
        if ($match !== '') {
            $this->agree($this->objects->find($this->caller, $bucket, $name) ?? throw Objects::missing());
        }

        return true;
    }

    /** Runs a write, and says in S3's words that the file is there already */
    private function write(\Closure $write): mixed
    {
        try {
            return $write();
        } catch (Fail $fail) {
            throw $fail->errorCode === 'Duplicate' ? new Fail(412, 'PreconditionFailed', 'At least one of the pre-conditions you specified did not hold') : $fail;
        }
    }

    /** Takes the body into a file. @return array{0:string,1:int,2:string} its path, its size and its MD5 */
    private function take(string $path, int $most): array
    {
        $file = fopen($path, 'wb') ?: throw new Fail(500, 'InternalError', 'The folder for files cannot be written. Check its permissions.');
        $sum = hash_init('md5');
        try {
            $size = $this->door->read($most, function (string $part) use ($file, $sum) {
                hash_update($sum, $part);
                if (fwrite($file, $part) !== strlen($part)) {
                    throw new Fail(507, 'InsufficientStorage', 'There is no room left on this server');
                }
            });
            if (! fclose($file)) {
                throw new Fail(507, 'InsufficientStorage', 'There is no room left on this server');
            }
        } catch (\Throwable $error) {
            is_resource($file) && fclose($file);
            @unlink($path);
            throw $error;
        }

        return [$path, $size, hash_final($sum)];
    }

    private function limit(array $home, int $size): int
    {
        $most = (new Api($this->project))->limit($home);
        if ($size > $most) {
            throw new Fail(400, 'EntityTooLarge', 'Your proposed upload exceeds the maximum allowed object size.');
        }

        return $most;
    }

    private function put(string $bucket, string $key): Reply
    {
        $name = self::name($key);
        $home = $this->home($bucket);
        $most = $this->limit($home, (int) ($this->door->given('x-amz-decoded-content-length') ?: $this->request->header('content-length')));
        $upsert = $this->replaces($bucket, $name);
        [$type, $cache, $own] = $this->about($name);
        $name === $key ? Api::checkType($home, $type) : $most = 0;
        // Whoever may not write here does not get to fill the disk either
        $this->write(fn () => $this->objects->mayWrite($this->caller, $bucket, $name, $upsert));
        [$path, $size, $sum] = $this->take($this->disk->temporary(), $most);
        $row = $this->keep($bucket, $name, $path, Api::describe($path, $size, $type, $cache, $sum), $own, $upsert);

        return new Reply(200, '', ['etag' => Json::arrays($row['metadata'])['eTag']]);
    }

    private function keep(string $bucket, string $name, string $path, array $about, mixed $own, bool $upsert): array
    {
        $version = Uuid::v4();
        $this->disk->keep($path, $version);
        try {
            return $this->write(fn () => $this->objects->write($this->caller, $bucket, $name, $version, $about, $own, $upsert));
        } catch (\Throwable $error) {
            $this->disk->undo($version);
            throw $error;
        }
    }

    /** The file that a request copies from */
    private function source(): array
    {
        $said = explode('?', $this->door->given('x-amz-copy-source'), 2);
        [$bucket, $key] = array_map(rawurldecode(...), explode('/', ltrim($said[0], '/'), 2)) + ['', ''];
        if (isset($said[1]) && $said[1] !== 'versionId=null') {
            throw self::missing('Copying one version by its number');
        }
        if ($bucket === '' || $key === '') {
            throw new Fail(400, 'InvalidArgument', 'Copy Source must mention the source bucket and key: sourcebucket/sourcekey');
        }
        $row = $this->find($bucket, self::name($key));
        $this->agree($row, 'x-amz-copy-source-');

        return $row;
    }

    private function copy(string $bucket, string $name): Reply
    {
        $row = $this->source();
        $home = $this->home($bucket);
        $about = Json::arrays($row['metadata']);
        $own = null;
        if (strtoupper($this->door->given('x-amz-metadata-directive')) === 'REPLACE') {
            [$type, $cache, $own] = $this->about($name);
            $about = ['mimetype' => $type, 'cacheControl' => Api::describe('', 0, '', $cache, '')['cacheControl']] + $about;
            $own ??= new \stdClass;
        } elseif ($row['bucket_id'] === $bucket && $row['name'] === $name) {
            throw new Fail(400, 'InvalidRequest', 'This copy request is illegal because it is trying to copy an object to itself without changing the object\'s metadata.');
        }
        Api::checkType($home, (string) ($about['mimetype'] ?? ''));
        $this->limit($home, (int) ($about['size'] ?? 0));
        $new = $this->write(fn () => $this->objects->copy($this->caller, $row['bucket_id'], $row['name'], $bucket, $name, $this->replaces($bucket, $name), null, $about, $own));

        return self::answer('CopyObjectResult', ['LastModified' => self::moment($new['updated_at']), 'ETag' => $about['eTag'] ?? '']);
    }

    private function remove(string $bucket, string $name): Reply
    {
        $this->home($bucket);
        if ($this->objects->remove($this->caller, $bucket, [$name]) === [] && $this->objects->find($this->caller, $bucket, $name) !== null) {
            throw Objects::denied();
        }

        return Reply::none();
    }

    private function removeMany(string $bucket): Reply
    {
        $this->home($bucket);
        $sent = $this->sent();
        $keys = array_map(fn ($one) => self::word($one, 'Key'), self::children($sent, 'Object'));
        if ($keys === [] || count($keys) > 1000) {
            throw new Fail(400, 'MalformedXML', 'The XML names between 1 and 1000 files');
        }
        $names = $errors = $gone = [];
        foreach ($keys as $key) {
            try {
                $names[$key] = self::name($key);
            } catch (Fail $fail) {
                $errors[] = ['Key' => $key, 'Code' => 'InvalidArgument', 'Message' => $fail->getMessage()];
            }
        }
        $removed = array_column($this->objects->remove($this->caller, $bucket, array_values($names)), null, 'name');
        foreach ($names as $key => $name) {
            // Whoever cannot see a file learns nothing about it
            if (isset($removed[$name]) || $this->caller->isService() || $this->objects->find($this->caller, $bucket, $name) === null) {
                $gone[] = ['Key' => (string) $key];
            } else {
                $errors[] = ['Key' => (string) $key, 'Code' => 'AccessDenied', 'Message' => 'Access Denied'];
            }
        }

        return self::answer('DeleteResult', ['Deleted' => self::word($sent, 'Quiet') === 'true' ? [] : $gone, 'Error' => $errors]);
    }

    // ------------------------------------------------------------------ files that come in parts

    private function begin(string $bucket, string $name): Reply
    {
        $home = $this->home($bucket);
        $this->door->text();
        [$type, $cache, $own] = $this->about($name);
        Api::checkType($home, $type);
        $this->write(fn () => $this->objects->mayWrite($this->caller, $bucket, $name, true));
        $id = Uuid::v4();
        $this->own->insert('storage.s3_multipart_uploads', [
            'id' => $id, 'bucket_id' => $bucket, 'name' => $name, 'name_hash' => Objects::hash($name), 'metadata' => Json::encode(['type' => $type, 'cache' => $cache]), 'user_metadata' => $own === null ? null : Json::encode($own),
            'caller' => Json::encode($this->me()), 'expires_at' => Time::in(self::REST),
        ]);

        return self::answer('InitiateMultipartUploadResult', ['Bucket' => $bucket, 'Key' => self::key($name), 'UploadId' => $id]);
    }

    private function me(): array
    {
        return ['role' => $this->caller->role, 'sub' => $this->caller->claims['sub'] ?? null];
    }

    private function upload(string $bucket, string $name): ?array
    {
        $id = Uuid::normal($this->request->param('uploadId', ''));
        $row = $id === null ? null : $this->own->one('storage.s3_multipart_uploads', ['id' => $id]);
        // Only whoever began it goes on with it, apart from the owner
        if ($row === null || $row['bucket_id'] !== $bucket || $row['name'] !== $name || Time::unix($row['expires_at']) < time() || (! $this->caller->isService() && Json::arrays($row['caller']) != $this->me())) {
            return null;
        }

        return $row;
    }

    private static function noUpload(): Fail
    {
        return new Fail(404, 'NoSuchUpload', 'The specified upload does not exist. The upload ID may be invalid, or the upload may have been aborted or completed.');
    }

    private function piece(string $file): string
    {
        return $this->disk->folder('uploads').'/'.$file;
    }

    private function part(string $bucket, string $name): Reply
    {
        $row = $this->upload($bucket, $name) ?? throw self::noUpload();
        $number = $this->number('partNumber', 0, PHP_INT_MAX);
        if ($number < 1 || $number > 10_000) {
            throw new Fail(400, 'InvalidArgument', 'Part number must be an integer between 1 and 10000, inclusive');
        }
        $there = (int) $this->project->db->value($this->project->sql('select coalesce(sum(size), 0) from {storage.s3_multipart_uploads_parts} where upload_id = ? and part_number <> ?'), [$row['id'], $number]);
        $most = $this->limit($this->home($bucket), $there + (int) ($this->door->given('x-amz-decoded-content-length') ?: $this->request->header('content-length'))) - $there;
        $file = Uuid::v4();
        $copied = $this->door->given('x-amz-copy-source') !== '';
        [$path, $size, $sum] = $copied ? $this->cut($this->piece($file), $most) : $this->take($this->piece($file), $most);
        try {
            $old = $this->project->db->transaction(function () use ($row, $number, $file, $size, $sum) {
                // The row of the upload is what two that send the same part wait at
                $this->project->db->one($this->project->sql('select id from {storage.s3_multipart_uploads} where id = ? for update'), [$row['id']]) ?? throw self::noUpload();
                $match = ['upload_id' => $row['id'], 'part_number' => $number];
                $old = $this->own->one('storage.s3_multipart_uploads_parts', $match);
                $set = ['file' => $file, 'size' => $size, 'etag' => $sum, 'created_at' => Time::now()];
                $old === null ? $this->own->insert('storage.s3_multipart_uploads_parts', $match + $set) : $this->own->update('storage.s3_multipart_uploads_parts', $match, $set);
                $this->own->update('storage.s3_multipart_uploads', ['id' => $row['id']], ['expires_at' => Time::in(self::REST)]);

                return $old;
            });
        } catch (\Throwable $error) {
            @unlink($path);
            throw $error;
        }
        $old === null || @unlink($this->piece($old['file']));

        return $copied ? self::answer('CopyPartResult', ['LastModified' => self::moment(Time::now()), 'ETag' => "\"{$sum}\""]) : new Reply(200, '', ['etag' => "\"{$sum}\""]);
    }

    /** A part that is a piece of a file which is here already. @return array{0:string,1:int,2:string} */
    private function cut(string $to, int $most): array
    {
        $row = $this->source();
        [$path, $passing] = $this->disk->local($row['version']) ?? throw Objects::missing();
        try {
            return $this->slice($path, $to, $most);
        } finally {
            $passing && @unlink($path);
        }
    }

    private function slice(string $path, string $to, int $most): array
    {
        $size = (int) @filesize($path);
        [$start, $end] = [0, $size - 1];
        $range = $this->door->given('x-amz-copy-source-range');
        if ($range !== '') {
            if (! preg_match('/^bytes=(\d{1,18})-(\d{1,18})$/D', $range, $m) || (int) $m[1] > (int) $m[2] || (int) $m[2] >= $size) {
                throw new Fail(400, 'InvalidArgument', 'The x-amz-copy-source-range value must be of the form bytes=first-last where first and last are the zero-based offsets of the first and last bytes to copy');
            }
            [$start, $end] = [(int) $m[1], (int) $m[2]];
        }
        $length = $end - $start + 1;
        if ($length > $most) {
            throw new Fail(400, 'EntityTooLarge', 'Your proposed upload exceeds the maximum allowed object size.');
        }
        $file = fopen($to, 'wb') ?: throw new Fail(500, 'InternalError', 'The folder for files cannot be written. Check its permissions.');
        $whole = self::add($path, $file, $start, $length);
        if (! fclose($file) || ! $whole) {
            @unlink($to);
            throw new Fail(507, 'InsufficientStorage', 'There is no room left on this server');
        }

        return [$to, $length, md5_file($to)];
    }

    /** @param resource $to */
    private static function add(string $from, $to, int $start, int $length): bool
    {
        $file = @fopen($from, 'rb');
        if ($file === false) {
            return false;
        }
        $done = stream_copy_to_stream($file, $to, $length, $start);
        fclose($file);

        return $done === $length;
    }

    /** @return list<array{0:int,1:string}> number and MD5 of the parts that a program names */
    private function named(): array
    {
        $parts = array_map(fn ($one) => [(int) self::word($one, 'PartNumber'), strtolower(trim(self::word($one, 'ETag'), " \t\r\n\""))], self::children($this->sent(), 'Part'));
        if ($parts === [] || count($parts) > 10_000) {
            throw new Fail(400, 'MalformedXML', 'The XML names between 1 and 10000 parts');
        }
        foreach ($parts as $index => [$number]) {
            if ($index > 0 && $number <= $parts[$index - 1][0]) {
                throw new Fail(400, 'InvalidPartOrder', 'The list of parts was not in ascending order. The parts list must be specified in order by part number.');
            }
        }

        return $parts;
    }

    private function complete(string $bucket, string $name): Reply
    {
        $home = $this->home($bucket);
        $named = $this->named();
        $sums = implode('', array_column($named, 1));
        $etag = (preg_match('/^([0-9a-f]{32})+$/D', $sums) ? md5(hex2bin($sums)) : throw new Fail(400, 'InvalidPart', 'One or more of the specified parts could not be found.')).'-'.count($named);
        $done = fn () => self::answer('CompleteMultipartUploadResult', ['Location' => $this->project->url().'/storage/v1/s3/'.rawurlencode($bucket).'/'.str_replace('%2F', '/', rawurlencode(self::key($name))), 'Bucket' => $bucket, 'Key' => self::key($name), 'ETag' => "\"{$etag}\""]);
        $row = $this->upload($bucket, $name);
        if ($row === null) {
            // Asked a second time, because the first answer was lost on the way
            $there = $this->objects->find($this->caller, $bucket, $name);

            return $there !== null && (Json::arrays($there['metadata'])['eTag'] ?? '') === "\"{$etag}\"" ? $done() : throw self::noUpload();
        }
        $upsert = $this->replaces($bucket, $name);
        // One at a time puts it together
        $mine = $this->project->db->exec($this->project->sql('update {storage.s3_multipart_uploads} set completing_until = ?, expires_at = ? where id = ? and (completing_until is null or completing_until < ?)'), [Time::in(3600), Time::in(self::REST), $row['id'], Time::now()]);
        if ($mine !== 1) {
            throw new Fail(409, 'OperationAborted', 'A conflicting conditional operation is currently in progress against this resource. Try again.');
        }
        ignore_user_abort(true);
        @set_time_limit(0);
        $path = null;
        try {
            $parts = array_column($this->own->all('storage.s3_multipart_uploads_parts', ['upload_id' => $row['id']]), null, 'part_number');
            $size = 0;
            foreach ($named as [$number, $sum]) {
                if (($parts[$number]['etag'] ?? '') !== $sum) {
                    throw new Fail(400, 'InvalidPart', 'One or more of the specified parts could not be found. The part may not have been uploaded, or the specified entity tag may not match the part\'s entity tag.');
                }
                $size += (int) $parts[$number]['size'];
            }
            $this->limit($home, $size);
            $path = $this->disk->temporary();
            $file = fopen($path, 'wb');
            foreach ($named as [$number]) {
                if (! self::add($this->piece($parts[$number]['file']), $file, 0, (int) $parts[$number]['size'])) {
                    throw new Fail(507, 'InsufficientStorage', 'The parts could not be put together. There may be no room left on this server.');
                }
            }
            if (! fclose($file)) {
                throw new Fail(507, 'InsufficientStorage', 'There is no room left on this server');
            }
            $about = Json::arrays($row['metadata']);
            $this->keep($bucket, $name, $path, Api::describe($path, $size, $about['type'], $about['cache'], $etag), $row['user_metadata'] === null ? null : Json::decode($row['user_metadata']), $upsert);
        } catch (\Throwable $error) {
            $path === null || @unlink($path);
            $this->own->update('storage.s3_multipart_uploads', ['id' => $row['id']], ['completing_until' => null]);
            throw $error;
        }
        self::forget($this->project, $row['id']);

        return $done();
    }

    private function abort(string $bucket, string $name): Reply
    {
        $row = $this->upload($bucket, $name) ?? throw self::noUpload();
        self::forget($this->project, $row['id']);

        return Reply::none();
    }

    /** Lets go of an upload and its parts */
    public static function forget(Project $project, string $id): void
    {
        $own = new Own($project);
        $files = array_column($own->all('storage.s3_multipart_uploads_parts', ['upload_id' => $id]), 'file');
        $own->delete('storage.s3_multipart_uploads', ['id' => $id]);
        foreach ($files as $file) {
            @unlink($project->path('uploads')."/{$file}");
        }
    }

    private function parts(string $bucket, string $name): Reply
    {
        $row = $this->upload($bucket, $name) ?? throw self::noUpload();
        $most = $this->number('max-parts', 1000, 1000);
        $after = $this->number('part-number-marker', 0, 10_000);
        $rows = $this->project->db->all($this->project->sql('select * from {storage.s3_multipart_uploads_parts} where upload_id = ? and part_number > ? order by part_number limit '.($most + 1)), [$row['id'], $after]);
        $shown = array_slice($rows, 0, $most);

        return self::answer('ListPartsResult', ['Bucket' => $bucket, 'Key' => self::key($name), 'UploadId' => $row['id'], 'Initiator' => $this->owner(), 'Owner' => $this->owner(), 'StorageClass' => 'STANDARD', 'PartNumberMarker' => $after, 'NextPartNumberMarker' => $shown === [] ? 0 : end($shown)['part_number'], 'MaxParts' => $most, 'IsTruncated' => count($rows) > $most,
            'Part' => array_map(fn ($part) => ['PartNumber' => $part['part_number'], 'LastModified' => self::moment($part['created_at']), 'ETag' => "\"{$part['etag']}\"", 'Size' => $part['size']], $shown)]);
    }

    /** The uploads under way. The owner sees all, others their own. */
    private function uploads(string $bucket): Reply
    {
        $this->home($bucket);
        [$write, $type] = $this->writing();
        $most = max(1, $this->number('max-uploads', 1000, 1000));
        $prefix = $this->request->param('prefix', '');
        $rows = array_filter($this->own->all('storage.s3_multipart_uploads', ['bucket_id' => $bucket]), fn ($row) => str_starts_with($row['name'], $prefix) && Time::unix($row['expires_at']) >= time() && ($this->caller->isService() || Json::arrays($row['caller']) == $this->me()));
        usort($rows, fn ($a, $b) => strcmp($a['name'], $b['name']) ?: strcmp($a['id'], $b['id']));
        $marker = [$this->request->param('key-marker', ''), $this->request->param('upload-id-marker', '')];
        $rows = array_values(array_filter($rows, fn ($row) => $marker[0] === '' || (strcmp(self::key($row['name']), $marker[0]) ?: ($marker[1] === '' ? 0 : strcmp($row['id'], $marker[1]))) > 0));
        $shown = array_slice($rows, 0, $most);
        $end = end($shown);

        return self::answer('ListMultipartUploadsResult', ['Bucket' => $bucket, 'KeyMarker' => $write($marker[0]), 'UploadIdMarker' => $marker[1], 'NextKeyMarker' => $end === false ? '' : $write(self::key($end['name'])), 'NextUploadIdMarker' => $end === false ? '' : $end['id'], 'Prefix' => $write($prefix), 'EncodingType' => $type, 'MaxUploads' => $most, 'IsTruncated' => count($rows) > $most,
            'Upload' => array_map(fn ($row) => ['Key' => $write(self::key($row['name'])), 'UploadId' => $row['id'], 'Initiator' => $this->owner(), 'Owner' => $this->owner(), 'StorageClass' => 'STANDARD', 'Initiated' => self::moment($row['created_at'])], $shown)]);
    }
}
