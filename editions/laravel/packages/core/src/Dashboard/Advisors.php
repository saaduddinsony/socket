<?php

namespace Socket\Core\Dashboard;

use Socket\Core\Auth\Settings;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;

/**
 * What the Security and the Performance Advisor say about a project, in the shape and under the names
 * that the dashboard knows from the full edition.
 *
 * Two of its checks are missing on purpose. A table can't be left without row level security here, it
 * is closed until a policy opens it, and a view always follows the policies of its tables.
 */
final class Advisors
{
    private const ROLES = ['anon', 'authenticated'];

    private const ACTIONS = ['select', 'insert', 'update', 'delete'];

    /** Columns whose name says that not everybody should read them. The list of the full edition */
    private const SENSITIVE = [
        'password', 'passwd', 'pwd', 'passphrase', 'secret', 'secret_key', 'private_key', 'api_key', 'apikey', 'auth_key', 'token', 'jwt', 'access_token', 'refresh_token',
        'oauth_token', 'session_token', 'bearer_token', 'auth_code', 'session_id', 'session_key', 'session_secret', 'recovery_code', 'backup_code', 'verification_code',
        'otp', 'two_factor', '2fa_secret', '2fa_code', 'ssn', 'social_security', 'social_security_number', 'driver_license', 'drivers_license', 'license_number',
        'passport_number', 'passport_id', 'national_id', 'tax_id', 'credit_card', 'card_number', 'cvv', 'cvc', 'cvn', 'bank_account', 'account_number', 'routing_number',
        'iban', 'swift_code', 'bic', 'health_record', 'medical_record', 'patient_id', 'insurance_number', 'health_insurance', 'medical_insurance', 'treatment',
        'mac_address', 'macaddr', 'imei', 'device_uuid', 'pgp_key', 'gpg_key', 'ssh_key', 'certificate', 'license_key', 'activation_key', 'facial_recognition',
    ];

    private Catalog $catalog;

    /** @var list<array> */
    private array $found = [];

    public function __construct(private Project $project)
    {
        $this->catalog = $project->catalog();
    }

    /** @return list<array> the worst first */
    public function look(): array
    {
        $this->found = [];
        $open = (array) $this->project->setting('api.schemas', ['public', 'storage']);
        foreach ($this->catalog->tables as $key => $table) {
            if ($table['kind'] === 'view' || Catalog::isReserved($table['schema'])) {
                continue;
            }
            $policies = $this->catalog->policies[$key] ?? [];
            $this->rules($key, $table, $policies, in_array($table['schema'], $open, true));
            $this->build($key, $table);
        }
        if (! $this->project->db->mysql) {
            $this->unused();
        }
        $this->signIn();
        $order = ['ERROR' => 0, 'WARN' => 1, 'INFO' => 2];
        usort($this->found, fn ($a, $b) => [$order[$a['level']], $a['name'], $a['cache_key']] <=> [$order[$b['level']], $b['name'], $b['cache_key']]);

        return $this->found;
    }

    /** @param list<array> $policies */
    private function rules(string $key, array $table, array $policies, bool $exposed): void
    {
        $rights = [];
        foreach (self::ROLES as $role) {
            foreach (self::ACTIONS as $action) {
                if ($this->catalog->grantedColumns($key, $role, $action) !== []) {
                    $rights[$action][] = $role;
                }
            }
        }
        if ($policies === [] && $exposed && $rights !== []) {
            $this->add('rls_enabled_no_policy', 'RLS Enabled No Policy', 'INFO', 'SECURITY', 'Detects tables that no policy opens. Nobody reads or changes their rows through the API, except with the service key.',
                "Table `{$key}` has row level security, but no policies exist. Add one if an app is meant to use it, and leave it if only your server does.", $table);
        }
        foreach ($policies as $policy) {
            $name = $policy['name'];
            if (($policy['off'] ?? null) !== null) {
                $this->add('rls_enabled_no_policy', 'RLS Enabled No Policy', 'WARN', 'SECURITY', 'Detects policies that can\'t be checked on this database. Such a policy lets nobody in until it is written another way.',
                    "Table `{$key}` has a policy `{$name}` that lets nobody in: {$policy['off']}.", $table, ['policy_name' => $name], $name);
            }
            foreach ([$policy['using'], $policy['check']] as $text) {
                if (preg_match('/(auth\.jwt\(\)|request\.jwt\.claims).*user_metadata/is', (string) $text)) {
                    $this->add('rls_references_user_metadata', 'RLS references user metadata', 'ERROR', 'SECURITY', 'Detects when user_metadata of the sign-in is used in a row level security (RLS) policy.',
                        "Table `{$key}` has a row level security policy `{$name}` that references `user_metadata`. Users can change their own `user_metadata`, so it should never decide what they may do. Use `app_metadata` instead.", $table, ['policy_name' => $name], $name);
                    break;
                }
            }
            $this->wideOpen($key, $table, $policy, $rights);
            if (! $this->project->db->mysql) {
                $this->eachRow($key, $table, $policy);
            }
        }
        foreach (self::ACTIONS as $action) {
            foreach (self::ROLES as $role) {
                $many = array_values(array_map(fn ($policy) => $policy['name'], array_filter($this->catalog->policiesFor($key, $action, $role), fn ($policy) => $policy['permissive'])));
                if (count($many) > 1) {
                    sort($many);
                    $this->add('multiple_permissive_policies', 'Multiple Permissive Policies', 'WARN', 'PERFORMANCE', 'Detects if multiple permissive row level security policies are present on a table for the same `role` and `action` (e.g. insert). Each of them is checked for every query, so one policy that joins them with `or` is faster.',
                        "Table `{$key}` has multiple permissive policies for role `{$role}` for action `".strtoupper($action).'`. Policies include `{'.implode(',', $many).'}`', $table, [], "{$role}_{$action}");
                }
            }
        }
    }

    /** @param array<string,list<string>> $rights action => the roles that have the right at all */
    private function wideOpen(string $key, array $table, array $policy, array $rights): void
    {
        $roles = $policy['roles'] === [] || in_array('public', $policy['roles'], true) ? self::ROLES : array_values(array_intersect(self::ROLES, $policy['roles']));
        if ($roles === [] || ! $policy['permissive'] || ($policy['off'] ?? null) !== null) {
            return;
        }
        $action = $policy['action'];
        $always = fn (?string $text) => in_array(preg_replace('/[\s()]+/', '', strtolower((string) $text)), ['true', '1=1'], true);
        $using = ($policy['using'] === null && $action !== 'insert') || $always($policy['using']);
        $check = $policy['check'] === null ? ($action === 'insert' || $using) : $always($policy['check']);
        $may = fn (string $what) => ($action === 'all' || $action === $what) && array_intersect($roles, $rights[$what] ?? []) !== [];
        $command = strtoupper($action);
        if (($using && ($may('update') || $may('delete'))) || ($check && ($may('insert') || $may('update')))) {
            $why = match (true) {
                $using && $check && ! in_array($action, ['insert', 'delete'], true) => ' (both USING and WITH CHECK are always true)', $using => ' (USING clause is always true)', default => ' (WITH CHECK clause is always true)',
            };
            $this->add('rls_policy_always_true', 'RLS Policy Always True', 'WARN', 'SECURITY', 'Detects RLS policies that use overly permissive expressions like `USING (true)` or `WITH CHECK (true)` for UPDATE, DELETE, or INSERT operations. SELECT policies with `USING (true)` are left out, because public pages often need them.',
                "Table `{$key}` has an RLS policy `{$policy['name']}` for `{$command}` that allows unrestricted access{$why}. This effectively bypasses row-level security for ".implode(', ', $roles).'.', $table,
                ['policy_name' => $policy['name'], 'command' => $command, 'roles' => $roles, 'qual' => $policy['using'], 'with_check' => $policy['check'], 'permissive_using' => $using, 'permissive_with_check' => $check], $policy['name']);
        }
        if ($using && $may('select')) {
            $names = array_values(array_filter(array_keys($table['columns']), function ($column) use ($key, $roles) {
                if (! in_array(str_replace('-', '_', strtolower($column)), self::SENSITIVE, true)) {
                    return false;
                }
                foreach ($roles as $role) {
                    $columns = $this->catalog->grantedColumns($key, $role, 'select');
                    if ($columns === null || in_array($column, $columns, true)) {
                        return true;
                    }
                }

                return false;
            }));
            if ($names !== []) {
                sort($names);
                $this->add('sensitive_columns_exposed', 'Sensitive Columns Exposed', 'ERROR', 'SECURITY', 'Detects tables whose rows a policy opens to everybody, with columns whose names point to data like passwords, keys or card numbers.',
                    "Table `{$key}` can be read by ".implode(' and ', $roles)." without any condition, because of the policy `{$policy['name']}`, and contains potentially sensitive column(s): ".implode(', ', $names).'. This may lead to data exposure.', $table,
                    ['policy_name' => $policy['name'], 'sensitive_columns' => $names], $policy['name']);
            }
        }
    }

    /** Postgres asks a bare auth.uid() again for each row. On MySQL Socket puts the value in before the query runs */
    private function eachRow(string $key, array $table, array $policy): void
    {
        foreach ([$policy['using'], $policy['check']] as $text) {
            $without = preg_replace('/\(\s*select\s+(auth\.(uid|jwt|role|email)\(\)|current_setting\([^()]*\))/i', '', (string) $text);
            if (preg_match('/auth\.(uid|jwt|role|email)\(\)|current_setting\(/i', $without)) {
                $this->add('auth_rls_initplan', 'Auth RLS Initialization Plan', 'WARN', 'PERFORMANCE', 'Detects if calls to `current_setting()` and `auth.<function>()` in RLS policies are being unnecessarily re-evaluated for each row',
                    "Table `{$key}` has a row level security policy `{$policy['name']}` that re-evaluates current_setting() or auth.<function>() for each row. This produces suboptimal query performance at scale. Resolve the issue by replacing `auth.<function>()` with `(select auth.<function>())`.", $table, ['policy_name' => $policy['name']], $policy['name']);

                return;
            }
        }
    }

    private function build(string $key, array $table): void
    {
        if ($table['pk'] === []) {
            $this->add('no_primary_key', 'No Primary Key', 'INFO', 'PERFORMANCE', 'Detects if a table does not have a primary key. Tables without a primary key can be inefficient to interact with at scale.', "Table `{$key}` does not have a primary key", $table);
        }
        $starts = [$table['pk'], ...array_map(fn ($unique) => $unique['columns'], array_values($table['unique']))];
        $same = [];
        foreach ($table['indexes'] ?? [] as $index) {
            $columns = array_map(fn ($column) => $column['name'] ?? '('.$column['expr'].')', $index['columns']);
            if ($index['where'] === null) {
                $starts[] = $columns;
            }
            $same[json_encode([$index['unique'], $index['method'], array_map(fn ($column) => [$column['name'] ?? null, $column['expr'] ?? null, $column['desc'] ?? false, $column['class'] ?? null], $index['columns']), $index['where'], $index['include'] ?? []])][] = $index['name'];
        }
        foreach ($same as $names) {
            if (count($names) > 1) {
                sort($names);
                $list = '{'.implode(',', $names).'}';
                $this->add('duplicate_index', 'Duplicate Index', 'WARN', 'PERFORMANCE', 'Detects cases where two or more identical indexes exist.', "Table `{$key}` has identical indexes {$list}. Drop all except one of them", $table, ['indexes' => $names], $list);
            }
        }
        // MySQL makes an index for each foreign key by itself
        foreach ($this->project->db->mysql ? [] : $table['fks'] as $foreign) {
            $count = count($foreign['columns']);
            foreach ($starts as $columns) {
                $first = array_slice($columns, 0, $count);
                if (count($first) === $count && array_diff($foreign['columns'], $first) === []) {
                    continue 2;
                }
            }
            $this->add('unindexed_foreign_keys', 'Unindexed foreign keys', 'INFO', 'PERFORMANCE', 'Identifies foreign key constraints without a covering index, which can impact database performance.',
                "Table `{$key}` has a foreign key `{$foreign['name']}` without a covering index. This can lead to suboptimal query performance.", $table, ['fkey_name' => $foreign['name'], 'fkey_columns' => $foreign['columns']], $foreign['name']);
        }
    }

    private function unused(): void
    {
        $rows = $this->project->db->all('select s.schemaname, s.relname, s.indexrelname from pg_stat_user_indexes as s join pg_index as i on i.indexrelid = s.indexrelid where s.idx_scan = 0 and not i.indisunique and not i.indisprimary');
        foreach ($rows as $row) {
            $key = "{$row['schemaname']}.{$row['relname']}";
            $table = $this->catalog->tables[$key] ?? null;
            if ($table === null || Catalog::isReserved($row['schemaname'])) {
                continue;
            }
            $this->add('unused_index', 'Unused Index', 'INFO', 'PERFORMANCE', 'Detects if an index has never been used and may be a candidate for removal.', "Index `{$row['indexrelname']}` on table `{$key}` has not been used", $table, [], $row['indexrelname']);
        }
    }

    private function signIn(): void
    {
        $settings = new Settings($this->project);
        $least = max(6, $settings->number('PASSWORD_MIN_LENGTH'));
        if ($least < 8) {
            $this->add('password_requirements_min_length', 'Minimum password length not set or inadequate', 'WARN', 'SECURITY', 'Short passwords are guessed easily. Eight characters are the least that is recommended.', "Passwords of {$least} characters are enough to sign up. Ask for at least 8.", null, ['type' => 'auth', 'entity' => 'Auth']);
        }
        if ($settings->number('MAILER_OTP_EXP') > 3600) {
            $this->add('auth_otp_long_expiry', 'Auth OTP Long Expiry', 'WARN', 'SECURITY', 'Codes and links that stay valid for long give more time to whoever gets hold of a mail.', 'Codes and links in mails stay valid for more than an hour. Set an hour or less.', null, ['type' => 'auth', 'entity' => 'Auth']);
        }
    }

    private function add(string $name, string $title, string $level, string $category, string $description, string $detail, ?array $table, array $more = [], string $which = ''): void
    {
        $this->found[] = [
            'name' => $name, 'title' => $title, 'level' => $level, 'facing' => 'EXTERNAL', 'categories' => [$category], 'description' => $description, 'detail' => $detail, 'remediation' => '',
            'metadata' => ($table === null ? [] : ['schema' => $table['schema'], 'name' => $table['name'], 'type' => 'table']) + $more,
            'cache_key' => implode('_', array_filter([$name, $table['schema'] ?? '', $table['name'] ?? '', $which], fn ($part) => $part !== '')),
        ];
    }
}
