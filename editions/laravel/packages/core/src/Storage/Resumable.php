<?php

namespace Socket\Core\Storage;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Uploads in pieces (TUS 1.0), so that a large file gets past the limits of a shared host. */
final class Resumable
{
    private Own $own;

    public function __construct(private Project $project, private Objects $objects, private Buckets $buckets, private Disk $disk)
    {
        $this->own = new Own($project);
    }

    public function handle(Request $request, ?string $id, ?array $signed): Reply
    {
        $headers = ['tus-resumable' => '1.0.0', 'cache-control' => 'no-store'];
        if ($request->method === 'OPTIONS') {
            return Reply::none(204, $headers + ['tus-version' => '1.0.0', 'tus-extension' => 'creation,creation-with-upload,termination,expiration', 'tus-max-size' => (string) $this->project->setting('storage.file_size_limit', 52_428_800)]);
        }
        $caller = $signed !== null ? Api::signer($signed) : (new Access($this->project))->caller($request);
        if ($id === null) {
            return $this->create($request, $caller, $signed, $headers);
        }
        $row = Uuid::normal($id) === null ? null : $this->own->one('storage.uploads', ['id' => $id]);
        if ($row === null || Time::unix($row['expires_at']) < time()) {
            throw new Fail(404, 'not_found', 'The upload was not found or is too old');
        }
        // Only whoever began an upload goes on with it
        $begun = Json::arrays($row['caller']);
        if ($begun['role'] !== $caller->role || $begun['sub'] !== ($caller->claims['sub'] ?? null) || ($signed !== null && $signed['url'] !== "{$row['bucket_id']}/{$row['name']}")) {
            throw new Fail(403, 'Unauthorized', 'This upload was begun by somebody else');
        }

        return match ($request->method) {
            'HEAD' => new Reply(200, '', $headers + ['upload-offset' => (string) $row['received'], 'upload-length' => (string) $row['length']]),
            'PATCH' => $this->append($request, $caller, $row, $headers),
            'DELETE' => $this->stop($row, $headers),
            default => throw new Fail(405, 'invalid_request', 'Method not allowed'),
        };
    }

    private function part(string $id): string
    {
        return $this->disk->folder('uploads').'/'.$id;
    }

    private function create(Request $request, Caller $caller, ?array $signed, array $headers): Reply
    {
        $about = [];
        foreach (explode(',', $request->header('upload-metadata')) as $pair) {
            $sides = preg_split('/\s+/', trim($pair));
            if (($sides[0] ?? '') !== '') {
                $about[$sides[0]] = base64_decode($sides[1] ?? '', true) ?: '';
            }
        }
        $length = $request->header('upload-length');
        if (! preg_match('/^\d{1,15}$/', $length)) {
            throw new Fail(400, 'invalid_request', 'Upload-Length is missing');
        }
        $bucketId = $about['bucketName'] ?? '';
        $name = Objects::name($about['objectName'] ?? '');
        if ($signed !== null && $signed['url'] !== "{$bucketId}/{$name}") {
            throw new Fail(400, 'InvalidSignature', 'The signature is for another file');
        }
        $bucket = $this->buckets->find($bucketId) ?? throw Buckets::missing();
        $upsert = $signed !== null ? ($signed['upsert'] ?? false) === true : strtolower($request->header('x-upsert')) === 'true';
        if ((int) $length > (new Api($this->project))->limit($bucket)) {
            throw new Fail(413, 'Payload too large', 'The object exceeded the maximum allowed size');
        }
        $type = preg_replace('/[^\w\/;=.+ "*-]/', '', $about['contentType'] ?? '') ?: 'application/octet-stream';
        Api::checkType($bucket, $type);
        $this->objects->mayWrite($caller, $bucketId, $name, $upsert);
        $id = Uuid::v4();
        $this->own->insert('storage.uploads', ['id' => $id, 'bucket_id' => $bucketId, 'name' => $name, 'length' => (int) $length, 'upsert' => $upsert, 'expires_at' => Time::in(86_400),
            'metadata' => Json::encode(['type' => $type, 'cache' => $about['cacheControl'] ?? '', 'own' => $about['metadata'] ?? null]), 'caller' => Json::encode(['role' => $caller->role, 'sub' => $caller->claims['sub'] ?? null])]);
        touch($this->part($id));
        $row = $this->own->one('storage.uploads', ['id' => $id]);
        $headers += ['location' => $this->project->url().'/storage/v1/upload/resumable/'.($signed === null ? '' : 'sign/').$id, 'upload-expires' => gmdate('D, d M Y H:i:s', time() + 86_400).' GMT'];
        if ($request->contentType()[0] === 'application/offset+octet-stream' || (int) $length === 0) {
            $reply = $this->append($request, $caller, $row, $headers, true);
            $reply->status = 201;

            return $reply;
        }

        return new Reply(201, '', $headers + ['upload-offset' => '0']);
    }

    private function append(Request $request, Caller $caller, array $row, array $headers, bool $first = false): Reply
    {
        $offset = $first ? '0' : $request->header('upload-offset');
        if ($offset !== (string) $row['received']) {
            throw new Fail(409, 'invalid_request', 'The upload is at another place than Upload-Offset says');
        }
        $path = $this->part($row['id']);
        $file = fopen($path, 'c+b');
        if (! flock($file, LOCK_EX | LOCK_NB)) {
            throw new Fail(423, 'ResourceLocked', 'Another part of this upload is still arriving');
        }
        // What an earlier request wrote and never reported is written again
        ftruncate($file, (int) $row['received']);
        fseek($file, (int) $row['received']);
        $received = (int) $row['received'];
        $input = $request->stream();
        while (! feof($input)) {
            $part = fread($input, 262_144);
            if ($part === false || $part === '') {
                break;
            }
            $received += strlen($part);
            if ($received > (int) $row['length']) {
                throw new Fail(413, 'Payload too large', 'More arrived than Upload-Length says');
            }
            fwrite($file, $part);
        }
        fflush($file);
        $this->own->update('storage.uploads', ['id' => $row['id']], ['received' => $received, 'expires_at' => Time::in(86_400)]);
        if ($received === (int) $row['length']) {
            $about = Json::arrays($row['metadata']);
            $version = Uuid::v4();
            $facts = Api::describe($path, $received, $about['type'], $about['cache']);
            flock($file, LOCK_UN);
            fclose($file);
            $this->disk->keep($path, $version);
            try {
                $this->objects->write($caller, $row['bucket_id'], $row['name'], $version, $facts, $about['own'] === null ? null : json_decode($about['own']), (bool) $row['upsert']);
            } catch (\Throwable $error) {
                @unlink($this->disk->path($version));
                throw $error;
            } finally {
                $this->own->delete('storage.uploads', ['id' => $row['id']]);
            }
        } else {
            flock($file, LOCK_UN);
            fclose($file);
        }

        return new Reply(204, '', $headers + ['upload-offset' => (string) $received]);
    }

    private function stop(array $row, array $headers): Reply
    {
        $this->own->delete('storage.uploads', ['id' => $row['id']]);
        @unlink($this->part($row['id']));

        return Reply::none(204, $headers);
    }
}
