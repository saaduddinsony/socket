<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Links and codes that work once: to confirm an address, sign in, or choose a new password. */
final class Links
{
    private const MAILS = [
        'signup' => 'CONFIRMATION', 'invite' => 'INVITE', 'magiclink' => 'MAGIC_LINK', 'recovery' => 'RECOVERY',
        'email_change_current' => 'EMAIL_CHANGE', 'email_change_new' => 'EMAIL_CHANGE', 'reauthentication' => 'REAUTHENTICATION',
    ];

    private Own $own;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    private static function code(string $to, string $code): string
    {
        return hash('sha256', "{$to}|{$code}");
    }

    /**
     * @param  string  $to  the address the mail goes to
     * @return array{code:string,hash:string,link:string}
     */
    public function make(array $user, string $kind, string $to, ?string $redirect = null, ?string $flow = null): array
    {
        $length = min(10, max(6, $this->settings->number('MAILER_OTP_LENGTH')));
        $code = '';
        for ($i = 0; $i < $length; $i++) {
            $code .= random_int(0, 9);
        }
        $token = ($flow === null ? '' : 'pkce_').bin2hex(random_bytes(28));
        $this->own->delete('auth.one_time_tokens', ['user_id' => $user['id'], 'kind' => $kind]);
        $this->own->insert('auth.one_time_tokens', [
            'id' => Uuid::v4(), 'user_id' => $user['id'], 'kind' => $kind, 'token_hash' => hash('sha256', $token), 'code_hash' => self::code($to, $code),
            'relates_to' => $to, 'flow_id' => $flow, 'expires_at' => Time::in(max(60, $this->settings->number('MAILER_OTP_EXP'))),
        ]);
        $type = str_starts_with($kind, 'email_change') ? 'email_change' : $kind;
        $link = $this->settings->issuer().'/verify?'.http_build_query(['token' => $token, 'type' => $type, 'redirect_to' => $this->settings->redirect($redirect)]);

        return ['code' => $code, 'hash' => $token, 'link' => $link];
    }

    /** Sends one of the project's mails, not more often than the settings allow */
    public function mail(array $user, string $kind, string $to, ?string $redirect = null, ?string $flow = null): array
    {
        $this->mayMail($kind, $to);

        return $this->send($user, $kind, $to, $redirect, $flow);
    }

    /**
     * Counts a mail that is asked for. Where anybody can ask, it is counted before the address is
     * looked up, so that nobody learns from a refusal which addresses have an account.
     */
    public function mayMail(string $kind, string $to): void
    {
        $limits = new Limits($this->project);
        $pause = $this->settings->number('SMTP_MAX_FREQUENCY');
        if ($pause > 0) {
            $limits->check('mail', "{$kind}|{$to}", 1);
        }
        $hourly = $this->settings->number('RATE_LIMIT_EMAIL_SENT');
        if ($hourly > 0) {
            $limits->check('mail', 'all', $hourly);
            $limits->hit('mail', 'all', 3600);
        }
        if ($pause > 0) {
            $limits->hit('mail', "{$kind}|{$to}", $pause);
        }
    }

    /**
     * Does the work of a mail that anybody can ask for once the answer has gone out. Neither the answer
     * nor the time that it takes then says whether there is an account, or whether a mail was sent.
     */
    public function later(callable $work): void
    {
        if ($this->project->host === null) {
            $work();

            return;
        }
        $this->project->host->later(function () use ($work) {
            try {
                $work();
            } catch (Fail) {
                // Is in the project's log
            }
        });
    }

    public function send(array $user, string $kind, string $to, ?string $redirect = null, ?string $flow = null): array
    {
        $made = $this->make($user, $kind, $to, $redirect, $flow);
        $name = self::MAILS[$kind];
        $fields = [
            'ConfirmationURL' => $made['link'], 'Token' => $made['code'], 'TokenHash' => $made['hash'], 'SiteURL' => $this->settings->siteUrl(), 'Email' => $user['email'] ?? $to,
            'NewEmail' => $user['new_email'] ?? '', 'SendingTo' => $to, 'RedirectTo' => $this->settings->redirect($redirect),
        ];
        $data = json_decode($user['raw_user_meta_data'] ?? '{}', true) ?: [];
        if ($this->project->host === null) {
            return $made;
        }
        try {
            $this->project->host->sendMail($this->project, [
                'to' => $to, 'subject' => self::fill((string) $this->settings->get("MAILER_SUBJECTS_{$name}"), $fields, $data, false),
                'html' => self::fill((string) $this->settings->get("MAILER_TEMPLATES_{$name}_CONTENT"), $fields, $data, true),
            ]);
        } catch (\Throwable $error) {
            $this->project->host->log('auth', 'error', 'A mail could not be sent: '.$error->getMessage(), ['kind' => $kind]);
            throw new Fail(500, 'unexpected_failure', 'Error sending '.($kind === 'signup' ? 'confirmation' : str_replace('_', ' ', $kind)).' email');
        }

        return $made;
    }

    private static function fill(string $text, array $fields, array $data, bool $html): string
    {
        return preg_replace_callback('/\{\{-?\s*\.([A-Za-z]+)(?:\.([A-Za-z0-9_]+))?\s*-?\}\}/', function ($m) use ($fields, $data, $html) {
            $value = $m[1] === 'Data' ? ($data[$m[2] ?? ''] ?? '') : ($fields[$m[1]] ?? '');
            $value = is_scalar($value) ? (string) $value : '';

            // Data comes from whoever signed up
            return $html ? htmlspecialchars($value, ENT_QUOTES) : str_replace(["\r", "\n"], ' ', $value);
        }, $text);
    }

    /** @return list<string> the kinds of token a type of the API stands for */
    private static function kinds(string $type): array
    {
        return match ($type) {
            'signup' => ['signup'],
            'invite' => ['invite'],
            'recovery' => ['recovery'],
            'magiclink' => ['magiclink', 'signup'],
            'email' => ['signup', 'magiclink', 'recovery', 'invite'],
            'email_change' => ['email_change_new', 'email_change_current'],
            default => throw new Fail(400, 'validation_failed', 'Invalid email verification type'),
        };
    }

    public static function expired(): Fail
    {
        return new Fail(403, 'otp_expired', 'Token has expired or is invalid');
    }

    /** Uses up a link. @return array the row it was */
    public function useHash(string $type, string $token): array
    {
        $row = $this->own->one('auth.one_time_tokens', ['token_hash' => hash('sha256', $token)]);
        if ($row === null || ! in_array($row['kind'], self::kinds($type), true)) {
            throw self::expired();
        }

        return $this->use($row);
    }

    /** Uses up a code that was typed in */
    public function useCode(string $type, string $to, string $code): array
    {
        $limits = new Limits($this->project);
        $limits->check('code', $to, 20);
        foreach ($this->own->all('auth.one_time_tokens', ['relates_to' => $to, 'kind' => self::kinds($type)]) as $row) {
            if (hash_equals($row['code_hash'], self::code($to, trim($code)))) {
                return $this->use($row);
            }
            // Six digits last for a few guesses, not for a thousand
            if ($row['tries'] >= 9) {
                $this->own->delete('auth.one_time_tokens', ['id' => $row['id']]);
            } else {
                $this->own->update('auth.one_time_tokens', ['id' => $row['id']], ['tries' => $row['tries'] + 1]);
            }
        }
        $limits->hit('code', $to, 3600);
        throw self::expired();
    }

    public function checkNonce(array $user, string $code): bool
    {
        $row = $this->own->one('auth.one_time_tokens', ['user_id' => $user['id'], 'kind' => 'reauthentication']);
        if ($row === null || ! hash_equals($row['code_hash'], self::code($row['relates_to'], trim($code)))) {
            if ($row !== null) {
                $row['tries'] >= 5 ? $this->own->delete('auth.one_time_tokens', ['id' => $row['id']]) : $this->own->update('auth.one_time_tokens', ['id' => $row['id']], ['tries' => $row['tries'] + 1]);
            }

            return false;
        }
        $this->use($row);

        return true;
    }

    private function use(array $row): array
    {
        // Whoever deletes the row has used it. A second request finds nothing.
        if ($this->own->delete('auth.one_time_tokens', ['id' => $row['id']]) !== 1 || Time::unix($row['expires_at']) < time()) {
            throw self::expired();
        }

        return $row;
    }

    public function left(string $userId, string $kind): bool
    {
        return $this->own->one('auth.one_time_tokens', ['user_id' => $userId, 'kind' => $kind]) !== null;
    }

    // ------------------------------------------------------------------ sign-ins that end in another request

    /** @param array<string,mixed> $more */
    public function flow(array $more, int $seconds = 600): string
    {
        $this->project->db->run($this->project->sql('delete from {auth.flow_state} where expires_at < ?'), [Time::now()]);
        $id = Uuid::v4();
        $this->own->insert('auth.flow_state', ['id' => $id, 'expires_at' => Time::in($seconds)] + $more);

        return $id;
    }

    /** The code that a browser takes back to the app, which changes it into a session */
    public function authCode(string $flowId, string $userId, array $data = []): ?string
    {
        $code = Uuid::v4();
        $done = $this->own->update('auth.flow_state', ['id' => $flowId], [
            'user_id' => $userId, 'auth_code' => hash('sha256', $code), 'data' => \Socket\Core\Support\Json::encode((object) $data), 'expires_at' => Time::in(300),
        ]);

        return $done === 1 ? $code : null;
    }

    /** @return array the flow the code belongs to */
    public function useAuthCode(string $code, string $verifier): array
    {
        $flow = $this->own->one('auth.flow_state', ['auth_code' => hash('sha256', $code)]);
        if ($flow === null || $this->own->delete('auth.flow_state', ['id' => $flow['id']]) !== 1 || Time::unix($flow['expires_at']) < time()) {
            throw new Fail(404, 'flow_state_not_found', 'invalid flow state, no valid flow state found');
        }
        $given = strtolower((string) $flow['code_challenge_method']) === 's256' ? \Socket\Core\Support\Jwt::pack(hash('sha256', $verifier, true)) : $verifier;
        if ($verifier === '' || ! hash_equals((string) $flow['code_challenge'], $given)) {
            throw new Fail(400, 'bad_code_verifier', 'code challenge does not match previously saved code verifier');
        }

        return $flow;
    }
}
