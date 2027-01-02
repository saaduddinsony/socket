<?php

namespace Socket\Core\Contract;

use Socket\Core\Auth\Providers;
use Socket\Core\Auth\Settings;
use Socket\Core\Project;

/** The document that says what this install can do. */
final class Capabilities
{
    public function __construct(private Project $project) {}

    public function document(): array
    {
        $db = $this->project->db;
        $auth = new Settings($this->project);
        $server = $this->project->setting('server', []);
        $yes = fn (?string $note = null) => ['status' => 'native'] + ($note === null ? [] : ['note' => $note]);
        $other = fn (string $note) => ['status' => 'emulated', 'note' => $note];
        $kept = fn (string $note) => ['status' => 'stored', 'note' => $note];
        $no = fn (string $note) => ['status' => 'unavailable', 'note' => $note];
        $when = fn (bool $on, string $note) => $on ? $yes() : $no($note);
        $translated = fn (string $note) => $db->mysql ? $other($note) : $yes();
        $providers = new Providers($auth, []);
        $oauth = array_filter(Providers::NAMES, fn ($name) => $providers->isOn($name)) !== [] || $this->project->setting('auth_providers', []) !== [];
        $live = \Socket\Core\Realtime\Sockets::running($this->project);
        $push = fn () => $live ? $yes() : $other('Short requests in place of a WebSocket, with the add-on for supabase-js');
        $images = extension_loaded('gd') || extension_loaded('imagick');

        return [
            'contract' => '1', 'edition' => 'php', 'version' => Api::VERSION, 'project' => ['ref' => $this->project->ref()],
            'engine' => ['database' => Bundle::database($db), 'version' => $db->version, 'extensions' => array_keys($this->project->catalog()->extensions)],
            'bundle' => ['reads' => [1], 'writes' => 1],
            'features' => [
                'rest' => $yes(), 'rest.rpc' => $yes(), 'rest.embedding' => $yes(),
                'auth.password' => $when($auth->on('EXTERNAL_EMAIL_ENABLED'), 'Email sign-in is turned off'), 'auth.admin' => $yes(),
                'auth.signup' => $when(! $auth->on('DISABLE_SIGNUP'), 'Public signup is turned off'),
                'auth.anonymous' => $when($auth->on('EXTERNAL_ANONYMOUS_USERS_ENABLED'), 'Anonymous sign-in is turned off'),
                'auth.magic_link' => $yes(), 'auth.oauth' => $when($oauth, 'No sign-in provider is set up'), 'auth.mfa' => $yes(),
                'storage' => $yes(), 'storage.signed_urls' => $yes(), 'storage.policies' => $yes(),
                'storage.image_transform' => $when($images, 'PHP on this server has no image library (GD)'), 'storage.resumable_uploads' => $yes(),
                'storage.vector_buckets' => $no('Not in this edition yet'), 'storage.analytics_buckets' => $no('It needs a server that keeps programs running'),
                'realtime.broadcast' => $push(), 'realtime.presence' => $push(), 'realtime.postgres_changes' => $push(), 'realtime.replay' => $push(),
                'database.sql' => $translated('Postgres SQL, translated for MySQL'), 'database.sql_functions' => $translated('SQL and PL/pgSQL functions, run by Socket'),
                'database.triggers' => $translated('They run for changes made through Socket'), 'database.extensions' => $db->mysql ? $no('Extensions need Postgres') : $yes('The ones the host allows'),
                'database.sql_policies' => $translated('Postgres policies, translated for MySQL'), 'database.vector' => $db->mysql ? $translated('Socket counts the distances itself. With more than 3,000 vectors it counts the nearest ones exactly and the others roughly') : $when(isset($this->project->catalog()->extensions['vector']), 'The vector extension is not installed'),
                'database.cron' => $other('Run by the host\'s cron'),
                'functions.typescript' => \Socket\Core\Functions\Runner::deno($this->project) !== null ? $yes() : $kept('TypeScript functions need Deno, which this server does not have'), 'functions.secrets' => $yes(), 'functions.schedules' => $other('Run by the host\'s cron'), 'functions.php' => $when($this->project->setting('functions.php') === true, 'PHP functions are switched off in the dashboard'),
                'admin.settings' => $yes(), 'admin.schema_apply' => $yes(), 'admin.export' => $yes(), 'admin.import' => $yes(), 'admin.bundle_functions' => $yes(), 'admin.bundle_auth' => $yes(), 'admin.rows' => $yes(), 'admin.users' => $yes(), 'admin.quiet' => $yes(),
                'backups' => $yes('Once a day by the host\'s cron, and on request'), 'backups.restore' => $yes(), 'backups.offsite' => $yes(), 'backups.point_in_time' => $no('It needs a Postgres server of its own'),
                'tools.supabase_cli' => $yes('Through the management API. What needs a database address of its own, such as db push, does not work on a shared host'), 'tools.mcp' => $yes(), 'tools.mcp_sign_in' => $yes(),
            ],
        ];
    }
}
