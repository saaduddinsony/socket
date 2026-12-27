<?php

namespace Socket\Core\Rest;

use Socket\Core\Access;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;

/** GraphQL is an extension of Postgres. Without it, the answer says so. */
final class GraphQl
{
    public function __construct(private Project $project) {}

    public function handle(Request $request): Reply
    {
        (new Access($this->project))->caller($request);

        return Reply::json(['code' => 'PGRST106', 'message' => 'GraphQL is not switched on for this project', 'details' => null, 'hint' => 'It needs a Postgres database with the pg_graphql extension.'], 406);
    }
}
