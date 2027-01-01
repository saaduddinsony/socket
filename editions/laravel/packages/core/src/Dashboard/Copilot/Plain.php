<?php

namespace Socket\Core\Dashboard\Copilot;

use Socket\Core\Data\Own;
use Socket\Core\Project;

/**
 * What Project Copilot gets of log lines and database errors. Such a text can repeat a value: the key of
 * a duplicate, a statement with its texts, the filter of a request. No pattern finds every value, so this
 * works the other way round. A text gets through only where its wording is one of those below, and the
 * parts of it that vary only where they are names that the database itself has. Everything else is left
 * out.
 */
final class Plain
{
    public const LEFT_OUT = '[left out: it may hold values of rows]';

    private const VALUE = '…';

    /** The parts of a wording that vary: a name in quotes, a name without them, a type, a function with the types of its arguments */
    private const PARTS = ['n' => '"((?:[^"]|"")+)"', 'u' => '([^\s"\',:()]+)', 't' => '([a-zA-Z_][\w. ]*?)(?:\([\d, ]*\))?(?:\[\])*', 'f' => '([^\s"\',:()]+)\(([^()]*)\)'];

    /** Wordings of the database, and of Socket where it stands in for it. %v is a part that is never shown. */
    private const DATABASE = [
        'duplicate key value violates unique constraint %n', '(?:insert or update|update or delete) on table %n violates (?:RESTRICT setting of )?foreign key constraint %n',
        'update or delete on table %n violates (?:RESTRICT setting of )?foreign key constraint %n on table %n', 'null value in column %n of relation %n violates not-null constraint',
        'new row for relation %n violates check constraint %n', 'check constraint %n of relation %n is violated by some row', 'column %n of relation %n contains null values', 'could not create unique index %n',
        'conflicting key value violates exclusion constraint %n', 'new row violates row-level security policy(?: \\(USING expression\\))? for table %n', 'new row violates row-level security policy %n for table %n',
        'infinite recursion detected in policy for relation %n',
        'permission denied for (?:table|view|materialized view|foreign table|relation|schema|sequence|function|type|database|language|extension|index|role|column|trigger|policy|constraint|publication) %u',
        'permission denied to %v', 'must be owner of (?:table|view|materialized view|foreign table|relation|schema|sequence|function|type|database|language|extension|index|role|column|trigger|policy|constraint|publication) %u',
        '(?:table|view|materialized view|foreign table|relation|schema|sequence|function|type|database|language|extension|index|role|column|trigger|policy|constraint|publication) %n (?:does not exist|already exists)',
        '(?:table|view|materialized view|foreign table|relation|schema|sequence|function|type|database|language|extension|index|role|column|trigger|policy|constraint|publication) %n (?:for|of|on) (?:table|relation) %n (?:does not exist|already exists)',
        'column %u does not exist', 'column reference %n is ambiguous', 'column %n is a generated column', 'column %n is of type %t but expression is of type %t', 'column %n cannot be cast automatically to type %t',
        'column %n can only be updated to DEFAULT', 'column %n specified more than once', 'column %n must appear in the GROUP BY clause or be used in an aggregate function', 'cannot insert a non-DEFAULT value into column %n',
        '(?:missing|invalid reference to) FROM-clause entry for table %n', 'default for column %n cannot be cast automatically to type %t', 'function %f (?:does not exist|is not unique)',
        'function %n already exists with same argument types', 'operator does not exist: %t (?:=|<>|<|>|<=|>=|\\+|-|\\*|/|\\|\\||~~|~~\\*|->|->>|@>|<@|&&) %t', 'could not determine data type of parameter %v',
        'invalid input syntax for type %t', 'invalid input syntax for type %t: %v', 'invalid input value for enum %u: %v', 'value too long for type %t', 'value %v is out of range for type %t', '%t out of range',
        'numeric field overflow', 'date/time field value out of range: %v', 'malformed array literal: %v', 'invalid byte sequence for encoding %v', 'division by zero', 'cannot cast type %t to %t', 'syntax error at or near %n',
        'syntax error at end of input', 'unterminated quoted (?:string|identifier) at or near %v', 'more than one row returned by a subquery used as an expression',
        'query (?:returned no rows|returned more than one row|has no destination for result data)', 'subquery must return only one column', 'INSERT has more (?:expressions than target columns|target columns than expressions)',
        'there is no unique constraint matching given keys for referenced table %n', 'there is no unique or exclusion constraint matching the ON CONFLICT specification',
        'ON CONFLICT DO UPDATE command cannot affect row a second time',
        'cannot drop (?:table|view|materialized view|foreign table|relation|schema|sequence|function|type|database|language|extension|index|role|column|trigger|policy|constraint|publication) %u because other objects depend on it',
        'cannot change return type of existing function', 'cannot change name of input parameter %n',
        'cannot execute (?:SELECT|INSERT|UPDATE|DELETE|MERGE|COPY|TRUNCATE TABLE|(?:CREATE|ALTER|DROP) (?:TABLE|INDEX|INDEX CONCURRENTLY|VIEW|MATERIALIZED VIEW|FUNCTION|SCHEMA|TYPE|TRIGGER|POLICY|EXTENSION|ROLE|SEQUENCE|DATABASE)|REFRESH MATERIALIZED VIEW|GRANT|REVOKE|COMMENT|VACUUM|REINDEX CONCURRENTLY|nextval\\(\\)|setval\\(\\)) in a read-only transaction',
        '(?:SELECT|INSERT|UPDATE|DELETE|MERGE|COPY|TRUNCATE TABLE|(?:CREATE|ALTER|DROP) (?:TABLE|INDEX|INDEX CONCURRENTLY|VIEW|MATERIALIZED VIEW|FUNCTION|SCHEMA|TYPE|TRIGGER|POLICY|EXTENSION|ROLE|SEQUENCE|DATABASE)|REFRESH MATERIALIZED VIEW|GRANT|REVOKE|COMMENT|VACUUM|REINDEX CONCURRENTLY|nextval\\(\\)|setval\\(\\)) cannot run inside a transaction block',
        'current transaction is aborted, commands ignored until end of transaction block', 'deadlock detected', 'could not serialize access due to (?:concurrent (?:update|delete)|read/write dependencies among transactions)',
        'could not obtain lock on row in relation %n', 'canceling statement due to (?:statement timeout|lock timeout|user request|conflict with recovery)', 'canceling autovacuum task',
        'terminating (?:connection|background worker) due to (?:administrator command|idle-session timeout|idle-in-transaction timeout|conflict with recovery)', 'sorry, too many clients already',
        'too many connections for (?:role|database) %n', 'remaining connection slots are reserved for %v', 'password authentication failed for user %n', 'role %n is not permitted to log in', 'no pg_hba.conf entry for %v',
        'unrecognized configuration parameter %v', 'the database system is (?:starting up|shutting down|in recovery mode|ready to accept connections|shut down|not yet accepting connections)',
        'database system (?:is|was) (?:shut down|ready to accept connections|interrupted)%v', 'received (?:fast|smart|immediate) shutdown request',
        '(?:unexpected EOF on client connection|connection to client lost|could not (?:receive data from|send data to) client)%v', 'checkpoint (?:starting|complete): %v', 'out of (?:memory|shared memory)',
        'could not (?:open|read|write|extend) file %v', 'stack depth limit exceeded', 'schema cache %v', 'relation %n already exists for %v', 'permission denied for (?:table|view|function|schema|sequence) %u',
        'cannot change the view %n', 'function %u\\(\\) does not exist', 'multiple primary keys for table %n are not allowed', 'cannot drop column %u of table %u because other objects depend on it',
        'only WITH CHECK expression allowed for INSERT', 'WITH CHECK cannot be applied to SELECT or DELETE', 'aggregate functions are not allowed in %v', '%n is not a table', 'schema %n belongs to Socket%v',
    ];

    /** Wordings of the services, with or without the status in front */
    private const SERVICES = [
        'request (?:started|completed)', 'Invalid login credentials', 'Email not confirmed', 'Phone not confirmed', 'User already registered', 'User not found', 'User is banned', 'User from sub claim in JWT does not exist',
        'Signups not allowed for (?:this instance|otp)', '(?:Email|SMS|Request) rate limit (?:exceeded|reached)', 'For security purposes, you can only request this after %v',
        '(?:Token has expired or is invalid|Email link is invalid or has expired)',
        'Invalid Refresh Token: (?:Refresh Token Not Found|Already Used|Session Expired|Session Expired \\(Inactivity\\)|Session Expired \\(Revoked by Newer Login\\))',
        '(?:This endpoint requires a Bearer token|missing authorization header|Auth session missing!?)', 'invalid (?:claim: missing sub claim|JWT)', 'invalid (?:claim|JWT): %v',
        '(?:bad_jwt|jwt expired|jwt malformed|jwt must be provided|invalid signature|JWT expired|JWSError JWSInvalidSignature)', 'Error sending (?:confirmation|recovery|magic link|invite|email change) email',
        'Error sending (?:confirmation|magic link|invite) (?:email|sms|mail)', 'Unable to validate email address: invalid format', 'Password should (?:be at least|contain at least) %v',
        'Unsupported provider: (?:provider is not enabled|missing OAuth secret)', 'Database error (?:saving new user|querying schema|finding user|loading user|creating new user|deleting user|updating user)',
        '(?:Object|Bucket) not found', 'The resource already exists', 'The object exceeded the maximum allowed size', 'mime type %v is not supported', 'Invalid (?:key|JWT|Compact JWS)', 'Invalid key: %v', 'Unauthorized',
        'Access denied', '(?:Listening on|Starting PostgREST|Successfully connected to|Schema cache (?:queried|loaded)|Config reloaded|Attempting to (?:connect|reconnect))%v', 'Failed to load the schema cache%v',
        'A mail could not be sent: %v', 'A text could not be sent: %v', 'The hook [a-z ]+ failed: %v', 'A file is missing on the disk', 'Moving files: %v', 'A clean-up step failed: %v', 'The copy outside this host failed: %v',
        'Search results were not reranked: %v', 'The database tool of an agent failed: %v', 'The workflow [0-9a-f-]{36} could not be run by the clock: %v', 'A block of the workflow run [0-9a-f-]{36} failed: %v',
        'The run %v failed: %v', 'The context of the run %v is missing: %v', 'The tools of the MCP server %v are missing: %v', 'The tool %v failed: %v', 'Company sign-in: %v', 'Database error saving new user: %v',
    ];

    private const TYPES = 'bigint,smallint,integer,boolean,real,double precision,character,character varying,decimal,numeric,timestamp,timestamp without time zone,timestamp with time zone,time without time zone,time with time zone,interval,bit varying,unknown,record,int,int4,int8,int2,bigserial,serial,text,varchar,char,uuid,json,jsonb,date,time,timestamptz,timetz,bytea,inet,cidr,name,void,trigger,float4,float8,bool,tsvector,tsquery,vector,citext,anyelement,anyarray,regclass';

    /** Words of SQL that a syntax error names */
    private const WORDS = 'add after all alter and any as asc before begin between by cascade case check column comment commit conflict constraint create cross default delete desc disable distinct do drop each else enable end exists execute extension false for force foreign from full function grant group having if in index inner insert instead into is join key language left level like limit loop materialized new not null of offset old on only or order outer over partition policy primary procedure references replace return returning returns revoke right role rollback row rows schema security select sequence set table then to trigger true truncate type union unique update using values view when where window with without';

    /** What the codes of Postgres stand for. A text of somebody's own can carry any other code. */
    private const CODES = [
        '22001' => 'value too long', '22003' => 'number out of range', '22007' => 'invalid date or time', '22P02' => 'text that does not fit the type', '22012' => 'division by zero',
        '23502' => 'not-null violation', '23503' => 'foreign key violation', '23505' => 'unique violation', '23514' => 'check violation', '23P01' => 'exclusion violation',
        '25006' => 'read-only transaction', '2BP01' => 'other objects depend on it', '40001' => 'serialization failure', '40P01' => 'deadlock', '42501' => 'not allowed', '42601' => 'syntax error',
        '42701' => 'duplicate column', '42702' => 'ambiguous column', '42703' => 'unknown column', '42704' => 'unknown object', '42710' => 'duplicate object', '42723' => 'duplicate function',
        '42803' => 'grouping error', '42804' => 'wrong type', '42830' => 'invalid foreign key', '42846' => 'types that cannot be cast', '42883' => 'unknown function or operator',
        '42P01' => 'unknown table', '42P07' => 'duplicate table', '42P10' => 'invalid column reference', '42P17' => 'invalid definition of an object', '53300' => 'too many connections',
        '55P03' => 'lock not available', '57014' => 'canceled, for example because it took too long', 'P0001' => 'an error raised by a function',
    ];

    /** Parts of an address that are the same in every project */
    private const ROUTES = 'projects rest auth storage realtime functions graphql graphql-admin v1 rpc object public sign authenticated info list list-v2 copy move upload resumable render image bucket s3 tus websocket api broadcast health status token signup signin login logout user users admin verify otp magiclink recover reauthenticate resend settings authorize callback factors challenge invite generate_link sso saml acs metadata audit identities passkeys oauth .well-known jwks.json openid-configuration agents knowledge-bases workflows sources runs';

    /** What a filter of the Data API and of Auth is called, beside the names of columns */
    private const PARAMETERS = 'select order limit offset on_conflict columns and or not grant_type redirect_to type page per_page download width height quality resize format';

    /** @var array<string,list<array{0:string,1:list<string>}>> */
    private static array $wordings = [];

    /** @var ?array<string,true> */
    private ?array $names = null;

    public function __construct(private Project $project) {}

    /**
     * An error of the database. With the statement that Copilot itself wrote, its words are known too, so
     * that it learns which name it got wrong.
     */
    public function error(string $error, string $sql = ''): string
    {
        return $this->show($this->database(preg_replace('/^\s*(ERROR|FATAL): {1,2}/', '', $error)), $sql);
    }

    /** One log line, or null when nothing of it is known */
    public function line(string $message): ?string
    {
        $known = [];
        foreach (explode(' | ', $message) as $part) {
            $text = trim($part);
            $status = preg_match('/^\d{3}: /', $text, $m) ? $m[0] : '';
            $text = substr($text, strlen($status));
            $pieces = self::take($text, 'SERVICES') ?? self::take(preg_replace('/^ERROR: {1,2}(?:[0-9A-Z]{5}: )?/', '', $text), 'DATABASE') ?? $this->request($text);
            if ($pieces !== null) {
                $known[] = $status.$this->show($pieces);
            }
        }

        return $known === [] ? null : implode(' | ', $known);
    }

    /** @return list<string|array{0:'name'|'type',1:string}> */
    private function database(string $text): array
    {
        // Details, hints, the statement and the function it came from follow on lines of their own
        $first = explode("\n", $text, 2)[0];
        $code = preg_match('/^([0-9A-Z]{5}): /', $first, $m) ? $m[1] : null;
        $about = $code !== null && isset(self::CODES[$code]) ? "{$code} (".self::CODES[$code].'): ' : '';

        return [$about, ...self::take($code === null ? $first : substr($first, 7), 'DATABASE') ?? [self::LEFT_OUT]];
    }

    /** One text, taken apart: what may be shown as it is, and what only if it is a known name */
    private static function take(string $text, string $of): ?array
    {
        self::$wordings[$of] ??= array_map(self::wording(...), $of === 'DATABASE' ? self::DATABASE : self::SERVICES);
        foreach (self::$wordings[$of] as [$pattern, $kinds]) {
            if (preg_match($pattern, $text, $found) !== 1) {
                continue;
            }
            $pieces = [];
            foreach ($kinds as $index => $kind) {
                $part = $found[$index + 1] ?? '';
                array_push($pieces, ...match ($kind) {
                    'fixed' => [$part],
                    'n' => ['"', ['name', str_replace('""', '"', $part)], '"'],
                    'u' => [['name', $part]],
                    't' => [['type', $part]],
                    'f' => [['name', $part], '('],
                    'a' => [...self::types($part), ')'],
                    default => $part === '' ? [] : [self::VALUE],
                });
            }

            return $pieces;
        }

        return null;
    }

    private static function types(string $list): array
    {
        $pieces = [];
        foreach (array_filter(array_map(fn ($type) => trim($type), explode(',', $list)), fn ($type) => $type !== '') as $type) {
            $pieces === [] || $pieces[] = ', ';
            $pieces[] = ['type', preg_replace('/(\[\])+$/', '', $type)];
        }

        return $pieces;
    }

    /** @return array{0:string,1:list<string>} */
    private static function wording(string $text): array
    {
        $kinds = [];
        $pattern = '';
        foreach (preg_split('/(%[nutfv])/', $text, -1, PREG_SPLIT_DELIM_CAPTURE | PREG_SPLIT_NO_EMPTY) as $piece) {
            $kind = preg_match('/^%([nutfv])$/', $piece, $m) ? $m[1] : null;
            $kind === 'f' ? array_push($kinds, 'f', 'a') : $kinds[] = $kind ?? 'fixed';
            $pattern .= $kind === null ? "({$piece})" : ($kind === 'v' ? '([\s\S]*)' : self::PARTS[$kind]);
        }

        return ["#^{$pattern}\$#uD", $kinds];
    }

    private function request(string $text): ?array
    {
        if (! preg_match('~^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (/\S*|\S+://\S+)(?: (\d{3}))?$~D', $text, $m)) {
            return null;
        }
        [$path, $query] = array_pad(explode('?', preg_replace('~^\w+://[^/]*~', '', $m[2]), 2), 2, '');
        $pieces = ["{$m[1]} "];
        foreach (array_slice(explode('/', $path), 1) as $part) {
            array_push($pieces, '/', in_array($part, [...explode(' ', self::ROUTES), ''], true) ? $part : ['name', rawurldecode($part)]);
        }
        foreach ($query === '' ? [] : array_slice(explode('&', $query), 0, 20) as $index => $pair) {
            $name = rawurldecode(explode('=', $pair, 2)[0]);
            array_push($pieces, $index === 0 ? '?' : '&', in_array($name, explode(' ', self::PARAMETERS), true) ? $name : ['name', $name], '='.self::VALUE);
        }

        return [...$pieces, isset($m[3]) ? " {$m[3]}" : ''];
    }

    /** @param list<string|array{0:string,1:string}> $pieces */
    private function show(array $pieces, string $also = ''): string
    {
        preg_match_all('/[\p{L}_][\p{L}\p{N}_$]*/u', $also, $words);
        $words = array_fill_keys($words[0], true);
        $known = $this->names();

        return implode('', array_map(function ($piece) use ($known, $words) {
            if (is_string($piece)) {
                return $piece;
            }
            [$kind, $name] = $piece;
            if ($kind === 'type' && in_array($name, explode(',', self::TYPES), true)) {
                return $name;
            }
            foreach (explode('.', $name) as $part) {
                if (! isset($known[$part]) && ! isset($words[$part])) {
                    return self::VALUE;
                }
            }

            return $name;
        }, $pieces));
    }

    /** @return array<string,true> everything in the project that has a name */
    private function names(): array
    {
        if ($this->names !== null) {
            return $this->names;
        }
        $catalog = $this->project->catalog();
        $names = [...$catalog->schemas, 'anon', 'authenticated', 'service_role', 'postgres', 'public', 'auth', 'storage', ...explode(' ', self::WORDS), ...array_keys($catalog->extensions)];
        foreach ([$catalog->tables, $catalog->enums, $catalog->composites, $catalog->functions, $catalog->sequences] as $things) {
            foreach (array_keys($things) as $key) {
                array_push($names, ...explode('.', (string) $key, 2));
            }
        }
        foreach ($catalog->tables as $table) {
            array_push($names, ...array_map(fn ($name) => (string) $name, array_keys($table['columns'])), ...["{$table['name']}_pkey"]);
            foreach (['unique', 'fks', 'checks', 'indexes'] as $part) {
                array_push($names, ...array_map(fn ($one) => (string) ($one['name'] ?? ''), array_values($table[$part] ?? [])));
            }
        }
        foreach ([$catalog->policies, $catalog->triggers] as $lists) {
            foreach ($lists as $list) {
                array_push($names, ...array_column($list, 'name'));
            }
        }
        array_push($names, ...array_column((new Own($this->project))->all('storage.buckets'), 'id'));
        $names = array_fill_keys($names, true);
        unset($names['']);

        return $this->names = $names;
    }
}
