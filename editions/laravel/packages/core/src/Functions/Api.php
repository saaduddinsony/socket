<?php

namespace Socket\Core\Functions;

use Socket\Core\Access;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Jwt;

/** Calls to server functions at /functions/v1/<name>. */
final class Api
{
    public function __construct(private Project $project) {}

    public function handle(Request $request): Reply
    {
        $parts = explode('/', ltrim($request->path, '/'), 2);
        $store = new Store($this->project);
        $row = $store->row(rawurldecode($parts[0]));
        if ($row === null) {
            return Reply::json(['code' => 'NOT_FOUND', 'message' => 'Requested function was not found'], 404);
        }
        if ((bool) $row['verify_jwt'] && $request->method !== 'OPTIONS') {
            $token = Access::bearer($request) ?: $request->header('apikey');
            $access = new Access($this->project);
            $claims = $access->claims($token);
            if ($access->keyRole($token) === null && ($claims === null || Jwt::expired($claims))) {
                return Reply::json(['code' => $token === '' ? 'UNAUTHORIZED_NO_AUTH_HEADER' : 'UNAUTHORIZED_INVALID_JWT_FORMAT', 'message' => $token === '' ? 'Missing authorization header' : 'Invalid JWT'], 401);
            }
        }
        try {
            return (new Runner($this->project))->call($row, $request);
        } catch (Fail $fail) {
            return Reply::json(['code' => $fail->errorCode, 'message' => $fail->getMessage()], $fail->status, ['x-relay-error' => 'true']);
        }
    }
}
