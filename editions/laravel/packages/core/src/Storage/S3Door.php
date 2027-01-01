<?php

namespace Socket\Core\Storage;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Aws4;
use Socket\Core\Support\Seal;

/**
 * Who a request to the S3 address comes from. An access key made in the dashboard may do everything. The project's
 * ID with the anon key and a user's token may do what the policies let that user do.
 */
final class S3Door
{
    /** Added on the way by proxies, or by a browser that cannot sign them */
    private const UNSIGNED = ['x-amz-content-sha256', 'x-amz-user-agent', 'x-amz-cf-id'];

    public Caller $caller;

    public string $region;

    /** What the body was said to be: its SHA-256, or a word for how it can be checked */
    public string $payload;

    private string $key;

    private string $scope;

    private string $time;

    private string $last;

    public function __construct(private Project $project, private Request $request)
    {
        $header = $request->header('authorization');
        if (str_starts_with($header, 'AWS4-HMAC-SHA256')) {
            preg_match_all('/(Credential|SignedHeaders|Signature)=([^,\s]+)/', $header, $m);
            $said = array_combine($m[1], $m[2]);
            $time = $request->header('x-amz-date');
            if ($time === '') {
                $at = strtotime($request->header('date'));
                $time = $at === false ? '' : gmdate('Ymd\THis\Z', $at);
            }
            $this->payload = $request->header('x-amz-content-sha256') ?: throw new Fail(400, 'InvalidRequest', 'Missing required header for this request: x-amz-content-sha256');
        } elseif ($request->param('X-Amz-Algorithm') === 'AWS4-HMAC-SHA256') {
            $said = ['Credential' => $request->param('X-Amz-Credential', ''), 'SignedHeaders' => $request->param('X-Amz-SignedHeaders', ''), 'Signature' => $request->param('X-Amz-Signature', '')];
            $time = $request->param('X-Amz-Date', '');
            $this->payload = $request->header('x-amz-content-sha256') ?: 'UNSIGNED-PAYLOAD';
        } else {
            throw new Fail(403, 'AccessDenied', 'This request is not signed. Use an S3 access key of this project, made in its dashboard under Storage, Settings.');
        }
        if (! preg_match('#^([^/]+)/(\d{8})/([\w-]*)/s3/aws4_request$#D', $said['Credential'] ?? '', $m) || ! preg_match('/^\d{8}T\d{6}Z$/D', $time) || ! str_starts_with($time, $m[2]) || ($said['Signature'] ?? '') === '') {
            throw new Fail(400, 'AuthorizationHeaderMalformed', 'The signature is not one of AWS Signature Version 4 for S3');
        }
        [, $id, $date, $this->region] = $m;
        $this->time = $time;
        $this->scope = "{$date}/{$this->region}/s3/aws4_request";
        $this->inTime($header === '' || ! str_starts_with($header, 'AWS4'));
        [$secret, $who] = $this->secret($id);
        $this->key = Aws4::key($secret, $date, $this->region, 's3');
        $this->last = $said['Signature'];
        if (! $this->fits(explode(';', strtolower($said['SignedHeaders'] ?? '')))) {
            throw new Fail(403, 'SignatureDoesNotMatch', 'The request signature we calculated does not match the signature you provided. Check your key and signing method.');
        }
        $this->caller = $who();
    }

    private function inTime(bool $link): void
    {
        $at = strtotime($this->time);
        if ($link) {
            $seconds = (int) $this->request->param('X-Amz-Expires', '0');
            if ($seconds < 1 || $seconds > 604_800) {
                throw new Fail(400, 'AuthorizationQueryParametersError', 'X-Amz-Expires is a number of seconds between 1 and 604800');
            }
            if ($at + $seconds < time() || $at > time() + 900) {
                throw new Fail(403, 'AccessDenied', 'Request has expired');
            }
        } elseif (abs($at - time()) > 900) {
            throw new Fail(403, 'RequestTimeTooSkewed', 'The difference between the request time and the current time is too large.');
        }
    }

    /** @return array{0:string,1:\Closure():Caller} the secret that belongs to a key, and who it stands for once the signature fits */
    private function secret(string $id): array
    {
        $token = $this->request->header('x-amz-security-token') ?: $this->request->param('X-Amz-Security-Token', '');
        if ($token !== '' && $id === $this->project->ref()) {
            // The key is public and shows nothing. What the user may do hangs on the token, which is checked as everywhere.
            return [$this->project->config['anon_key'], fn () => (new Access($this->project))->user($token, $this->request)];
        }
        $row = strlen($id) > 64 ? null : (new Own($this->project))->one('storage.s3_access_keys', ['access_key' => $id]);
        $secret = $row === null ? null : Seal::open($this->project, "s3-key:{$row['id']}", $row['secret_key']);
        if ($secret === null || $token !== '') {
            throw new Fail(403, 'InvalidAccessKeyId', 'The access key ID you provided does not exist in this project.');
        }

        return [$secret, fn () => Caller::service()];
    }

    /** @param list<string> $names the headers that were signed */
    private function fits(array $names): bool
    {
        if (! in_array('host', $names, true)) {
            return false;
        }
        foreach (array_keys($this->request->headers) as $name) {
            if (str_starts_with($name, 'x-amz-') && ! in_array($name, $names, true) && ! in_array($name, self::UNSIGNED, true)) {
                throw new Fail(403, 'AccessDenied', "There were headers present in the request which were not signed: {$name}");
            }
        }
        $headers = [];
        foreach ($names as $name) {
            $headers[$name] = $this->request->header($name);
        }
        $url = parse_url($this->project->url());
        // A proxy may ask under another name than the program did
        $hosts = array_unique(array_filter([$headers['host'], trim(explode(',', $this->request->header('x-forwarded-host'))[0]), $url['host'].(isset($url['port']) ? ":{$url['port']}" : '')]));
        $hosts = array_unique([...$hosts, ...array_map(fn ($host) => preg_replace('/:(80|443)$/', '', $host), $hosts)]);
        $path = '/storage/v1/s3'.($this->request->path === '/' && ! str_ends_with($_SERVER['REQUEST_URI'] ?? '/', '/') ? '' : $this->request->path);
        $paths = array_unique([rtrim($url['path'] ?? '', '/').$path, $path, rtrim($url['path'] ?? '', '/').rtrim($path, '/'), rtrim($path, '/')]);
        // and may change which packing it takes
        $packings = isset($headers['accept-encoding']) ? array_unique([$headers['accept-encoding'], 'identity', '']) : [null];
        foreach ($hosts as $host) {
            foreach ($paths as $one) {
                foreach ($packings as $packing) {
                    $signed = ['host' => $host] + ($packing === null ? [] : ['accept-encoding' => $packing]) + $headers;
                    if (hash_equals(Aws4::signature($this->key, $this->time, $this->scope, Aws4::request($this->request->method, $one, $this->request->query, $signed, $this->payload)), $this->last)) {
                        return true;
                    }
                }
            }
        }

        return false;
    }

    /** A header, or what a signed address carries in its place */
    public function given(string $name): string
    {
        if ($this->request->header($name) !== '') {
            return $this->request->header($name);
        }
        foreach ($this->request->pairs() as [$key, $value]) {
            if (strtolower($key) === $name) {
                return $value;
            }
        }

        return '';
    }

    /** The whole of a small body, checked */
    public function text(): string
    {
        $text = '';
        $this->read(1_100_000, function (string $part) use (&$text) {
            $text .= $part;
        });

        return $text;
    }

    /**
     * Reads the body as the program meant it, and throws unless it is what was signed.
     *
     * @param  \Closure(string):void  $take
     */
    public function read(int $most, \Closure $take): int
    {
        $input = $this->request->stream();
        $wanted = $this->given('x-amz-decoded-content-length');
        $sums = $this->sums();
        $size = 0;
        $keep = function (string $part) use (&$size, $most, $take, &$sums) {
            $size += strlen($part);
            if ($size > $most) {
                throw new Fail(400, 'EntityTooLarge', 'Your proposed upload exceeds the maximum allowed object size.');
            }
            foreach ($sums as [$sum]) {
                hash_update($sum, $part);
            }
            $take($part);
        };
        if (str_starts_with($this->payload, 'STREAMING-')) {
            $said = $this->pieces($input, $keep, str_starts_with($this->payload, 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD'));
        } else {
            $wanted = $this->request->header('content-length');
            $said = [];
            while (! feof($input) && ($part = fread($input, 262_144)) !== false && $part !== '') {
                $keep($part);
            }
        }
        if ($wanted !== '' && (int) $wanted !== $size) {
            throw new Fail(400, 'IncompleteBody', 'You did not provide the number of bytes specified by the Content-Length HTTP header');
        }
        foreach ($sums as $name => [$sum, $hex]) {
            $value = hash_final($sum, ! $hex);
            $right = $said[$name] ?? ($name === 'x-amz-content-sha256' ? $this->payload : $this->request->header($name));
            if ($right !== '' && ! hash_equals($hex ? $value : base64_encode($value), $hex ? strtolower($right) : $right)) {
                throw $hex ? new Fail(400, 'XAmzContentSHA256Mismatch', 'The provided \'x-amz-content-sha256\' header does not match what was computed.') : new Fail(400, 'BadDigest', "The {$name} you specified did not match the calculated checksum.");
            }
        }

        return $size;
    }

    /** What the body can be checked by. CRC-64 is not among PHP's own sums and is left out. @return array<string,array{0:\HashContext,1:bool}> */
    private function sums(): array
    {
        $sums = [];
        if (preg_match('/^[0-9a-f]{64}$/iD', $this->payload)) {
            $sums['x-amz-content-sha256'] = [hash_init('sha256'), true];
        } elseif ($this->payload !== 'UNSIGNED-PAYLOAD' && ! in_array($this->payload, ['STREAMING-UNSIGNED-PAYLOAD-TRAILER', 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD', 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER'], true)) {
            throw new Fail(400, 'InvalidArgument', 'x-amz-content-sha256 must be UNSIGNED-PAYLOAD, STREAMING-UNSIGNED-PAYLOAD-TRAILER, STREAMING-AWS4-HMAC-SHA256-PAYLOAD, STREAMING-AWS4-HMAC-SHA256-PAYLOAD-TRAILER or a valid sha256 value.');
        }
        $trailers = array_map(trim(...), explode(',', strtolower($this->given('x-amz-trailer'))));
        foreach (['content-md5' => 'md5', 'x-amz-checksum-crc32' => 'crc32b', 'x-amz-checksum-crc32c' => 'crc32c', 'x-amz-checksum-sha1' => 'sha1', 'x-amz-checksum-sha256' => 'sha256'] as $name => $kind) {
            // In a signed address the libraries of AWS put the sum of no body at all, which S3 passes over too
            if ($this->request->header($name) !== '' || in_array($name, $trailers, true)) {
                $sums[$name] = [hash_init($kind), false];
            }
        }

        return $sums;
    }

    /** A body that comes in pieces with a line before each, and maybe sums at its end. @return array<string,string> the sums */
    private function pieces($input, \Closure $keep, bool $signed): array
    {
        $line = function () use ($input): string {
            $text = fgets($input, 16_384);
            if ($text === false || ! str_ends_with($text, "\n")) {
                throw new Fail(400, 'IncompleteBody', 'The request body terminated unexpectedly');
            }

            return rtrim($text, "\r\n");
        };
        $check = function (string $kind, string $of, string $signature) {
            $right = hash_hmac('sha256', "{$kind}\n{$this->time}\n{$this->scope}\n{$this->last}\n{$of}", $this->key);
            if (! hash_equals($right, $signature)) {
                throw new Fail(403, 'SignatureDoesNotMatch', 'The signature of a piece of the body does not match');
            }
            $this->last = $right;
        };
        do {
            $head = $line();
            if (! preg_match('/^([0-9a-f]{1,8})(?:;chunk-signature=([0-9a-f]{64}))?\s*$/iD', $head, $m) || $signed !== isset($m[2])) {
                throw new Fail(400, 'InvalidChunkSizeError', 'The body is not in pieces as its headers say');
            }
            $left = $length = (int) hexdec($m[1]);
            $sum = hash_init('sha256');
            while ($left > 0) {
                $part = fread($input, min(262_144, $left));
                if ($part === false || $part === '') {
                    throw new Fail(400, 'IncompleteBody', 'The request body terminated unexpectedly');
                }
                $left -= strlen($part);
                hash_update($sum, $part);
                $keep($part);
            }
            $signed && $check('AWS4-HMAC-SHA256-PAYLOAD', Aws4::NOTHING."\n".hash_final($sum), $m[2]);
            $length > 0 && $line();
        } while ($length > 0);
        $said = [];
        $signature = '';
        while (($text = fgets($input, 16_384)) !== false && ($text = trim($text)) !== '') {
            [$name, $value] = explode(':', $text, 2) + [1 => ''];
            strtolower($name) === 'x-amz-trailer-signature' ? $signature = trim($value) : $said[strtolower(trim($name))] = trim($value);
        }
        if (str_ends_with($this->payload, '-TRAILER') && $signed) {
            $text = '';
            foreach ($said as $name => $value) {
                $text .= "{$name}:{$value}\n";
            }
            $check('AWS4-HMAC-SHA256-TRAILER', hash('sha256', $text), $signature);
        }

        return $said;
    }
}
