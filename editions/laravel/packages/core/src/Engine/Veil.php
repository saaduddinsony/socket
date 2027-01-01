<?php

namespace Socket\Core\Engine;

use Socket\Core\Db\Db;
use Socket\Core\Sql\SqlError;

/**
 * What somebody who may only look never sees, whatever their SQL says: what a sign-in is checked
 * against, keys, what comes from other services and goes to them, and what not every member may read in
 * the dashboard either: the activity log, webhooks, others' private queries and chats. A test goes over
 * every column of Socket's tables, so that a new one has to be decided on. On MySQL the translator reads nothing in place of these columns. On Postgres
 * the database itself refuses them.
 */
final class Veil
{
    private const HIDDEN = [
        'auth.users' => ['encrypted_password'],
        'auth.mfa_factors' => ['secret', 'data'],
        'auth.mfa_challenges' => ['data'],
        'auth.one_time_tokens' => ['token_hash', 'code_hash'],
        'auth.flow_state' => ['state', 'auth_code', 'code_challenge', 'provider_verifier', 'data'],
        'auth.refresh_tokens' => ['token', 'parent'],
        'auth.webauthn_challenges' => ['challenge'],
        'auth.oauth_clients' => ['client_secret_hash'],
        'auth.oauth_authorizations' => ['state', 'code_challenge', 'nonce', 'authorization_code'],
        'storage.uploads' => ['caller'],
        'storage.s3_access_keys' => ['secret_key'],
        'storage.s3_multipart_uploads' => ['caller'],
        'realtime.sessions' => ['state'],
        'vault.secrets' => ['secret'],
        'cron.job' => ['command'],
        'cron.job_run_details' => ['command', 'return_message'],
        'net.http_request_queue' => ['url', 'headers', 'body'],
        'net._http_response' => ['headers', 'content', 'error_msg'],
        'socket.functions' => ['files'],
        'socket.function_secrets' => ['value'],
        'socket.function_schedules' => ['body', 'last_error'],
        'socket.api_keys' => ['key_hash', 'key_sealed'],
        'socket.content' => ['name', 'description', 'owner', 'content'],
        'socket.notebooks' => ['name', 'description', 'content'],
        'socket.audit' => ['actor_id', 'actor_email', 'actor_role', 'action', 'method', 'path', 'status', 'project_ref', 'ip', 'detail'],
        'socket.webhook_endpoints' => ['project_ref', 'name', 'url_sealed', 'description', 'disabled_reason', 'event_types', 'secret_sealed', 'created_by'],
        'socket.webhook_deliveries' => ['event_type', 'payload', 'response_body', 'error'],
        'socket.copilot_sessions' => ['member'],
        'socket.copilot_messages' => ['content', 'guide'],
        'socket.copilot_changes' => ['member', 'proposal', 'result'],
        'ai.ai_provider_keys' => ['api_key_encrypted'],
        'ai.project_settings' => ['value'],
        'ai.agent_mcp_servers' => ['url', 'headers', 'config'],
        'ai.agent_tools' => ['config_override'],
        'ai.tools' => ['config'],
        'ai.hooks' => ['config'],
        'ai.orchestrations' => ['orchestrator_config', 'settings'],
        'ai.orchestration_entities' => ['config'],
        'ai.copilot_messages' => ['workflow_diff', 'pre_snapshot'],
        'ai.workflows' => ['variables'],
        'ai.workflow_blocks' => ['config'],
        'ai.workflow_executions' => ['input', 'output', 'block_outputs', 'error'],
        'ai.workflow_block_logs' => ['config_snapshot', 'input', 'output', 'error'],
    ];

    /** @return list<string> */
    public static function of(array $table): array
    {
        return self::HIDDEN[$table['schema'].'.'.$table['name']] ?? [];
    }

    /**
     * Takes the right to read them from Socket's own user, for one transaction, which has to be rolled
     * back. A host that gives one user and no roles leaves no other wall, and this one needs no more:
     * the transaction then becomes read only, where nobody can grant anything, and the SQL runs inside a
     * function, where nobody can end it.
     */
    public static function draw(Db $db): void
    {
        $tables = '{'.implode(',', array_keys(self::HIDDEN)).'}';
        $columns = $db->all("select c.oid::regclass::text as name, n.nspname || '.' || c.relname as key, a.attname as col
            from unnest(?::text[]) t join pg_catalog.pg_class c on c.oid = to_regclass(t) join pg_catalog.pg_namespace n on n.oid = c.relnamespace
            join pg_catalog.pg_attribute a on a.attrelid = c.oid and a.attnum > 0 and not a.attisdropped order by a.attrelid, a.attnum", [$tables]);
        $open = $closed = $names = [];
        foreach ($columns as ['name' => $name, 'key' => $key, 'col' => $column]) {
            $names[$key] = $name;
            in_array($column, self::HIDDEN[$key], true) ? $closed[] = [$name, $column] : $open[$key][] = Db::quote($column);
        }
        if (! isset($names['auth.users'])) {
            throw self::noWall();
        }
        foreach ($names as $key => $name) {
            $db->raw("revoke select on {$name} from public, current_user");
            $db->raw('grant select ('.implode(', ', $open[$key]).") on {$name} to current_user");
        }
        // Two views show a password for another server to whoever owns it, and that is Socket's user
        foreach ($db->all('select srvname, usename from pg_catalog.pg_user_mappings where umoptions is not null') as ['srvname' => $server, 'usename' => $user]) {
            $db->raw('drop user mapping if exists for '.($user === 'public' ? 'public' : Db::quote($user)).' server '.Db::quote($server));
        }
        if ($db->value('select exists (select from pg_catalog.pg_user_mappings where umoptions is not null)') !== false) {
            throw self::noWall();
        }
        // Not believed but asked: neither this user nor one that it could become may read them
        $can = $db->value("select exists (select from pg_catalog.pg_roles r where pg_has_role(current_user, r.oid, 'member') and (r.rolsuper or r.rolbypassrls
            or exists (select from json_array_elements(?::json) h where has_column_privilege(r.oid, h ->> 0, h ->> 1, 'select'))))", [json_encode($closed)]);
        if ($can !== false) {
            throw self::noWall();
        }
        // Whoever changes these tables, and the next one who looks, waits until this one is done
        $db->raw("set local statement_timeout = '30s'");
        $db->raw('set transaction read only');
    }

    private static function noWall(): SqlError
    {
        return new SqlError('The database user of this project cannot be held to reading, so SQL is closed to members who may only look', '42501');
    }
}
