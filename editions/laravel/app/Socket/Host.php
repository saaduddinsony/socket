<?php

namespace App\Socket;

use App\Dashboard\Tokens;
use Illuminate\Support\Facades\Log;
use Socket\Core\Auth\Limits;
use Socket\Core\Dashboard\Audit;
use Socket\Core\Dashboard\Who;
use Socket\Core\Fail;
use Socket\Core\Host as Contract;
use Socket\Core\Project;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Symfony\Component\Mailer\Mailer;
use Symfony\Component\Mailer\Transport\Smtp\EsmtpTransport;
use Symfony\Component\Mime\Address as MailAddress;
use Symfony\Component\Mime\Email;

/** What Socket's core asks of the application around it. */
final class Host implements Contract
{
    public function __construct(private Install $install) {}

    public function sendMail(Project $project, array $mail): void
    {
        $set = fn (string $name, mixed $default = '') => $project->setting("auth.{$name}", $default) ?: $default;
        $from = $set('SMTP_ADMIN_EMAIL') ?: 'no-reply@'.(parse_url($project->url(), PHP_URL_HOST) ?: 'localhost');
        $sender = $set('SMTP_SENDER_NAME') ?: $project->config['name'];
        $email = (new Email)->from(new MailAddress($from, $sender))->to($mail['to'])->subject($mail['subject'])->html($mail['html'])->text($mail['text'] ?? trim(html_entity_decode(strip_tags(preg_replace('#<a [^>]*href="([^"]+)"[^>]*>(.*?)</a>#is', '$2: $1', $mail['html'])))));
        if ($set('SMTP_HOST') !== '') {
            $port = (int) $set('SMTP_PORT', 587);
            $transport = new EsmtpTransport($set('SMTP_HOST'), $port, $port === 465);
            if ($set('SMTP_USER') !== '') {
                $transport->setUsername($set('SMTP_USER'));
                $sealed = (string) $set('SMTP_PASS');
                $transport->setPassword(str_starts_with($sealed, 'v1:') ? (string) Seal::open($project, 'setting:SMTP_PASS', $sealed) : $sealed);
            }
            (new Mailer($transport))->send($email);

            return;
        }
        // Without a mail server of its own, the host's own way of sending mail
        $headers = $email->getPreparedHeaders();
        $headers->remove('To');
        $headers->remove('Subject');
        $body = $email->getBody();
        $lines = [];
        foreach ([...$headers->toArray(), ...$body->getPreparedHeaders()->toArray()] as $line) {
            $lines[strtolower(explode(':', $line, 2)[0])] = $line;
        }
        $subject = mb_encode_mimeheader($mail['subject'], 'UTF-8', 'B', "\r\n");
        if (! function_exists('mail') || ! @mail($mail['to'], $subject, $body->bodyToString(), implode("\r\n", $lines), '-f'.$from)) {
            throw new \RuntimeException('This server did not take the mail. Set up a mail server under Authentication, Emails, SMTP.');
        }
    }

    public function later(callable $work): void
    {
        // Laravel runs it once the answer is on its way
        app()->terminating(function () use ($work) {
            try {
                $work();
            } catch (\Throwable $error) {
                Log::error($error->getMessage());
            }
        });
    }

    private const KEYS = ['jwt_secret', 'anon_key', 'service_key', 'signing'];

    public function log(string $service, string $level, string $message, array $context = []): void
    {
        try {
            $project = app(Projects::class)->find($context['ref'] ?? app('socket.ref'));
            $project->db->run($project->sql('insert into {socket.logs} (service, level, message, context, created_at) values (?, ?, ?, ?, ?)'), [$service, $level, mb_substr(mb_scrub($message), 0, 8000), json_encode((object) $context, JSON_PARTIAL_OUTPUT_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE), Time::now()]);
        } catch (\Throwable) {
            Log::log($level === 'info' ? 'info' : 'error', "[{$service}] {$message}", $context);
        }
    }

    public function usePrefix(Project $project, string $prefix): void
    {
        $this->install->change(function (array $config) use ($project, $prefix) {
            $config['projects'][$project->ref()]['prefix'] = $prefix;

            return $config;
        });
        app(Projects::class)->forget($project->ref());
    }

    public function newProject(string $name): Project
    {
        $projects = app(Projects::class);

        return $projects->find($projects->create($name));
    }

    public function refresh(Project $project): void
    {
        $project->settings = Install::read($this->install->path('projects/'.$project->ref().'/settings.php')) ?? [];
        $this->useKeys($project, Install::read($this->install->path('config.php'))['projects'][$project->ref()] ?? []);
    }

    private function useKeys(Project $project, array $entry): void
    {
        if (isset($entry['jwt_secret'])) {
            $project->config = array_intersect_key($entry, array_flip(self::KEYS)) + array_diff_key($project->config, ['signing' => 1]);
        }
    }

    public function settingsBy(Project $project, string $token): \Closure
    {
        // Somebody who guesses gets as many tries as at the dashboard's own door
        $limits = new Limits(app(Projects::class)->find('default'));
        $limits->check('access-token', Address::ip(), 20);
        $grant = app(Tokens::class)->read($token);
        if ($grant === null) {
            $limits->hit('access-token', Address::ip(), 900);
            throw new Fail(401, 'unauthorized', 'This access token is not valid here, or no longer. Nothing was imported.');
        }
        if (! $grant->covers($project->ref()) || ! $grant->allows('settings_write')) {
            throw new Fail(403, 'forbidden', 'This access token may not change the settings of this project. Nothing was imported.');
        }
        $who = $grant->who(Who::ADMINISTRATOR);

        return fn () => (new Audit(app(Projects::class)->find('default')))->add(['id' => $who->id, 'email' => $who->username, 'role' => $who->role], 'auth.update', [], 'POST', '/socket/v1/admin/import', 200, $project->ref(), Address::ip());
    }

    public function members(): array
    {
        return ['owner' => (string) ($this->install->get('login')['username'] ?? '')] + array_map(fn ($person) => (string) $person['username'], $this->install->get('users', []));
    }

    public function changeKeys(Project $project, \Closure $change): void
    {
        $this->install->change(function (array $config) use ($project, $change) {
            $entry = $config['projects'][$project->ref()];
            $config['projects'][$project->ref()] = array_intersect_key($change(array_intersect_key($entry, array_flip(self::KEYS))), array_flip(self::KEYS)) + array_diff_key($entry, ['signing' => 1]);

            return $config;
        });
        $this->useKeys($project, $this->install->get('projects')[$project->ref()]);
    }

    public function saveSettings(Project $project, array $settings): void
    {
        $path = $this->install->path('projects/'.$project->ref().'/settings.php');
        if (isset($settings['auth']['SMTP_PASS']) && $settings['auth']['SMTP_PASS'] !== '' && ! str_starts_with($settings['auth']['SMTP_PASS'], 'v1:')) {
            $settings['auth']['SMTP_PASS'] = Seal::close($project, 'setting:SMTP_PASS', $settings['auth']['SMTP_PASS']);
        }
        Install::write($path, $settings);
        $project->settings = $settings;
    }
}
