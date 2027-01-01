<?php

namespace Socket\Core\Stripe;

use Socket\Core\Caller;
use Socket\Core\Dashboard\Vercel;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Schema\Catalog;
use Socket\Core\Support\Json;
use Socket\Core\Support\JsonObject;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Resource;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;

/**
 * Stripe data in a project's own database, kept up to date. The schema "stripe" has the tables of the
 * Stripe Sync Engine, so an app that reads them needs no change.
 *
 * - installing makes the tables and tells Stripe where to send changes
 * - Stripe's messages arrive at /socket/v1/stripe/webhook. A message only says that something changed:
 *   the object is then read from Stripe as it is now, since messages arrive in any order
 * - the jobs copy everything page by page, and again now and then, for messages that got lost
 *
 * The key and the signing secret are sealed in the project's settings. They are in no table, no backup and
 * no branch.
 */
final class Stripe
{
    private const API = 'https://api.stripe.com';

    /** The shape Stripe gives its answers, the one the tables were made for */
    private const SHAPE = '2025-02-24.acacia';

    /** How an address at Stripe is marked as Socket's */
    private const MARK = 'socket-stripe-sync';

    private const HOUR = 3600;

    /** How often a copy starts again after Stripe was out of reach, before that kind of object is given up */
    private const TRIES = 5;

    /** table => what Stripe calls one, where the list is, and what else to ask for */
    private const KINDS = [
        'products' => ['product', '/v1/products', []], 'coupons' => ['coupon', '/v1/coupons', []], 'prices' => ['price', '/v1/prices', []], 'plans' => ['plan', '/v1/plans', []],
        'customers' => ['customer', '/v1/customers', []], 'subscriptions' => ['subscription', '/v1/subscriptions', ['status' => 'all']],
        'subscription_schedules' => ['subscription_schedule', '/v1/subscription_schedules', []], 'invoices' => ['invoice', '/v1/invoices', []], 'charges' => ['charge', '/v1/charges', []],
        'setup_intents' => ['setup_intent', '/v1/setup_intents', []], 'payment_methods' => ['payment_method', '/v1/payment_methods', []], 'payment_intents' => ['payment_intent', '/v1/payment_intents', []],
        'tax_ids' => ['tax_id', '/v1/tax_ids', []], 'credit_notes' => ['credit_note', '/v1/credit_notes', []], 'disputes' => ['dispute', '/v1/disputes', []],
        'early_fraud_warnings' => ['radar.early_fraud_warning', '/v1/radar/early_fraud_warnings', []], 'refunds' => ['refund', '/v1/refunds', []],
        'checkout_sessions' => ['checkout.session', '/v1/checkout/sessions', ['expand' => ['data.line_items']]], 'reviews' => ['review', '/v1/reviews', []],
    ];

    private const EVENTS = [
        'charge' => 'captured expired failed pending refunded succeeded updated refund.updated dispute.created dispute.funds_reinstated dispute.funds_withdrawn dispute.updated dispute.closed',
        'customer' => 'created updated deleted subscription.created subscription.deleted subscription.paused subscription.pending_update_applied subscription.pending_update_expired subscription.trial_will_end subscription.resumed subscription.updated tax_id.created tax_id.updated tax_id.deleted',
        'coupon' => 'created updated deleted', 'product' => 'created updated deleted', 'price' => 'created updated deleted', 'plan' => 'created updated deleted',
        'checkout.session' => 'async_payment_failed async_payment_succeeded completed expired',
        'invoice' => 'created deleted finalized finalization_failed paid payment_action_required payment_failed payment_succeeded upcoming sent voided marked_uncollectible updated',
        'setup_intent' => 'canceled created requires_action setup_failed succeeded', 'subscription_schedule' => 'aborted canceled completed created expiring released updated',
        'payment_method' => 'attached automatically_updated detached updated', 'payment_intent' => 'amount_capturable_updated canceled created partially_funded payment_failed processing requires_action succeeded',
        'credit_note' => 'created updated voided', 'radar.early_fraud_warning' => 'created updated', 'refund' => 'created failed updated', 'review' => 'closed opened', 'entitlements' => 'active_entitlement_summary.updated',
    ];

    private const DELETED = ['customer.deleted', 'product.deleted', 'price.deleted', 'plan.deleted', 'invoice.deleted', 'coupon.deleted', 'customer.tax_id.deleted'];

    public function __construct(private Project $project) {}

    // ------------------------------------------------------------------ what the page shows

    public function view(): array
    {
        $saved = $this->saved();
        $run = $saved === null || $this->status() !== 'installed' ? null : $this->last();
        $this->project->copying = $run !== null && $run['closed_at'] === null;

        return [
            'connected' => $saved !== null, 'mode' => $saved['mode'] ?? null, 'webhook' => isset($saved['webhook']) ? 'on' : 'off', 'webhookUrl' => $saved['webhook']['url'] ?? null,
            'webhookProblem' => $saved['webhookProblem'] ?? null, 'syncing' => $this->project->copying,
        ];
    }

    // ------------------------------------------------------------------ installing and removing

    /** With a key again, an installed copy goes on with the new one */
    public function install(mixed $key): void
    {
        $key = is_string($key) ? trim($key) : '';
        if (str_starts_with($key, 'pk_')) {
            throw new Fail(400, 'refused', 'This is a publishable key, which cannot read your data. Use the secret key, or better a restricted key (rk_...).');
        }
        if (! preg_match('/^(sk|rk)_(live|test)_[A-Za-z0-9]{10,}$/D', $key, $m)) {
            throw new Fail(400, 'refused', 'A Stripe secret key starts with sk_live_, sk_test_, rk_live_ or rk_test_.');
        }
        $this->alone(function () use ($key, $m) {
            $this->mustBeOurs('This database already has a schema named "stripe" that Socket did not make. Rename it first: the sync needs that name and would change what is in it.');
            [$status, $account] = $this->call($key, 'GET', '/v1/account');
            if ($status === 0) {
                throw new Fail(502, 'unreachable', 'This server could not reach Stripe. Check its internet access.');
            }
            if ($status !== 200 || ! isset($account['id'])) {
                throw new Fail(400, 'refused', self::why($status, $account, 'Stripe refused the key'));
            }
            $before = $this->saved();
            try {
                $this->tables();
                $this->tell('installing', ['startTime' => time() * 1000]);
                $this->put('accounts', [$account], $account['id'], Time::now());
                $saved = ['key' => Seal::close($this->project, 'stripe', $key), 'mode' => $m[2], 'account' => $account['id']] + $this->listen($key);
                $this->save($saved);
                $old = isset($before['webhook']) ? Seal::open($this->project, 'stripe', $before['key']) : null;
                if ($old !== null && $old !== $key) {
                    // The address from before may sit in another Stripe account, which only the old key can reach
                    $this->call($old, 'DELETE', '/v1/webhook_endpoints/'.rawurlencode($before['webhook']['id']));
                }
                $this->tell('installed', ['installedAt' => time() * 1000]);
                $this->start($account['id']);
            } catch (\Throwable $error) {
                $why = self::plain($error->getMessage());
                $this->project->host?->log('stripe', 'error', "Installing failed: {$why}", ['at' => basename($error->getFile()).':'.$error->getLine()]);
                if (in_array('stripe', $this->project->catalog()->schemas, true)) {
                    $this->tell('install error', ['errorMessage' => mb_substr($why, 0, 300)]);
                }
                throw new Fail(500, 'not_installed', "Installing failed: {$why}");
            }
        });
    }

    /** Takes away the tables with everything in them, the address at Stripe and the key */
    public function uninstall(): void
    {
        $this->alone(function () {
            $this->mustBeOurs('The schema "stripe" of this database was not made by Socket.');
            $there = in_array('stripe', $this->project->catalog()->schemas, true);
            $there && $this->tell('uninstalling', ['startTime' => time() * 1000]);
            $this->disconnect();
            if ($there) {
                try {
                    $this->project->engine()->script('drop schema if exists stripe cascade');
                } catch (\Throwable $error) {
                    $this->tell('uninstall error', ['errorMessage' => mb_substr($error->getMessage(), 0, 300)]);
                    throw $error;
                }
            }
            // Last, so that what failed half way can be tried again with the key
            $this->saved() === null || $this->save(null);
        });
    }

    /** When a project goes: Stripe stops sending, and the key goes too */
    public function forget(): void
    {
        if ($this->saved() !== null) {
            $this->disconnect();
            $this->save(null);
        }
    }

    private function disconnect(): void
    {
        $saved = $this->saved();
        if (isset($saved['webhook']) && ($key = Seal::open($this->project, 'stripe', $saved['key'])) !== null) {
            $this->call($key, 'DELETE', '/v1/webhook_endpoints/'.rawurlencode($saved['webhook']['id']));
        }
    }

    /** A copy that is running ends after the page it is at */
    private function alone(\Closure $work): void
    {
        $note = $this->project->path('stripe.stop');
        @touch($note);
        try {
            if (! $this->project->db->lock($this->lock(), 40)) {
                throw new Fail(409, 'busy', 'Something is already running for this project.');
            }
        } finally {
            @unlink($note);
        }
        try {
            $work();
        } finally {
            $this->project->db->unlock($this->lock());
        }
    }

    private function lock(string $what = 'stripe'): string
    {
        return $this->project->config['prefix'].$what;
    }

    // ------------------------------------------------------------------ the state people see: a comment on the schema

    private function status(): ?string
    {
        $said = json_decode($this->project->catalog()->comments['stripe'] ?? '', true);

        return is_array($said) && is_string($said['status'] ?? null) ? $said['status'] : null;
    }

    private function tell(string $status, array $more = []): void
    {
        $this->project->engine()->script("comment on schema stripe is '".str_replace("'", "''", Json::encode(['status' => $status, 'newVersion' => self::fields()['version']] + $more))."'");
    }

    private function mustBeOurs(string $otherwise): void
    {
        if (in_array('stripe', $this->project->catalog()->schemas, true) && $this->status() === null) {
            throw new Fail(409, 'refused', $otherwise);
        }
    }

    private function saved(): ?array
    {
        return $this->project->settings['stripe'] ?? null;
    }

    private function save(?array $values): void
    {
        $this->project->host->refresh($this->project);
        $this->project->host->saveSettings($this->project, array_diff_key($this->project->settings, ['stripe' => 1]) + ($values === null ? [] : ['stripe' => $values]));
    }

    // ------------------------------------------------------------------ the tables

    /** @return array{version:string,tables:array<string,array<string,string>>} */
    private static function fields(): array
    {
        static $fields;

        return $fields ??= json_decode(Resource::text('stripe.json'), true);
    }

    /** Makes what is not there yet: everything the first time, and later what a newer version has more */
    private function tables(): void
    {
        $engine = $this->project->engine();
        if (! in_array('stripe', $this->project->catalog()->schemas, true)) {
            // Marked at once, so that what an install leaves behind half way is known as Socket's
            $engine->script("create schema stripe; comment on schema stripe is '{\"status\":\"installing\"}';
                alter default privileges in schema stripe revoke all on tables from anon, authenticated");
        }
        $types = ['text' => 'text', 'bool' => 'boolean', 'int' => 'bigint', 'number' => 'numeric', 'json' => 'jsonb'];
        $sql = [];
        foreach (self::fields()['tables'] + ['accounts' => []] as $name => $columns) {
            $columns = array_map(fn ($type) => $types[$type], $columns);
            $table = $this->project->catalog()->find('stripe', $name);
            if ($table === null) {
                $list = implode(', ', array_map(fn ($column, $type) => "\"{$column}\" {$type}", array_keys($columns), $columns));
                $sql[] = "create table stripe.{$name} (id text primary key, _raw_data jsonb not null, _last_synced_at timestamptz, _updated_at timestamptz not null default now(), _account_id text not null".($list === '' ? '' : ", {$list}").')';
                $name === 'accounts' || $sql[] = "create index idx_{$name}_account_id on stripe.{$name} (_account_id)";

                continue;
            }
            foreach (array_diff_key($columns, $table['columns']) as $column => $type) {
                $sql[] = "alter table stripe.{$name} add column \"{$column}\" {$type}";
            }
        }
        if ($this->project->catalog()->find('stripe', '_sync_runs') === null) {
            $sql[] = 'create table stripe._sync_runs (_account_id text not null, started_at timestamptz not null, closed_at timestamptz, triggered_by text, max_concurrent integer not null default 1, error_message text, updated_at timestamptz not null default now(), primary key (_account_id, started_at))';
            $sql[] = "create table stripe._sync_obj_runs (_account_id text not null, run_started_at timestamptz not null, object text not null, status text not null default 'pending', started_at timestamptz, completed_at timestamptz,
                processed_count integer not null default 0, page_cursor text, priority integer not null default 0, tries integer not null default 0, error_message text, updated_at timestamptz not null default now(), primary key (_account_id, run_started_at, object))";
            $count = fn (string $status) => "sum(case when o.status = '{$status}' then 1 else 0 end)";
            $sql[] = "create view stripe.sync_runs as select r._account_id as account_id, r.started_at, r.closed_at, r.triggered_by, r.max_concurrent, coalesce(sum(o.processed_count), 0) as total_processed, count(o.object) as total_objects,
                {$count('complete')} as complete_count, {$count('error')} as error_count, {$count('running')} as running_count, {$count('pending')} as pending_count, coalesce(r.error_message, max(o.error_message)) as error_message,
                case when r.closed_at is null and {$count('pending')} = count(o.object) then 'pending' when r.closed_at is null then 'running' when r.error_message is not null or {$count('error')} > 0 then 'error' else 'complete' end as status
                from stripe._sync_runs r left join stripe._sync_obj_runs o on o._account_id = r._account_id and o.run_started_at = r.started_at group by r._account_id, r.started_at, r.closed_at, r.triggered_by, r.max_concurrent, r.error_message";
            $sql[] = "create view stripe.sync_obj_progress as select o._account_id as account_id, o.run_started_at, o.object, case when o.status = 'complete' then 100.0 else 0.0 end as pct_complete, o.processed_count as processed
                from stripe._sync_obj_runs o where o.run_started_at = (select max(s.started_at) from stripe._sync_runs s where s._account_id = o._account_id)";
        }
        foreach (array_chunk($sql, 12) as $part) {
            $engine->script(implode(";\n", $part));
        }
    }

    /**
     * Saves objects as they are at Stripe now. What was read later stays, whatever comes in late.
     *
     * @param  list<array<string,mixed>>  $objects
     */
    private function put(string $table, array $objects, string $account, string $read): void
    {
        $db = $this->project->db;
        $columns = self::fields()['tables'][$table] ?? [];
        $names = ['id', '_raw_data', '_last_synced_at', '_updated_at', '_account_id', ...array_keys($columns)];
        $objects = array_column(array_filter($objects, fn ($one) => is_string($one['id'] ?? null) && $one['id'] !== ''), null, 'id');
        // Small portions: a database on a shared host takes no large statement
        foreach (array_chunk($objects, 20) as $part) {
            if (! $db->lock($this->lock('stripe-rows'), 20)) {
                throw new \RuntimeException('The tables are busy');
            }
            try {
                $ids = array_column($part, 'id');
                $newer = $db->column($this->project->sql("select id from {stripe.{$table}} where id in (".implode(', ', array_fill(0, count($ids), '?')).') and _last_synced_at > ?'), [...$ids, $read]);
                $rows = [];
                foreach ($part as $one) {
                    if (! in_array($one['id'], $newer, true)) {
                        $rows[] = ['id' => $one['id'], '_raw_data' => new JsonObject($one), '_last_synced_at' => $read.'+00', '_updated_at' => Time::now().'+00', '_account_id' => $account]
                            + array_combine(array_keys($columns), array_map(fn ($name, $type) => self::value($one[$name] ?? null, $type), array_keys($columns), $columns));
                    }
                }
                if ($rows !== []) {
                    $this->project->engine()->insert(Caller::service(), $this->table($table), $rows, $names, ['columns' => ['id'], 'update' => true], false, false);
                }
            } finally {
                $db->unlock($this->lock('stripe-rows'));
            }
        }
    }

    private function table(string $name): array
    {
        return $this->project->catalog()->find('stripe', $name) ?? throw new \RuntimeException("The table stripe.{$name} is not there any more. Remove the integration and install it again.");
    }

    private static function value(mixed $value, string $type): mixed
    {
        if ($value === null || $type === 'json') {
            return $value;
        }
        if ($value instanceof JsonObject && is_scalar($value->fields['id'] ?? null)) {
            // Stripe can send the whole object where it usually sends its ID
            $value = $value->fields['id'];
        }

        return match ($type) {
            'bool' => is_bool($value) ? $value : null,
            'int' => is_int($value) || (is_string($value) && preg_match('/^-?\d{1,18}$/D', $value)) ? (int) $value : null,
            'number' => is_numeric($value) ? $value : null,
            default => is_string($value) ? $value : (is_bool($value) ? ($value ? 'true' : 'false') : Json::encode($value)),
        };
    }

    /** Saves objects of one kind, and the rows that belong to them */
    private function keep(string $table, array $objects, string $account, string $read, string $key): void
    {
        $this->put($table, $objects, $account, $read);
        $children = ['subscriptions' => ['items', 'subscription_items', 'subscription'], 'checkout_sessions' => ['line_items', 'checkout_session_line_items', 'checkout_session']][$table] ?? null;
        if ($children === null) {
            return;
        }
        [$field, $below, $parent] = $children;
        $rows = [];
        foreach ($objects as $one) {
            $list = $one[$field] ?? null;
            if (! $list instanceof JsonObject || ! is_array($list->fields['data'] ?? null)) {
                continue;
            }
            $items = array_map(fn ($item) => $item->fields, array_filter($list->fields['data'], fn ($item) => $item instanceof JsonObject));
            while (($list->fields['has_more'] ?? false) === true && $items !== []) {
                $query = ['limit' => 100, 'starting_after' => end($items)['id'] ?? ''] + ($below === 'subscription_items' ? ['subscription' => $one['id']] : []);
                $list = new JsonObject($this->mustRead($key, $below === 'subscription_items' ? '/v1/subscription_items' : '/v1/checkout/sessions/'.rawurlencode($one['id']).'/line_items', $query));
                $more = array_map(fn ($item) => $item->fields, array_filter($list->fields['data'] ?? [], fn ($item) => $item instanceof JsonObject));
                if ($more === []) {
                    break;
                }
                $items = [...$items, ...$more];
            }
            foreach ($items as $item) {
                $rows[] = [$parent => $one['id']] + $item + ($below === 'subscription_items' ? ['deleted' => false] : []);
            }
            if ($below === 'subscription_items') {
                $this->gone($one['id'], array_column($items, 'id'), $read);
            }
        }
        $this->put($below, $rows, $account, $read);
    }

    /** Items that a subscription has no more */
    private function gone(string $subscription, array $left, string $read): void
    {
        $there = $this->project->db->column($this->project->sql('select id from {stripe.subscription_items} where subscription = ? and (deleted is null or deleted = ?) and (_last_synced_at is null or _last_synced_at <= ?)'), [$subscription, false, $read]);
        $away = array_values(array_diff($there, $left));
        if ($away !== []) {
            $this->project->engine()->update(Caller::service(), $this->table('subscription_items'), 't.id in ('.implode(', ', array_map($this->quote(...), $away)).')', ['deleted' => true, '_last_synced_at' => $read.'+00', '_updated_at' => Time::now().'+00'], false);
        }
    }

    private function quote(string $text): string
    {
        return "'".str_replace("'", "''", $text)."'";
    }

    // ------------------------------------------------------------------ Stripe's messages

    /** The same answer whether there is no Stripe here or the message is not from Stripe */
    public function receive(Request $request): Reply
    {
        $saved = $this->saved();
        $body = $request->body();
        $secret = isset($saved['webhook']) ? Seal::open($this->project, 'stripe-webhook', $saved['webhook']['secret']) : null;
        if ($secret === null || ! self::signed($body, $request->header('stripe-signature'), $secret)) {
            return Reply::json(['message' => 'The signature is missing or wrong'], 400);
        }
        try {
            $event = Json::decode($body);
            if ($this->status() === 'installed' && $event instanceof JsonObject) {
                $this->apply($event->fields, $saved);
                $run = $this->last();
                $this->project->copying = $run !== null && $run['closed_at'] === null;
            }

            return Reply::json(['message' => 'received']);
        } catch (\Throwable $error) {
            // Stripe sends it again later, for up to three days
            $this->project->host?->log('stripe', 'error', 'A message was not saved: '.self::plain($error->getMessage()), ['at' => basename($error->getFile()).':'.$error->getLine()]);

            return Reply::json(['message' => 'The message could not be saved'], 500);
        }
    }

    /** https://docs.stripe.com/webhooks#verify-manually */
    public static function signed(string $body, string $header, string $secret, ?int $now = null): bool
    {
        $time = '';
        $signatures = [];
        foreach (explode(',', $header) as $part) {
            [$name, $value] = array_map(trim(...), explode('=', $part, 2) + ['', '']);
            $name === 't' && $time = $value;
            // More than one while the signing secret is being replaced
            $name === 'v1' && $signatures[] = $value;
        }
        // Stripe signs the time too, so that a message caught on its way cannot be sent again later
        if ($secret === '' || ! preg_match('/^\d{1,12}$/D', $time) || abs(($now ?? time()) - (int) $time) > 300) {
            return false;
        }
        $wanted = hash_hmac('sha256', "{$time}.{$body}", $secret);

        return array_filter($signatures, fn ($one) => hash_equals($wanted, strtolower($one))) !== [];
    }

    private function apply(array $event, array $saved): void
    {
        $type = (string) ($event['type'] ?? '');
        $object = ($event['data'] ?? null) instanceof JsonObject ? ($event['data']->fields['object'] ?? null) : null;
        if (! $object instanceof JsonObject) {
            return;
        }
        $object = $object->fields;
        if ($type === 'entitlements.active_entitlement_summary.updated') {
            $this->entitled($object, $saved['account']);

            return;
        }
        $kind = $object['object'] ?? null;
        $table = array_key_first(array_filter(self::KINDS, fn ($one) => $one[0] === $kind));
        // An invoice that is only coming up has no ID yet
        if ($table === null || ! is_string($object['id'] ?? null) || $object['id'] === '') {
            return;
        }
        $key = $this->key($saved);
        // One message about an object at a time: what one reads must not be written after another deleted it
        $lock = $this->lock("stripe:{$object['id']}");
        if (! $this->project->db->lock($lock, 20)) {
            throw new \RuntimeException('Another message about the same object is taking long');
        }
        try {
            $read = Time::now();
            $gone = ($object['deleted'] ?? false) === true || in_array($type, self::DELETED, true);
            if (! $gone) {
                [$status, $now] = $this->patiently($key, self::KINDS[$table][1].'/'.rawurlencode($object['id']), $table === 'checkout_sessions' ? ['expand' => ['line_items']] : []);
                if ($status === 200 && ($now['deleted'] ?? false) !== true) {
                    $this->keep($table, [$now], $saved['account'], $read, $key);

                    return;
                }
                if ($status !== 200) {
                    if ($status === 404) {
                        // Deleted since. Stripe sends a message about that too.
                        return;
                    }
                    throw new \RuntimeException(self::why($status, $now, 'Stripe refused to show the object'));
                }
            }
            if (isset(self::fields()['tables'][$table]['deleted'])) {
                $this->put($table, [['deleted' => true] + $object], $saved['account'], $read);
            } else {
                $this->project->engine()->delete(Caller::service(), $this->table($table), 't.id = '.$this->quote($object['id']));
            }
        } finally {
            $this->project->db->unlock($lock);
        }
    }

    /** What a customer is entitled to. This message holds all of it. */
    private function entitled(array $summary, string $account): void
    {
        $customer = $summary['customer'] ?? null;
        $list = $summary['entitlements'] ?? null;
        if (! is_string($customer) || ! $list instanceof JsonObject) {
            return;
        }
        $rows = [];
        foreach ($list->fields['data'] ?? [] as $one) {
            if ($one instanceof JsonObject) {
                $rows[] = ['customer' => $customer, 'feature' => self::value($one->fields['feature'] ?? null, 'text')] + array_intersect_key($one->fields, array_flip(['id', 'object', 'livemode', 'lookup_key']));
            }
        }
        $read = Time::now();
        $this->project->engine()->delete(Caller::service(), $this->table('active_entitlements'), 't.customer = '.$this->quote($customer).($rows === [] ? '' : ' and t.id not in ('.implode(', ', array_map(fn ($row) => $this->quote((string) ($row['id'] ?? '')), $rows)).')'));
        $this->put('active_entitlements', $rows, $account, $read);
    }

    // ------------------------------------------------------------------ copying everything

    /** @return ?array{started_at:string,closed_at:?string,error_message:?string} */
    private function last(): ?array
    {
        return $this->project->catalog()->find('stripe', '_sync_runs') === null ? null
            : $this->project->db->one($this->project->sql('select started_at, closed_at, error_message from {stripe._sync_runs} where _account_id = ? order by started_at desc limit 1'), [$this->saved()['account'] ?? '']);
    }

    private function isDue(?array $last, bool $told): bool
    {
        if ($last === null) {
            return true;
        }
        // A key that may not read some kind of object is no reason to hurry. Stripe out of reach is one.
        return time() - Time::unix($last['closed_at']) >= ($last['error_message'] !== null ? self::HOUR : ($told ? 24 : 6) * self::HOUR);
    }

    private function start(string $account): void
    {
        $db = $this->project->db;
        $now = gmdate('Y-m-d H:i:s').'.000000';
        $db->transaction(function () use ($db, $account, $now) {
            $old = gmdate('Y-m-d H:i:s', time() - 30 * 86400);
            $db->run($this->project->sql('delete from {stripe._sync_obj_runs} where run_started_at < ?'), [$old]);
            $db->run($this->project->sql('delete from {stripe._sync_runs} where started_at < ?'), [$old]);
            $db->run($this->project->sql("update {stripe._sync_runs} set closed_at = ?, error_message = 'Started again' where _account_id = ? and closed_at is null"), [$now, $account]);
            $db->run($this->project->sql("insert into {stripe._sync_runs} (_account_id, started_at, triggered_by, max_concurrent, updated_at) select ?, ?, 'socket', 1, ? where not exists (select 1 from {stripe._sync_runs} as r where r._account_id = ? and r.started_at = ?)"), [$account, $now, $now, $account, $now]);
            $db->run($this->project->sql('delete from {stripe._sync_obj_runs} where _account_id = ? and run_started_at = ?'), [$account, $now]);
            $db->run($this->project->sql("update {stripe._sync_runs} set closed_at = null, error_message = null where _account_id = ? and started_at = ?"), [$account, $now]);
            foreach (array_keys(self::KINDS) as $at => $table) {
                $db->run($this->project->sql("insert into {stripe._sync_obj_runs} (_account_id, run_started_at, object, status, processed_count, priority, tries, updated_at) values (?, ?, ?, 'pending', 0, ?, 0, ?)"), [$account, $now, $table, $at, $now]);
            }
        });
        $this->project->copying = true;
    }

    /** Copies everything now, whenever the last time was */
    public function startNow(): void
    {
        $saved = $this->saved();
        if ($saved === null || $this->status() !== 'installed') {
            throw new Fail(409, 'refused', 'Stripe is not connected to this project.');
        }
        $last = $this->last();
        if ($last === null || $last['closed_at'] !== null) {
            $this->alone(fn () => $this->start($saved['account']));
        }
        $this->project->copying = true;
    }

    /** Goes on with a copy, or starts the next one where that is due, for about so many seconds */
    public function tick(int $seconds): void
    {
        $until = microtime(true) + $seconds;
        $saved = $this->saved();
        // Not there after a backup from before was brought back, for example. Nothing is made here.
        if ($saved === null || $this->status() !== 'installed') {
            return;
        }
        $last = $this->last();
        if ($last !== null && $last['closed_at'] !== null && ! $this->isDue($last, isset($saved['webhook']))) {
            return;
        }
        if (! $this->project->db->lock($this->lock())) {
            return;
        }
        try {
            $key = $this->key($saved);
            $last = $this->last();
            if ($last === null || $last['closed_at'] !== null) {
                $this->hear($saved, $key);
                $this->start($saved['account']);
                $last = $this->last();
            }
            $at = [$saved['account'], $last['started_at']];
            $db = $this->project->db;
            while (microtime(true) < $until && ! is_file($this->project->path('stripe.stop'))) {
                $next = $db->one($this->project->sql("select object, page_cursor, tries from {stripe._sync_obj_runs} where _account_id = ? and run_started_at = ? and status in ('pending', 'running') order by priority limit 1"), $at);
                if ($next === null || ! isset(self::KINDS[$next['object']])) {
                    $lost = $db->value($this->project->sql("select count(*) from {stripe._sync_obj_runs} where _account_id = ? and run_started_at = ? and status = 'error' and tries >= ?"), [...$at, self::TRIES]);
                    $this->close($at, $lost > 0 ? 'Stripe could not be reached for some of the data. Trying again within the hour.' : null);
                    break;
                }
                if (! $this->page($next, $at, $saved['account'], $key)) {
                    break;
                }
            }
        } finally {
            $this->project->db->unlock($this->lock());
        }
    }

    private function close(array $at, ?string $why): void
    {
        $this->project->db->run($this->project->sql('update {stripe._sync_runs} set closed_at = ?, error_message = ?, updated_at = ? where _account_id = ? and started_at = ?'), [Time::now(), $why, Time::now(), ...$at]);
    }

    /** One page of one kind of object. @return bool whether to go on now */
    private function page(array $next, array $at, string $account, string $key): bool
    {
        $table = $next['object'];
        $note = function (array $set) use ($table, $at) {
            $set += ['updated_at' => Time::now()];
            $this->project->db->run($this->project->sql('update {stripe._sync_obj_runs} set '.implode(', ', array_map(fn ($name) => "{$name} = ?", array_keys($set))).' where _account_id = ? and run_started_at = ? and object = ?'), [...array_values($set), ...$at, $table]);
        };
        $next['page_cursor'] === null && (int) $next['tries'] === 0 && $note(['status' => 'running', 'started_at' => Time::now()]);
        $read = Time::now();
        [$status, $answer] = $this->patiently($key, self::KINDS[$table][1], ['limit' => 100] + self::KINDS[$table][2] + ($next['page_cursor'] === null ? [] : ['starting_after' => $next['page_cursor']]));
        if ($status === 401) {
            $note(['status' => 'error', 'completed_at' => Time::now(), 'error_message' => self::why($status, $answer, 'Stripe refused the key')]);
            $this->close($at, self::why($status, $answer, 'Stripe refused the key'));

            return false;
        }
        if ($status === 400 && $next['page_cursor'] !== null && self::error($answer)['param'] === 'starting_after') {
            // The last one of the page before was deleted in the meantime
            $note(['page_cursor' => null, 'processed_count' => 0]);

            return true;
        }
        if ($status === 0 || $status === 429 || $status >= 500) {
            $tries = (int) $next['tries'] + 1;
            $why = self::why($status, $answer, 'Stripe could not be reached');
            $note(['tries' => $tries, 'error_message' => $why] + ($tries >= self::TRIES ? ['status' => 'error', 'completed_at' => Time::now()] : []));
            $tries >= self::TRIES && $this->project->host?->log('stripe', 'error', "Copying {$table} failed: {$why}");

            return false;
        }
        if ($status !== 200) {
            $why = self::why($status, $answer, 'Stripe refused to show them');
            $note(['status' => 'error', 'completed_at' => Time::now(), 'error_message' => $why]);
            $this->project->host?->log('stripe', 'warning', "Copying {$table} failed: {$why}");

            return true;
        }
        $objects = array_map(fn ($one) => $one->fields, array_values(array_filter(is_array($answer['data'] ?? null) ? $answer['data'] : [], fn ($one) => $one instanceof JsonObject)));
        try {
            $this->keep($table, $objects, $account, $read, $key);
        } catch (\Throwable $error) {
            $tries = (int) $next['tries'] + 1;
            $note(['tries' => $tries, 'error_message' => mb_substr(self::plain($error->getMessage()), 0, 300)] + ($tries >= self::TRIES ? ['status' => 'error', 'completed_at' => Time::now()] : []));
            $this->project->host?->log('stripe', 'error', "Saving {$table} failed: ".self::plain($error->getMessage()), ['at' => basename($error->getFile()).':'.$error->getLine()]);

            return false;
        }
        $more = ($answer['has_more'] ?? false) === true && $objects !== [];
        $count = (int) $this->project->db->value($this->project->sql('select processed_count from {stripe._sync_obj_runs} where _account_id = ? and run_started_at = ? and object = ?'), [...$at, $table]);
        $note(['processed_count' => $count + count($objects), 'tries' => 0, 'error_message' => null] + ($more ? ['page_cursor' => end($objects)['id']] : ['page_cursor' => null, 'status' => 'complete', 'completed_at' => Time::now()]));

        return true;
    }

    // ------------------------------------------------------------------ Stripe's side

    public function address(): string
    {
        return $this->project->url().'/socket/v1/stripe/webhook';
    }

    /** @return list<string> */
    private static function events(): array
    {
        $events = [];
        foreach (self::EVENTS as $of => $names) {
            array_push($events, ...array_map(fn ($name) => "{$of}.{$name}", explode(' ', $names)));
        }

        return $events;
    }

    /** Before a copy: has the project another address by now, or did Stripe stop sending? Then it is told again. */
    private function hear(array &$saved, string $key): void
    {
        $there = null;
        if (($saved['webhook']['url'] ?? null) === $this->address()) {
            [$status, $there] = $this->patiently($key, '/v1/webhook_endpoints/'.rawurlencode($saved['webhook']['id']));
            if ($status !== 404 && ($status !== 200 || ($there['status'] ?? '') !== 'disabled')) {
                return;
            }
        } elseif (! isset($saved['webhook']) && Vercel::hidden($this->address(), 'Stripe') !== null) {
            return;
        }
        isset($saved['webhook']) && $this->call($key, 'DELETE', '/v1/webhook_endpoints/'.rawurlencode($saved['webhook']['id']));
        $saved = array_diff_key($saved, ['webhook' => 1, 'webhookProblem' => 1]) + $this->listen($key);
        $this->save($saved);
    }

    /**
     * Asks Stripe to send changes to this project. Only an address with Socket's own mark and this very URL
     * is replaced: the account can have others, of a hosted project for example.
     *
     * @return array{webhook:array{id:string,url:string,secret:string}}|array{webhookProblem:string}
     */
    private function listen(string $key): array
    {
        $url = $this->address();
        if (($problem = Vercel::hidden($url, 'Stripe')) !== null) {
            return ['webhookProblem' => $problem];
        }
        [$status, $list] = $this->patiently($key, '/v1/webhook_endpoints', ['limit' => 100]);
        foreach ($status === 200 && is_array($list['data'] ?? null) ? $list['data'] : [] as $one) {
            $one = $one instanceof JsonObject ? $one->fields : [];
            if (($one['url'] ?? null) === $url && ($one['metadata'] ?? null) instanceof JsonObject && ($one['metadata']->fields['managed_by'] ?? null) === self::MARK) {
                $this->call($key, 'DELETE', '/v1/webhook_endpoints/'.rawurlencode((string) $one['id']));
            }
        }
        [$status, $made] = $status === 200 ? $this->call($key, 'POST', '/v1/webhook_endpoints', [
            'url' => $url, 'enabled_events' => self::events(), 'description' => 'Socket: keeps the stripe schema of a project up to date', 'metadata' => ['managed_by' => self::MARK],
        ]) : [$status, $list];
        if ($status !== 200 || ! is_string($made['secret'] ?? null) || ! is_string($made['id'] ?? null)) {
            return ['webhookProblem' => self::why($status, $made, 'Stripe gave no signing secret')];
        }

        return ['webhook' => ['id' => $made['id'], 'url' => $url, 'secret' => Seal::close($this->project, 'stripe-webhook', $made['secret'])]];
    }

    private function key(array $saved): string
    {
        return Seal::open($this->project, 'stripe', $saved['key']) ?? throw new \RuntimeException('The saved key cannot be read any more. Install again with a new one.');
    }

    private function mustRead(string $key, string $path, array $query): array
    {
        [$status, $answer] = $this->patiently($key, $path, $query);

        return $status === 200 ? $answer : throw new \RuntimeException(self::why($status, $answer, 'Stripe refused to show them'));
    }

    /** A question that may be asked twice. @return array{int,array} */
    private function patiently(string $key, string $path, array $query = []): array
    {
        for ($try = 1; ; $try++) {
            $answer = $this->call($key, 'GET', $path, $query);
            if ($try === 3 || ($answer[0] !== 0 && $answer[0] !== 429 && $answer[0] < 500)) {
                return $answer;
            }
            usleep($try * 700_000);
        }
    }

    private float $asked = 0;

    /** @return array{int,array<string,mixed>} the status, 0 when nobody answered, and the fields of the answer */
    private function call(string $key, string $method, string $path, array $fields = []): array
    {
        // No more than ten in a second. Stripe's own limit is shared with the shop.
        usleep((int) max(0, 100_000 - (microtime(true) - $this->asked) * 1_000_000));
        $this->asked = microtime(true);
        // expand[]=a, metadata[b]=c
        $text = preg_replace('/%5B\d+%5D=/', '%5B%5D=', http_build_query($fields, '', '&', PHP_QUERY_RFC3986));
        $url = rtrim(getenv('SOCKET_STRIPE_URL') ?: self::API, '/').$path.($method === 'GET' && $text !== '' ? "?{$text}" : '');
        $headers = ['authorization' => "Bearer {$key}", 'accept' => 'application/json', 'stripe-version' => self::SHAPE, 'user-agent' => 'Socket'];
        $answer = Outside::request($method, $url, $headers + ($method === 'POST' ? ['content-type' => 'application/x-www-form-urlencoded'] : []), $method === 'POST' ? $text : null, 30_000, 40_000_000, follow: false);
        try {
            $said = $answer['status'] === 0 ? null : Json::decode($answer['body']);
        } catch (\JsonException) {
            $said = null;
        }

        return [$answer['status'] === 200 && ! $said instanceof JsonObject ? 0 : $answer['status'], $said instanceof JsonObject ? $said->fields : []];
    }

    /** @return array{message:?string,param:?string} */
    private static function error(array $answer): array
    {
        $error = ($answer['error'] ?? null) instanceof JsonObject ? $answer['error']->fields : [];

        return ['message' => is_string($error['message'] ?? null) ? $error['message'] : null, 'param' => is_string($error['param'] ?? null) ? $error['param'] : null];
    }

    private static function why(int $status, array $answer, string $otherwise): string
    {
        return mb_substr(self::plain(self::error($answer)['message'] ?? ($status === 0 ? 'This server could not reach Stripe.' : "{$otherwise} (HTTP {$status})")), 0, 300);
    }

    /** No message of ours ever repeats a key, whatever Stripe's text quotes */
    private static function plain(string $text): string
    {
        return preg_replace('/\b(sk|rk|whsec)_[A-Za-z0-9_*]+/', '$1_...', $text);
    }
}
