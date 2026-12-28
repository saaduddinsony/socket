<?php

namespace Socket\Core\Auth;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Links and codes that work once: to confirm an address, sign in, or choose a new password. */
final class Links
{
    private const MAILS = [
        'signup' => 'CONFIRMATION', 'signup_otp' => 'CONFIRMATION', 'invite' => 'INVITE', 'magiclink' => 'MAGIC_LINK', 'recovery' => 'RECOVERY',
        'email_change_current' => 'EMAIL_CHANGE', 'email_change_new' => 'EMAIL_CHANGE', 'reauthentication' => 'REAUTHENTICATION',
    ];

    private Own $own;

    public readonly Texts $texts;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
        $this->texts = new Texts($project, $settings);
    }

    public static function digits(int $length): string
    {
        $code = '';
        for ($i = 0; $i < $length; $i++) {
            $code .= random_int(0, 9);
        }

        return $code;
    }

    private function code(string $to, string $code): string
    {
        return Seal::code($this->project, $to, $code);
    }

    /**
     * @param  string  $to  the address the mail goes to
     * @return array{code:string,hash:string,link:string}
     */
    public function make(array $user, string $kind, string $to, ?string $redirect = null, ?string $flow = null): array
    {
        $code = self::digits(min(10, max(6, $this->settings->number('MAILER_OTP_LENGTH'))));
        $token = ($flow === null ? '' : 'pkce_').bin2hex(random_bytes(28));
        $this->own->delete('auth.one_time_tokens', ['user_id' => $user['id'], 'kind' => $kind]);
        $this->own->insert('auth.one_time_tokens', [
            'id' => Uuid::v4(), 'user_id' => $user['id'], 'kind' => $kind, 'token_hash' => hash('sha256', $token), 'code_hash' => $this->code($to, $code),
            'relates_to' => $to, 'flow_id' => $flow, 'expires_at' => Time::in(max(60, $this->settings->number('MAILER_OTP_EXP'))),
        ]);
        $type = self::type($kind);
        $link = $this->settings->issuer().'/verify?'.http_build_query(['token' => $token, 'type' => $type, 'redirect_to' => $this->settings->redirect($redirect)]);

        return ['code' => $code, 'hash' => $token, 'link' => $link];
    }

    private static function type(string $kind): string
    {
        return match ($kind) {
            'email_change_current', 'email_change_new' => 'email_change', 'signup_otp' => 'signup', default => $kind
        };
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
        if ($this->project->host === null) {
            return $made;
        }
        if ($this->settings->on('HOOK_SEND_EMAIL_ENABLED')) {
            $this->hand($user, self::type($kind), ['token' => $made['code'], 'token_hash' => $made['hash'], 'redirect_to' => $this->settings->redirect($redirect)]);

            return $made;
        }
        $this->deliver($user, self::MAILS[$kind], $to, [
            'ConfirmationURL' => $made['link'], 'Token' => $made['code'], 'TokenHash' => $made['hash'], 'Email' => $user['email'] ?? $to,
            'NewEmail' => $user['new_email'] ?? '', 'SendingTo' => $to, 'RedirectTo' => $this->settings->redirect($redirect),
        ], $kind === 'signup' || $kind === 'signup_otp' ? 'confirmation' : str_replace('_', ' ', $kind));

        return $made;
    }

    /** The mails that change an address: to the new one, and to the old one too where the owner wants both to agree */
    public function sendChange(array $user, ?string $redirect, ?string $flow): void
    {
        $both = $this->settings->on('MAILER_SECURE_EMAIL_CHANGE_ENABLED') && ($user['email'] ?? '') !== '';
        if ($both && $this->project->host !== null && $this->settings->on('HOOK_SEND_EMAIL_ENABLED')) {
            $old = $this->make($user, 'email_change_current', $user['email'], $redirect, $flow);
            $new = $this->make($user, 'email_change_new', $user['new_email'], $redirect, $flow);
            // The names are the wrong way round, and every app that has such a hook goes by it
            $this->hand($user, 'email_change', ['token' => $old['code'], 'token_hash_new' => $old['hash'], 'token_new' => $new['code'], 'token_hash' => $new['hash'], 'redirect_to' => $this->settings->redirect($redirect)]);

            return;
        }
        if ($both) {
            $this->send($user, 'email_change_current', $user['email'], $redirect, $flow);
        }
        $this->send($user, 'email_change_new', $user['new_email'], $redirect, $flow);
    }

    /** Gives a mail to the app's own function, which sends it in its own way */
    private function hand(array $user, string $action, array $more): void
    {
        (new Hook($this->project, $this->settings))->ask('SEND_EMAIL', [
            'user' => (new Users($this->project, $this->settings))->show($user),
            'email_data' => $more + ['token' => '', 'token_hash' => '', 'redirect_to' => $this->settings->siteUrl(), 'email_action_type' => $action, 'site_url' => $this->settings->siteUrl(),
                'token_new' => '', 'token_hash_new' => '', 'old_email' => '', 'old_phone' => '', 'provider' => '', 'factor_type' => ''],
        ], true);
    }

    private function deliver(array $user, string $name, string $to, array $fields, string $what): void
    {
        $fields += ['SiteURL' => $this->settings->siteUrl(), 'Email' => $user['email'] ?? '', 'SendingTo' => $to];
        $data = json_decode($user['raw_user_meta_data'] ?? '{}', true) ?: [];
        try {
            $this->project->host?->sendMail($this->project, [
                'to' => $to, 'subject' => self::fill((string) $this->settings->get("MAILER_SUBJECTS_{$name}"), $fields, $data, false),
                'html' => self::fill((string) $this->settings->get("MAILER_TEMPLATES_{$name}_CONTENT"), $fields, $data, true),
            ]);
        } catch (\Throwable $error) {
            $this->project->host?->log('auth', 'error', 'A mail could not be sent: '.$error->getMessage(), ['kind' => $what]);
            throw new Fail(500, 'unexpected_failure', "Error sending {$what} email");
        }
    }

    /**
     * Tells somebody that their account changed, where the owner wants that. It goes out after the answer.
     *
     * @param  string  $what  PASSWORD_CHANGED, EMAIL_CHANGED, PHONE_CHANGED, IDENTITY_LINKED, IDENTITY_UNLINKED, MFA_FACTOR_ENROLLED or MFA_FACTOR_UNENROLLED
     * @param  array<string,string>  $fields  what the mail can name beside the address
     */
    public function tell(array $user, string $what, array $fields = [], ?string $to = null): void
    {
        $to ??= $user['email'] ?? '';
        if ($to === '' || $this->project->host === null || ! $this->settings->on("MAILER_NOTIFICATIONS_{$what}_ENABLED")) {
            return;
        }
        $this->later(function () use ($user, $what, $fields, $to) {
            if ($this->settings->on('HOOK_SEND_EMAIL_ENABLED')) {
                $this->hand($user, strtolower($what).'_notification', array_filter(['old_email' => $fields['OldEmail'] ?? '', 'old_phone' => $fields['OldPhone'] ?? '', 'provider' => $fields['Provider'] ?? '', 'factor_type' => $fields['FactorType'] ?? '']));
            } else {
                $this->deliver($user, "{$what}_NOTIFICATION", $to, $fields, str_replace('_', ' ', strtolower($what)));
            }
        });
    }

    // ------------------------------------------------------------------ codes that go to a phone

    /** Sends a code to a phone. @param string $kind sms, sms_otp, phone_change or reauthentication */
    public function text(array $user, string $kind, string $phone, string $channel = 'sms'): string
    {
        $code = $this->texts->code($phone);
        $this->own->delete('auth.one_time_tokens', ['user_id' => $user['id'], 'kind' => str_starts_with($kind, 'sms') ? ['sms', 'sms_otp'] : $kind]);
        $this->own->insert('auth.one_time_tokens', [
            'id' => Uuid::v4(), 'user_id' => $user['id'], 'kind' => $kind, 'token_hash' => hash('sha256', random_bytes(32)), 'code_hash' => $this->code($phone, $code),
            'relates_to' => $phone, 'flow_id' => null, 'expires_at' => Time::in($this->texts->isTheirs($phone) ? 600 : max(10, $this->settings->number('SMS_OTP_EXP'))),
        ]);

        return $this->texts->send($user, $phone, $code, $channel);
    }

    /** Whether this is the code that went to a phone, by this server or by the service that sent it */
    private function fits(array $row, string $to, string $code): bool
    {
        if (ctype_digit($to) && $this->texts->isTheirs($to)) {
            return $this->texts->isRight($to, trim($code));
        }

        return hash_equals((string) $row['code_hash'], $this->code($to, trim($code)));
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
            'signup' => ['signup', 'signup_otp'],
            'invite' => ['invite'],
            'recovery' => ['recovery'],
            'magiclink' => ['magiclink', 'signup', 'signup_otp'],
            'email' => ['signup', 'signup_otp', 'magiclink', 'recovery', 'invite'],
            'email_change' => ['email_change_new', 'email_change_current'],
            'sms' => ['sms', 'sms_otp'],
            'phone_change' => ['phone_change'],
            default => throw new Fail(400, 'validation_failed', 'Invalid email verification type'),
        };
    }

    public static function isForPhone(string $type): bool
    {
        return in_array($type, ['sms', 'phone_change'], true);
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
            if (Time::unix($row['expires_at']) >= time() && $this->fits($row, $to, $code)) {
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
        if ($row === null || ! $this->fits($row, $row['relates_to'], $code)) {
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
