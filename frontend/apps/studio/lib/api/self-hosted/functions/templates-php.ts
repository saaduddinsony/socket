// Starting points for a function in PHP, for the edition of Socket that runs on shared hosting.
import type { FunctionTemplate } from './templates'

export const PHP_FUNCTION_TEMPLATES: FunctionTemplate[] = [
  {
    id: 'hello',
    label: 'Hello world',
    description: 'Reads a JSON body and answers with JSON',
    code: `<?php
// A server function. Call it at /functions/v1/<name>.
// What it returns is sent as JSON.

return function ($socket) {
    $name = $socket->json('name') ?? 'world';

    return ['message' => "Hello {$name}!"];
};
`,
  },
  {
    id: 'database',
    label: 'Read the database',
    description: 'Asks as the user who calls, so row-level security applies',
    code: `<?php
// $socket->sqlAsUser() follows your policies. $socket->sql() passes them: use it with care.

return function ($socket) {
    // Change "todos" to one of your tables. Values go in as $1, $2 and so on.
    $rows = $socket->sqlAsUser('select * from todos where title ilike $1 limit 10', [
        '%'.($socket->query('search') ?? '').'%',
    ]);

    return ['data' => $rows];
};
`,
  },
  {
    id: 'webhook',
    label: 'Webhook',
    description: 'A public address that checks a shared secret. Turn "Require a token" off for it.',
    code: `<?php
// A webhook from another service. Set the secret WEBHOOK_SECRET for the project and
// turn off "Require a token" in this function's settings.

return function ($socket) {
    if (! hash_equals((string) $socket->env('WEBHOOK_SECRET'), $socket->header('x-webhook-secret')) || ! $socket->env('WEBHOOK_SECRET')) {
        return $socket->response('Not allowed', 401);
    }

    $socket->log(['received' => $socket->json()]);

    return ['received' => true];
};
`,
  },
  {
    id: 'scheduled',
    label: 'Scheduled job',
    description: 'Work to run on a schedule. Add the schedule after creating it.',
    code: `<?php
// Add a schedule on the Schedules tab. Socket calls this function with the service
// key: keep "Require a token" on.

return function ($socket) {
    // Change this to the work you want done
    [$row] = $socket->sql('select count(*) as many from todos');
    $socket->log("There are {$row['many']} rows");

    return ['count' => $row['many']];
};
`,
  },
]

/** What $socket does in a function in PHP */
export const BUILT_IN_PHP = [
  { code: "json('name')", does: 'reads the JSON body' },
  { code: "query('name')", does: 'the address' },
  { code: "header('name')", does: 'a header' },
  { code: "env('NAME')", does: 'a secret' },
  { code: 'user()', does: 'gives the claims of who calls' },
  { code: 'sqlAsUser(sql, values)', does: 'asks the database as that user' },
  { code: 'sql(sql, values)', does: 'as the owner' },
  { code: 'fetch(url, options)', does: 'calls another address' },
  { code: 'log(message)', does: 'writes to the logs' },
  {
    code: 'response(body, status, headers)',
    does: 'answers with more than JSON',
  },
]
