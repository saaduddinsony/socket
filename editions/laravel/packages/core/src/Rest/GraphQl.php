<?php

namespace Socket\Core\Rest;

use Socket\Core\Access;
use Socket\Core\Caller;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\GraphQl\Executor;
use Socket\Core\GraphQl\Problem;
use Socket\Core\GraphQl\Schema;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Sql\SqlError;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;

/** GraphQL at /graphql/v1, as pg_graphql answers it, on every database. */
final class GraphQl
{
    private const LONGEST = 1 << 20;

    public function __construct(private Project $project) {}

    public function handle(Request $request): Reply
    {
        $caller = (new Access($this->project))->caller($request);
        if ($request->method === 'OPTIONS') {
            return Reply::none(200, ['allow' => 'OPTIONS,POST']);
        }
        if ($request->method !== 'POST') {
            throw new Fail(405, 'PGRST117', 'GraphQL is asked with POST', headers: ['allow' => 'OPTIONS,POST']);
        }

        return $this->ask($caller, $request->body());
    }

    public function ask(Caller $caller, string $body): Reply
    {
        if ($this->project->setting('graphql.off') === true) {
            return Reply::json(['code' => 'PGRST106', 'message' => 'GraphQL is switched off for this project', 'details' => null, 'hint' => 'It is switched on in the settings of the Data API.'], 406);
        }
        if (strlen($body) > self::LONGEST) {
            return self::problem('The query is too long');
        }
        try {
            $sent = Json::decode($body);
        } catch (\JsonException) {
            $sent = null;
        }
        $sent = $sent instanceof JsonObject ? $sent->fields : [];
        if (! is_string($sent['query'] ?? null)) {
            return self::problem('The body must be a JSON object with a "query"');
        }
        $variables = $sent['variables'] ?? null;
        $name = $sent['operationName'] ?? null;
        $answer = fn () => (new Executor($this->project, $caller, new Schema($this->project, $caller, $this->schemas())))
            ->run($sent['query'], $variables instanceof JsonObject ? $variables->fields : [], is_string($name) && $name !== '' ? $name : null);
        try {
            try {
                $data = $answer();
            } catch (Problem $problem) {
                // What is unknown may be new: somebody may have changed the database by another way
                if (! str_starts_with($problem->getMessage(), 'Unknown') || ! $this->project->engine()->refresh()) {
                    throw $problem;
                }
                $data = $answer();
            }

            return Reply::json(['data' => Json::object($data)]);
        } catch (Problem|Fail $problem) {
            return self::problem($problem->getMessage());
        } catch (SqlError|DbError $error) {
            if (Api::status($error->sqlstate, $caller) >= 500) {
                $this->project->host?->log('graphql', 'error', $error->getMessage(), ['code' => $error->sqlstate]);
            }

            return self::problem($error->getMessage());
        }
    }

    /** @return list<string> the schemas of the Data API, apart from Socket's own */
    private function schemas(): array
    {
        return array_values(array_unique(['public', ...array_diff($this->project->setting('api.schemas', []), ['auth', 'storage', 'socket', 'realtime', 'cron', 'net', 'vault', 'ai', 'graphql_public', 'pgmq'])]));
    }

    private static function problem(string $message): Reply
    {
        return Reply::json(['data' => null, 'errors' => [['message' => $message]]]);
    }
}
