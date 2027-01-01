<?php

namespace Socket\Core\Support;

use Socket\Core\Fail;

/** A bucket at another company, or on another server, that speaks S3. Whoever owns the project chose it. */
final class Bucket
{
    /** A part of a large file. It is held in memory while it is on its way. */
    private const PART = 8 * 1024 * 1024;

    /**
     * @param  string  $home  the project's own address
     * @param  string  $folder  what stands before every name, with a "/" at its end, or ''
     */
    public function __construct(
        public readonly string $endpoint,
        public readonly string $region,
        public readonly string $bucket,
        private string $id,
        private string $secret,
        private bool $inPath,
        private string $folder,
        private string $home,
    ) {}

    /** Checks what a form says about a bucket. @return array{endpoint:string,region:string,bucket:string,id:string} */
    public static function check(array $input, string $home): array
    {
        $text = function (string $name, string $label, int $most) use ($input): string {
            $value = is_string($input[$name] ?? null) ? trim($input[$name]) : '';
            if ($value === '') {
                throw new Fail(400, 'missing', "{$label} is missing");
            }
            if (strlen($value) > $most || preg_match('/[^\x21-\x7e]/', $value)) {
                throw new Fail(400, 'invalid', "{$label} is not valid");
            }

            return $value;
        };
        if (! function_exists('curl_init')) {
            throw new Fail(400, 'no_curl', 'This needs the PHP extension curl. Your hosting control panel can switch it on.');
        }
        $region = $text('region', 'The region', 64);
        $bucket = $text('bucket', 'The bucket name', 255);
        if (! preg_match('/^[A-Za-z0-9_-]+$/D', $region)) {
            throw new Fail(400, 'invalid', 'The region is not valid');
        }
        if (! preg_match('/^[A-Za-z0-9][A-Za-z0-9._-]+$/D', $bucket)) {
            throw new Fail(400, 'invalid', 'The bucket name is not valid');
        }
        $endpoint = is_string($input['endpoint'] ?? null) ? trim($input['endpoint']) : '';
        $endpoint = $endpoint === '' ? "https://s3.{$region}.amazonaws.com" : rtrim($endpoint, '/');
        if (! preg_match('#^https?://[^/?\#@\s]+(/[^?\#\s]*)?$#iD', $endpoint)) {
            throw new Fail(400, 'invalid', 'The address is not valid. It starts with https://');
        }
        $wrong = Outside::wrong($endpoint, $home);
        if ($wrong !== null) {
            throw new Fail(400, 'not_outside', $wrong);
        }
        if (Outside::readable($endpoint, $home)) {
            throw new Fail(400, 'not_https', 'The address has to start with https://, so that nobody reads the files on their way');
        }

        return ['endpoint' => $endpoint, 'region' => $region, 'bucket' => $bucket, 'id' => $text('accessKey', 'The access key', 256)];
    }

    private function url(string $key, string $query = ''): string
    {
        $base = $this->endpoint;
        if ($this->inPath) {
            $base .= '/'.$this->bucket;
        } else {
            $base = preg_replace('#^(https?://)#i', '$1'.$this->bucket.'.', $base);
        }

        return $base.($key === '' && $this->inPath ? '' : '/'.Aws4::path($key)).($query === '' ? '' : '?'.Aws4::query($query));
    }

    /** @return array{status:int,headers:array<string,string>,body:string,error:?string} */
    private function ask(string $method, string $key, string $query = '', ?string $body = null, array $headers = [], ?\Closure $into = null, bool $bare = false): array
    {
        $url = $this->url($bare ? $key : $this->folder.$key, $query);
        $long = $into !== null || strlen((string) $body) > 1_000_000;
        for ($try = 1; ; $try++) {
            $answer = Outside::request($method, $url, Aws4::headers($method, $url, $headers, $body === null ? Aws4::NOTHING : hash('sha256', $body), $this->id, $this->secret, $this->region) + ['user-agent' => 'Socket'] + ($body === null && in_array($method, ['PUT', 'POST'], true) ? ['content-length' => '0'] : []),
                $body, $long ? 3_600_000 : 60_000, 20_000_000, $this->home, $into, false);
            // A busy service asks to come back. What was read already cannot be taken back.
            if ($try === 3 || $into !== null || isset($answer['refused']) || ($answer['status'] !== 0 && $answer['status'] !== 429 && $answer['status'] < 500) || $answer['status'] === 501) {
                return $answer;
            }
            usleep($try * 700_000);
        }
    }

    /** What went wrong, for the owner to read */
    private function wrong(string $what, array $answer): Fail
    {
        $code = preg_match('#<Code>([^<]{1,100})</Code>#', $answer['body'], $m) ? $m[1] : '';
        $why = match (true) {
            $answer['status'] === 0 => 'it could not be reached: '.rtrim((string) $answer['error'], '.'),
            $code === 'InvalidAccessKeyId' => 'it does not know the access key',
            $code === 'SignatureDoesNotMatch' => 'the secret key does not fit the access key',
            $code === 'NoSuchBucket' => "there is no bucket called \"{$this->bucket}\"",
            $code === 'AccessDenied' || $answer['status'] === 403 => 'the access key may not do this',
            $code === 'RequestTimeTooSkewed' => 'the clock of this server is wrong',
            in_array($code, ['PermanentRedirect', 'AuthorizationHeaderMalformed', 'IllegalLocationConstraintException'], true) || intdiv($answer['status'], 100) === 3 => 'the region or the address is not the one of this bucket',
            default => "it answered with {$answer['status']}".($code === '' ? '' : " ({$code})"),
        };

        return new Fail(502, 'storage', "{$what}: {$why}.");
    }

    private function need(string $what, array $answer): array
    {
        return intdiv($answer['status'], 100) === 2 ? $answer : throw $this->wrong($what, $answer);
    }

    public function put(string $key, string $content): void
    {
        $this->need('The storage did not take a file', $this->ask('PUT', $key, '', $content, ['content-type' => 'application/octet-stream']));
    }

    /**
     * Sends a file whose content comes piece by piece, however large it is.
     *
     * @param  \Closure():string  $next  the next piece, or '' at the end
     * @param  int  $about  how large it is about, so that it does not come in too many parts
     */
    public function send(string $key, \Closure $next, int $about = 0): void
    {
        $most = max(self::PART, intdiv($about, 9000));
        $end = false;
        $take = function () use ($next, $most, &$end): string {
            static $left = '';
            while (! $end && strlen($left) < $most) {
                $piece = $next();
                $piece === '' ? $end = true : $left .= $piece;
            }
            $part = substr($left, 0, $most);
            $left = substr($left, $most);
            $end = $end && $left === '';

            return $part;
        };
        $part = $take();
        if ($end) {
            $this->put($key, $part);

            return;
        }
        $what = 'The storage did not take a file';
        $answer = $this->need($what, $this->ask('POST', $key, 'uploads=', null, ['content-type' => 'application/octet-stream']));
        $upload = 'uploadId='.rawurlencode(preg_match('#<UploadId>([^<]+)</UploadId>#', $answer['body'], $m) ? htmlspecialchars_decode($m[1], ENT_XML1 | ENT_QUOTES) : throw $this->wrong($what, $answer));
        try {
            $list = '';
            for ($number = 1; $part !== ''; $number++) {
                $etag = $this->need($what, $this->ask('PUT', $key, "partNumber={$number}&{$upload}", $part))['headers']['etag'] ?? '';
                $list .= "<Part><PartNumber>{$number}</PartNumber><ETag>".htmlspecialchars($etag, ENT_XML1 | ENT_QUOTES).'</ETag></Part>';
                $part = $take();
            }
            $answer = $this->need($what, $this->ask('POST', $key, $upload, "<CompleteMultipartUpload xmlns=\"http://s3.amazonaws.com/doc/2006-03-01/\">{$list}</CompleteMultipartUpload>", ['content-type' => 'application/xml']));
            // It may say that it goes well, and then that it did not
            if (str_contains($answer['body'], '<Error>')) {
                throw $this->wrong($what, $answer);
            }
        } catch (\Throwable $error) {
            $this->ask('DELETE', $key, $upload);
            throw $error;
        }
    }

    /** How large a file is, or null when it is not there */
    public function size(string $key): ?int
    {
        $answer = $this->ask('HEAD', $key);

        return $answer['status'] === 404 ? null : (int) ($this->need('The storage did not answer about a file', $answer)['headers']['content-length'] ?? 0);
    }

    /** A small file, or null when it is not there */
    public function get(string $key): ?string
    {
        $answer = $this->ask('GET', $key);

        return $answer['status'] === 404 && ! str_contains($answer['body'], 'NoSuchBucket') ? null : $this->need('The storage did not give a file', $answer)['body'];
    }

    /** @param \Closure(string):void $into @return bool whether it is there */
    public function read(string $key, \Closure $into, int $start = 0, ?int $length = null): bool
    {
        $range = $start === 0 && $length === null ? [] : ['range' => "bytes={$start}-".($length === null ? '' : $start + $length - 1)];
        $answer = $this->ask('GET', $key, '', null, $range, $into);
        if ($answer['status'] === 404 && ! str_contains($answer['body'], 'NoSuchBucket')) {
            return false;
        }
        $this->need('The storage did not give a file', $answer);

        return true;
    }

    public function delete(string $key): void
    {
        $answer = $this->ask('DELETE', $key);
        $answer['status'] === 404 || $this->need('The storage did not delete a file', $answer);
    }

    /** @param list<string> $keys */
    public function deleteMany(array $keys): void
    {
        foreach (array_chunk($keys, 1000) as $some) {
            $body = '<Delete xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Quiet>true</Quiet>'.implode('', array_map(fn ($key) => '<Object><Key>'.htmlspecialchars($this->folder.$key, ENT_XML1 | ENT_QUOTES).'</Key></Object>', $some)).'</Delete>';
            $answer = $this->ask('POST', '', 'delete=', $body, ['content-type' => 'application/xml', 'content-md5' => base64_encode(md5($body, true))], bare: true);
            if (intdiv($answer['status'], 100) !== 2) {
                // Not every service takes many at once
                array_map($this->delete(...), $some);
            } elseif (str_contains($answer['body'], '<Error>')) {
                throw $this->wrong('The storage did not delete a file', $answer);
            }
        }
    }

    /** Copies a file inside the bucket. @return bool whether it was there */
    public function copy(string $from, string $to): bool
    {
        $answer = $this->ask('PUT', $to, '', null, ['x-amz-copy-source' => '/'.$this->bucket.'/'.Aws4::path($this->folder.$from)]);
        if ($answer['status'] === 404) {
            return false;
        }
        $this->need('The storage did not copy a file', $answer);

        return ! str_contains($answer['body'], '<Error>') ?: throw $this->wrong('The storage did not copy a file', $answer);
    }

    /** @return \Generator<string,array{0:int,1:int}> names after the folder, with their size and when they came */
    public function list(string $prefix = '', string $after = ''): \Generator
    {
        $token = null;
        do {
            $answer = $this->need('The storage did not list its files', $this->ask('GET', '', 'list-type=2&encoding-type=url&prefix='.rawurlencode($this->folder.$prefix).($token === null ? ($after === '' ? '' : '&start-after='.rawurlencode($this->folder.$after)) : '&continuation-token='.rawurlencode($token)), bare: true));
            foreach (preg_split('/<Contents>/', $answer['body']) as $index => $part) {
                if ($index > 0 && preg_match('#<Key>([^<]*)</Key>#', $part, $key) && preg_match('#<Size>(\d+)</Size>#', $part, $size)) {
                    preg_match('#<LastModified>([^<]+)</LastModified>#', $part, $at);
                    yield substr(rawurldecode(htmlspecialchars_decode($key[1], ENT_XML1 | ENT_QUOTES)), strlen($this->folder)) => [(int) $size[1], strtotime($at[1] ?? '') ?: time()];
                }
            }
            $token = preg_match('#<IsTruncated>true</IsTruncated>#', $answer['body']) && preg_match('#<NextContinuationToken>([^<]+)</NextContinuationToken>#', $answer['body'], $m) ? htmlspecialchars_decode($m[1], ENT_XML1 | ENT_QUOTES) : null;
        } while ($token !== null);
    }

    /** Lets go of parts of files whose sending was cut off long ago */
    public function sweep(): void
    {
        $answer = $this->ask('GET', '', 'uploads=&prefix='.rawurlencode($this->folder), bare: true);
        foreach (preg_split('/<Upload>/', $answer['body']) as $index => $part) {
            if ($index > 0 && preg_match('#<Key>([^<]+)</Key>#', $part, $key) && preg_match('#<UploadId>([^<]+)</UploadId>#', $part, $id) && preg_match('#<Initiated>([^<]+)</Initiated>#', $part, $at) && strtotime($at[1]) < time() - 2 * 86_400) {
                $name = htmlspecialchars_decode($key[1], ENT_XML1 | ENT_QUOTES);
                str_starts_with($name, $this->folder) && $this->ask('DELETE', $name, 'uploadId='.rawurlencode(htmlspecialchars_decode($id[1], ENT_XML1 | ENT_QUOTES)), bare: true);
            }
        }
    }

    /** Puts a small file there, reads it back and removes it again */
    public function try(): void
    {
        $name = 'socket-test-'.bin2hex(random_bytes(8));
        $text = bin2hex(random_bytes(16));
        $this->put($name, $text);
        $back = $this->get($name);
        $this->delete($name);
        if ($back !== $text) {
            throw new Fail(502, 'storage', 'The storage took a test file and gave something else back');
        }
    }
}
