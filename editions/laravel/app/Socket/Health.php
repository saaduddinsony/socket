<?php

namespace App\Socket;

use Socket\Core\Backup\Backups;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Uuid;

/**
 * What is wrong with this installation right now, and telling the owner: once when a problem begins, and once when
 * it is over. It runs with the host's cron, and after an answer where that is silent, because a cron entry that
 * stopped is itself something to tell.
 */
final class Health
{
    private const CHECKS = ['services' => 'Scheduled work', 'disk' => 'Disk space', 'database' => 'Database connections', 'backups' => 'Backups', 'certificate' => 'Certificate', 'errors' => 'Errors in the logs', 'update' => 'Updates'];

    /** A problem must be gone for this many looks in a row before it counts as over */
    private const MISSES = 2;

    private const READABLE = 'Alerts go to https:// addresses only, because anybody on the way could read them otherwise. Whoever runs this server can allow http:// with the command: socket:allow http';

    private const TRIES = 5;

    public function __construct(private Install $install, private Projects $projects, private Host $host) {}

    private function file(): string
    {
        return $this->install->path('health.php');
    }

    /** @return array{at?:string,ran?:list<string>,notes?:array<string,string>,issues?:list<array>,certificate?:array} */
    private function state(): array
    {
        try {
            return Install::read($this->file()) ?? [];
        } catch (\RuntimeException) {
            // Only a list of what was wrong. It begins anew.
            return [];
        }
    }

    // ------------------------------------------------------------------ when

    /** After an answer: only where nothing else has looked for a while */
    public static function after(): void
    {
        $health = app(self::class);
        $last = @filemtime($health->file());
        if ($last === false || $last < time() - 600) {
            try {
                app(\App\Dashboard\Webhooks::class)->tick(10);
            } catch (\Throwable) {
                // The next look tries again
            }
            $early = function_exists('fastcgi_finish_request') || function_exists('litespeed_finish_request');
            $health->run($early);
            $early && app(Releases::class)->due() && app(Releases::class)->look();
            // An update that was left alone goes on here, where no cron does it
            app(Updater::class)->tick($early ? 25 : 4);
        }
    }

    /** @param bool $patient whether nobody waits for this to end */
    public function run(bool $patient = true): void
    {
        $lock = @fopen($this->install->path('health.lock'), 'c');
        if ($lock === false || ! flock($lock, LOCK_EX | LOCK_NB)) {
            return;
        }
        try {
            clearstatcache(true, $this->file());
            if ((@filemtime($this->file()) ?: 0) > time() - 30) {
                return;
            }
            $state = $this->look($this->state(), $patient);
            Install::write($this->file(), $state);
            $told = $this->tell($state, $patient ? 40 : 4);
            if ($told !== $state) {
                Install::write($this->file(), $told);
            }
        } catch (\Throwable $error) {
            $this->host->log('health', 'error', $error->getMessage(), ['ref' => 'default']);
        } finally {
            flock($lock, LOCK_UN);
            fclose($lock);
        }
    }

    // ------------------------------------------------------------------ what

    private function look(array $state, bool $patient): array
    {
        $open = array_column(array_filter($state['issues'] ?? [], fn ($issue) => $issue['ended_at'] === null), null, 'key');
        [$found, $ran, $notes] = [[], [], []];
        $certificate = $state['certificate'] ?? [];
        foreach (array_keys(self::CHECKS) as $check) {
            try {
                $findings = match ($check) {
                    'services' => $this->schedule(),
                    'disk' => $this->disk($open),
                    'database' => $this->connections($open),
                    'backups' => $this->backups(),
                    'certificate' => $this->certificate($certificate, $patient),
                    'errors' => $this->errors($open),
                    'update' => $this->update(),
                };
                if (is_string($findings)) {
                    $notes[$check] = $findings;

                    continue;
                }
                $ran[] = $check;
                foreach ($findings as $one) {
                    $found[$one['key']] = $one + ['check' => $check, 'project' => null, 'link' => null];
                }
            } catch (\Throwable $error) {
                $notes[$check] = 'This check could not run: '.mb_substr($error->getMessage(), 0, 200);
            }
        }
        $now = gmdate('Y-m-d\TH:i:s\Z');
        $issues = [];
        foreach ($state['issues'] ?? [] as $issue) {
            if ($issue['ended_at'] === null) {
                $one = $found[$issue['key']] ?? null;
                if ($one !== null) {
                    // The numbers in the title move while the problem lasts
                    $issue = ['misses' => 0] + array_intersect_key($one, array_flip(['severity', 'title', 'detail', 'link'])) + $issue;
                    unset($found[$issue['key']]);
                } elseif (in_array($issue['check'], $ran, true) && ++$issue['misses'] >= self::MISSES) {
                    // A check that could not look ends nothing
                    $issue['ended_at'] = $now;
                }
            }
            if ($issue['ended_at'] === null || strtotime($issue['ended_at']) > time() - 30 * 86_400) {
                $issues[] = $issue;
            }
        }
        foreach ($found as $one) {
            $issues[] = ['id' => Uuid::v4(), 'opened_at' => $now, 'ended_at' => null, 'misses' => 0, 'open_alert' => null, 'end_alert' => null, 'tries' => 0] + $one;
        }

        return ['at' => $now, 'ran' => $ran, 'notes' => $notes, 'issues' => array_slice($issues, -300), 'certificate' => $certificate];
    }

    private static function finding(string $key, string $severity, string $title, string $detail, ?string $link = null, ?string $project = null): array
    {
        return ['key' => $key, 'severity' => $severity, 'title' => $title, 'detail' => $detail, 'link' => $link, 'project' => $project];
    }

    /** The name of a project behind what is said about it, where there is more than one */
    private static function of(Project $project): string
    {
        return $project->ref() === 'default' ? '' : ' of '.$project->config['name'];
    }

    /** @return iterable<Project> */
    private function each(): iterable
    {
        foreach ($this->projects->mains() as $entry) {
            $project = $this->projects->find($entry['ref']);
            if ($project !== null) {
                yield $project;
            }
        }
    }

    private function schedule(): array|string
    {
        $project = $this->projects->find('default');
        clearstatcache();
        $last = @filemtime($project->path('jobs.cron'));
        $since = $last ?: (strtotime((string) $this->install->get('installed_at')) ?: 0);
        if ($since > time() - 1800) {
            return [];
        }

        return [self::finding('services:cron', 'warning', $last === false ? 'The cron entry has never run' : 'The cron entry stopped running',
            'Scheduled jobs, daily backups and these checks only run while somebody uses your app. Add the line from Settings, General to the cron jobs of your hosting account, and let it run every minute.', '/project/:ref/settings/general')];
    }

    private function disk(array $open): array|string
    {
        $folder = $this->install->path();
        // A hosting account has a limit of its own, and only writing shows whether there is room under it
        $test = "{$folder}/room.tmp";
        $size = 2_000_000;
        $wrote = @file_put_contents($test, str_repeat("\0", $size));
        @unlink($test);
        if ($wrote !== $size) {
            return [self::finding('disk:full', 'critical', 'There is no room left to write files', 'Uploads, backups and settings cannot be saved. Delete files you no longer need in your hosting account, or ask your host for more room.')];
        }
        $free = function_exists('disk_free_space') ? @disk_free_space($folder) : false;
        if ($free === false) {
            return [];
        }
        $margin = isset($open['disk:space']) ? 1.3 : 1;
        if ($free >= 1e9 * $margin) {
            return [];
        }

        return [self::finding('disk:space', $free < 2e8 ? 'critical' : 'warning', 'Only '.round($free / 1e6).' MB are free on this disk', 'When it is full, uploads, backups and the database stop working. Delete files you no longer need, or ask your host for more room.')];
    }

    private function connections(array $open): array|string
    {
        $db = $this->projects->find('default')->db;
        if ($db->mysql) {
            // Only its own can be counted, and only where the host sets a limit for them
            $most = (int) $db->value('select @@max_user_connections');
            $used = $most === 0 ? 0 : (int) $db->value('select count(*) from information_schema.processlist where user = substring_index(current_user(), \'@\', 1)');
        } else {
            $most = (int) $db->value("select current_setting('max_connections')::int");
            $used = (int) $db->value('select count(*) from pg_stat_activity where datname is not null');
        }
        if ($most < 5 || $used < $most * (isset($open['database:connections']) ? 0.8 : 0.9)) {
            return [];
        }

        return [self::finding('database:connections', 'warning', "{$used} of {$most} database connections are in use", 'When all are in use, new requests fail. A plan with more of them helps, and so does a smaller number of requests at the same time.')];
    }

    private function backups(): array|string
    {
        $found = [];
        foreach ($this->each() as $project) {
            $status = (new Backups($project))->status();
            $of = self::of($project);
            $link = '/project/:ref/database/backups/scheduled';
            $newest = max([0, ...array_map(fn ($backup) => strtotime($backup['createdAt']) ?: 0, $status['backups'])]);
            $failed = $status['lastError'] === null ? 0 : (strtotime($status['lastError']['at']) ?: 0);
            if ($failed > $newest) {
                $found[] = self::finding('backups:failed:'.$project->ref(), 'critical', "The last backup{$of} failed", mb_substr($status['lastError']['message'], 0, 400), $link, $project->ref());
            } elseif ($status['intervalHours'] > 0 && $newest > 0 && $newest < time() - 49 * 3600) {
                $found[] = self::finding('backups:old:'.$project->ref(), 'warning', "The newest backup{$of} is ".intdiv(time() - $newest, 86_400).' days old', 'A backup is due every day, and none was made in that time.', $link, $project->ref());
            }
        }

        return $found;
    }

    /** @param array{host?:string,until?:int,at?:int,error?:string} $known asked again once in six hours */
    private function certificate(array &$known, bool $patient): array|string
    {
        $at = parse_url((string) $this->install->get('url'));
        $host = strtolower($at['host'] ?? '');
        if (($at['scheme'] ?? '') !== 'https' || $host === '') {
            return 'The address of this installation has no https, so there is no certificate to look at.';
        }
        if (! $patient && ($known['host'] ?? '') !== $host) {
            return 'Is looked at when the cron entry runs.';
        }
        if ($patient && (($known['host'] ?? '') !== $host || ($known['at'] ?? 0) < time() - (isset($known['error']) ? 3600 : 6 * 3600))) {
            $known = ['host' => $host, 'at' => time()] + $this->ask($host, $at['port'] ?? 443);
        }
        if (isset($known['error'])) {
            return $known['error'];
        }
        $days = (int) floor(($known['until'] - time()) / 86_400);

        return $days >= 14 ? [] : [self::finding("certificate:{$host}", $days < 3 ? 'critical' : 'warning', $days < 0 ? "The certificate of {$host} has run out" : "The certificate of {$host} runs out in {$days} ".($days === 1 ? 'day' : 'days'),
            'Browsers and apps refuse an address whose certificate has run out. Your host renews it: look under SSL/TLS Status in cPanel, or ask your host.')];
    }

    /** @return array{until:int}|array{error:string} */
    private function ask(string $host, int $port): array
    {
        if (! function_exists('stream_socket_client')) {
            return ['error' => 'This host does not let PHP look at the certificate.'];
        }
        $context = stream_context_create(['ssl' => ['capture_peer_cert' => true, 'verify_peer' => false, 'verify_peer_name' => false, 'SNI_enabled' => true, 'peer_name' => $host]]);
        $line = @stream_socket_client("ssl://{$host}:{$port}", $code, $why, 5, STREAM_CLIENT_CONNECT, $context);
        $certificate = $line === false ? null : (stream_context_get_params($line)['options']['ssl']['peer_certificate'] ?? null);
        $until = $certificate === null ? null : (openssl_x509_parse($certificate)['validTo_time_t'] ?? null);

        return $until === null ? ['error' => 'The certificate could not be read from here.'] : ['until' => (int) $until];
    }

    private function errors(array $open): array|string
    {
        $found = [];
        $names = ['auth' => 'Sign-in', 'jobs' => 'Scheduled work', 'storage' => 'Storage', 'functions' => 'Functions', 'ai' => 'The AI service', 'rest' => 'The Data API', 'realtime' => 'Realtime', 'webhooks' => 'Webhooks', 'backups' => 'Backups'];
        foreach ($this->each() as $project) {
            $since = gmdate('Y-m-d H:i:s', time() - 600);
            $counts = array_column($project->db->all($project->sql('select service, count(*) as n from {socket.logs} where level = ? and created_at > ? group by service'), ['error', $since]), 'n', 'service');
            foreach ($project->db->all($project->sql('select service, sum(server_errors) as n from {socket.traffic} where at > ? group by service'), [$since]) as $row) {
                $counts[$row['service']] = max((int) ($counts[$row['service']] ?? 0), (int) $row['n']);
            }
            foreach ($counts as $service => $n) {
                $key = 'errors:'.$project->ref().":{$service}";
                if ((int) $n >= (isset($open[$key]) ? 5 : 20)) {
                    $found[] = self::finding($key, 'warning', ($names[$service] ?? ucfirst((string) $service)).self::of($project)." had {$n} errors in 10 minutes", 'Open the logs to read them.', '/project/:ref/logs', $project->ref());
                }
            }
        }

        return $found;
    }

    private function update(): array|string
    {
        if (! Releases::enabled() || Package::number() === null) {
            return 'Looking for new versions is off here.';
        }
        $latest = app(Updater::class)->newer();

        return $latest === null ? [] : [self::finding('update:'.Releases::name($latest), 'info', 'Socket '.Releases::name($latest).' is ready to install', 'This server runs '.Package::name().'.', '/org/:org/updates')];
    }

    // ------------------------------------------------------------------ telling

    private function settings(): array
    {
        $project = $this->projects->find('default');
        $sealed = (string) $this->install->get('alerts', '');
        $open = $sealed === '' ? null : Seal::open($project, 'alerts', $sealed);

        return (json_decode($open ?? 'null', true) ?: []) + ['webhook' => null, 'headers' => [], 'mails' => []];
    }

    private function why(array $settings): ?string
    {
        return $settings['webhook'] !== null || $settings['mails'] !== [] ? null : 'No alert can be sent: neither a webhook address nor an email address is set. Problems are still listed here.';
    }

    /** What the dashboard gets. Values of headers can be keys, so only their names are shown. */
    public function shown(): array
    {
        $settings = $this->settings();
        $project = $this->projects->find('default');

        return ['webhookUrl' => $settings['webhook'], 'webhookHeaderNames' => array_keys($settings['headers']), 'emailTo' => $settings['mails'] === [] ? null : implode(', ', $settings['mails']),
            'emailAvailable' => true, 'emailFrom' => $project->setting('auth.SMTP_ADMIN_EMAIL') ?: 'no-reply@'.(parse_url($project->url(), PHP_URL_HOST) ?: 'localhost'), 'cannotSend' => $this->why($settings)];
    }

    public function save(array $given): array
    {
        $bad = fn (string $why) => new Fail(400, 'invalid', $why);
        $text = fn (string $name) => is_string($given[$name] ?? null) ? trim($given[$name]) : '';
        $url = $text('webhookUrl');
        if ($url !== '') {
            $at = parse_url($url);
            if (! preg_match('#^https?://#i', $url) || $at === false || ! isset($at['host']) || strlen($url) > 2000) {
                throw $bad('The webhook address must start with https://');
            }
            if (isset($at['user']) || isset($at['pass'])) {
                throw $bad('Put a key in a header, not in the address');
            }
            if (($why = Outside::wrong($url, $this->projects->find('default')->url())) !== null) {
                throw $bad($why);
            }
            if (Outside::readable($url, $this->projects->find('default')->url())) {
                throw $bad(self::READABLE);
            }
        }
        $settings = $this->settings();
        $headers = $settings['headers'];
        if (array_key_exists('webhookHeaders', $given)) {
            $headers = self::headers($given['webhookHeaders'], $bad);
        }
        $mails = preg_split('/[,;\s]+/', $text('emailTo'), -1, PREG_SPLIT_NO_EMPTY);
        if (count($mails) > 10) {
            throw $bad('At most 10 email addresses');
        }
        foreach ($mails as $mail) {
            if (strlen($mail) > 254 || filter_var($mail, FILTER_VALIDATE_EMAIL) === false) {
                throw $bad('"'.mb_substr($mail, 0, 100).'" is not an email address');
            }
        }
        // Keys in headers are for the address they were typed in for
        $same = $url !== '' && self::place($url) === self::place((string) $settings['webhook']);
        $new = ['webhook' => $url ?: null, 'headers' => $url === '' || (! $same && ! array_key_exists('webhookHeaders', $given)) ? [] : $headers, 'mails' => $mails];
        $sealed = Seal::close($this->projects->find('default'), 'alerts', json_encode($new, JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE));
        $this->install->change(fn (array $config) => ['alerts' => $sealed] + $config);
        $this->again();

        return $this->shown();
    }

    private static function place(string $url): string
    {
        $at = parse_url($url) ?: [];

        return strtolower(($at['scheme'] ?? '').'://'.($at['host'] ?? '')).':'.($at['port'] ?? '');
    }

    /** @return array<string,string> */
    private static function headers(mixed $given, \Closure $bad): array
    {
        $pairs = [];
        if (is_string($given)) {
            foreach (preg_split('/\R/', $given) as $line) {
                if (trim($line) !== '') {
                    $pairs[] = array_map('trim', explode(':', $line, 2)) + [1 => ''];
                }
            }
        } else {
            foreach ((array) $given as $name => $value) {
                $pairs[] = is_array($value) ? [trim((string) ($value['name'] ?? $value['key'] ?? '')), trim((string) ($value['value'] ?? ''))] : [trim((string) $name), trim((string) $value)];
            }
        }
        $headers = [];
        foreach ($pairs as [$name, $value]) {
            if (! preg_match("/^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/D", $name) || strlen($value) > 4000 || preg_match('/[^\x20-\x7e]/', $value) || in_array(strtolower($name), ['host', 'content-length', 'transfer-encoding', 'connection'], true)) {
                throw $bad('A header is written as "Name: value"');
            }
            $headers[$name] = $value;
        }

        return count($headers) > 20 ? throw $bad('At most 20 headers') : $headers;
    }

    /** Problems that are open are told through the new way */
    private function again(): void
    {
        $lock = @fopen($this->install->path('health.lock'), 'c');
        if ($lock === false || ! flock($lock, LOCK_EX)) {
            return;
        }
        $state = $this->state();
        if (isset($state['issues'])) {
            $state['issues'] = array_map(fn ($issue) => ['tries' => 0] + $issue, $state['issues']);
            Install::write($this->file(), $state);
            // The next look may come at once
            @touch($this->file(), time() - 60);
        }
        flock($lock, LOCK_UN);
        fclose($lock);
    }

    private function tell(array $state, int $seconds): array
    {
        $settings = $this->settings();
        if ($this->why($settings) !== null) {
            return $state;
        }
        $until = microtime(true) + $seconds;
        foreach ($state['issues'] as $index => $issue) {
            $over = $issue['ended_at'] !== null;
            $owes = $issue['tries'] < self::TRIES && ($over ? $issue['open_alert'] === 'sent' && $issue['end_alert'] !== 'sent' && strtotime($issue['ended_at']) > time() - 86_400 : $issue['open_alert'] !== 'sent');
            if (! $owes || microtime(true) > $until) {
                continue;
            }
            $result = $this->deliver($settings, $over ? 'ended' : 'opened', $issue);
            $state['issues'][$index] = [$over ? 'end_alert' : 'open_alert' => $result['delivered'] ? 'sent' : mb_substr(implode(' ', $result['failures']), 0, 500), 'tries' => $result['delivered'] ? 0 : $issue['tries'] + 1] + $issue;
        }

        return $state;
    }

    public function test(): array
    {
        $settings = $this->settings();
        if (($why = $this->why($settings)) !== null) {
            return ['delivered' => false, 'failures' => [$why]];
        }

        return $this->deliver($settings, 'test', ['id' => 'test', 'check' => 'services', 'severity' => 'info', 'title' => 'Test alert', 'detail' => '', 'project' => null, 'opened_at' => gmdate('Y-m-d\TH:i:s\Z'), 'ended_at' => null]);
    }

    /** @return array{delivered:bool,failures:list<string>} */
    private function deliver(array $settings, string $event, array $issue): array
    {
        $server = parse_url((string) $this->install->get('url'), PHP_URL_HOST) ?: 'Socket';
        $line = match ($event) {
            'test' => "Test alert from Socket on {$server}. Alerts will arrive like this.",
            'ended' => "Over: {$issue['title']} ({$server})",
            default => ['critical' => 'Critical', 'warning' => 'Warning', 'info' => 'Note'][$issue['severity']].": {$issue['title']} ({$server})",
        };
        [$ways, $failures] = [0, []];
        if ($settings['webhook'] !== null) {
            $ways++;
            $text = $event === 'opened' && $issue['detail'] !== '' ? "{$line}\n{$issue['detail']}" : $line;
            // Slack reads "text", Discord reads "content", and other tools read the rest
            $body = json_encode(['text' => $text, 'content' => mb_substr($text, 0, 1900), 'source' => 'socket', 'server' => $server, 'event' => $event, 'issue' => ['id' => $issue['id'], 'check' => $issue['check'], 'severity' => $issue['severity'], 'title' => $issue['title'],
                'detail' => $issue['detail'], 'project' => $issue['project'], 'opened_at' => $issue['opened_at'], 'ended_at' => $issue['ended_at']]], JSON_UNESCAPED_SLASHES | JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
            $home = $this->projects->find('default')->url();
            $answer = Outside::readable($settings['webhook'], $home) ? ['status' => 0, 'error' => rtrim(self::READABLE, '.')] : Outside::request('POST', $settings['webhook'], ['content-type' => 'application/json', 'user-agent' => 'Socket'] + $settings['headers'], $body, 8000, 100_000, $home);
            if ($answer['status'] < 200 || $answer['status'] > 299) {
                $failures[] = match (true) {
                    $answer['status'] === 0 => 'The webhook could not be reached: '.($answer['error'] ?? 'no answer').'.',
                    $answer['status'] < 400 => "The webhook answered {$answer['status']} and points to another address. Enter the final address.",
                    default => "The webhook answered {$answer['status']}.",
                };
            }
        }
        if ($settings['mails'] !== []) {
            $ways++;
            $lines = [$line];
            if ($event !== 'test') {
                array_push($lines, ...array_filter(['', $issue['detail'], '', 'Began: '.gmdate('D, d M Y H:i', strtotime($issue['opened_at'])).' UTC', $issue['ended_at'] === null ? null : 'Ended: '.gmdate('D, d M Y H:i', strtotime($issue['ended_at'])).' UTC', '', 'The Issues page of the dashboard shows everything that is open.'], fn ($one) => $one !== null));
            }
            $text = implode("\n", $lines);
            try {
                foreach ($settings['mails'] as $mail) {
                    $this->host->sendMail($this->projects->find('default'), ['to' => $mail, 'subject' => mb_substr($line, 0, 200), 'html' => nl2br(htmlspecialchars($text, ENT_QUOTES), false), 'text' => $text]);
                }
            } catch (\Throwable $error) {
                $failures[] = 'The email could not be sent: '.mb_substr($error->getMessage(), 0, 300);
            }
        }

        return ['delivered' => count($failures) < $ways, 'failures' => $failures];
    }

    // ------------------------------------------------------------------ the page

    /** The problems of the installation and of one project, the checks, and how alerts go out */
    public function page(string $project): array
    {
        $state = $this->state();
        $seen = array_filter($state['issues'] ?? [], fn ($issue) => ($issue['project'] === null || $issue['project'] === $project || $project === 'default') && ($issue['ended_at'] === null || strtotime($issue['ended_at']) > time() - 7 * 86_400));
        $weight = ['critical' => 0, 'warning' => 1, 'info' => 2];
        usort($seen, fn ($a, $b) => [$a['ended_at'] !== null, $weight[$a['severity']], $b['opened_at']] <=> [$b['ended_at'] !== null, $weight[$b['severity']], $a['opened_at']]);

        return [
            'issues' => array_map(fn ($issue) => ['id' => $issue['id'], 'check' => $issue['check'], 'severity' => $issue['severity'], 'title' => $issue['title'], 'detail' => $issue['detail'], 'projectRef' => $issue['project'], 'link' => $issue['link'],
                'openedAt' => $issue['opened_at'], 'endedAt' => $issue['ended_at'], 'openAlert' => $issue['open_alert'], 'endAlert' => $issue['end_alert']], $seen),
            'alerts' => $this->shown(),
            'status' => ['on' => true, 'lastRunAt' => $state['at'] ?? null, 'checks' => array_map(fn ($check, $label) => ['check' => $check, 'label' => $label, 'ran' => in_array($check, $state['ran'] ?? [], true), 'note' => $state['notes'][$check] ?? null], array_keys(self::CHECKS), self::CHECKS)],
        ];
    }
}
