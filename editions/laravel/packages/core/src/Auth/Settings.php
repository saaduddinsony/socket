<?php

namespace Socket\Core\Auth;

use Socket\Core\Project;

/** The sign-in settings of a project, under the names that the dashboard and the management API use. */
final class Settings
{
    public const DEFAULTS = [
        'SITE_URL' => '', 'URI_ALLOW_LIST' => '', 'DISABLE_SIGNUP' => true, 'JWT_EXP' => 3600,
        'EXTERNAL_EMAIL_ENABLED' => true, 'EXTERNAL_PHONE_ENABLED' => false, 'EXTERNAL_ANONYMOUS_USERS_ENABLED' => false,
        'MAILER_AUTOCONFIRM' => false, 'MAILER_ALLOW_UNVERIFIED_EMAIL_SIGN_INS' => false, 'MAILER_SECURE_EMAIL_CHANGE_ENABLED' => true,
        'MAILER_OTP_EXP' => 3600, 'MAILER_OTP_LENGTH' => 6, 'SMTP_MAX_FREQUENCY' => 60,
        'PASSWORD_MIN_LENGTH' => 8, 'PASSWORD_REQUIRED_CHARACTERS' => '', 'PASSWORD_HIBP_ENABLED' => false,
        'SECURITY_UPDATE_PASSWORD_REQUIRE_REAUTHENTICATION' => false, 'SECURITY_MANUAL_LINKING_ENABLED' => false,
        'REFRESH_TOKEN_ROTATION_ENABLED' => true, 'SECURITY_REFRESH_TOKEN_REUSE_INTERVAL' => 10,
        'SESSIONS_TIMEBOX' => 0, 'SESSIONS_INACTIVITY_TIMEOUT' => 0, 'SESSIONS_SINGLE_PER_USER' => false,
        'MFA_MAX_ENROLLED_FACTORS' => 10, 'MFA_TOTP_ENROLL_ENABLED' => true, 'MFA_TOTP_VERIFY_ENABLED' => true,
        'HOOK_CUSTOM_ACCESS_TOKEN_ENABLED' => false, 'HOOK_CUSTOM_ACCESS_TOKEN_URI' => '',
        'HOOK_BEFORE_USER_CREATED_ENABLED' => false, 'HOOK_BEFORE_USER_CREATED_URI' => '',
        'RATE_LIMIT_EMAIL_SENT' => 30, 'RATE_LIMIT_WRONG_PASSWORDS' => 10,
        'EXTERNAL_WEB3_ETHEREUM_ENABLED' => false, 'EXTERNAL_WEB3_SOLANA_ENABLED' => false, 'RATE_LIMIT_WEB3' => 30,
        'RATE_LIMIT_ANONYMOUS_USERS' => 30, 'RATE_LIMIT_OTP' => 30, 'RATE_LIMIT_VERIFY' => 30, 'RATE_LIMIT_TOKEN_REFRESH' => 150,
        'SECURITY_CAPTCHA_ENABLED' => false, 'SECURITY_CAPTCHA_PROVIDER' => 'hcaptcha', 'SECURITY_CAPTCHA_SECRET' => '',
        'PASSKEY_ENABLED' => false, 'WEBAUTHN_RP_ID' => '', 'WEBAUTHN_RP_DISPLAY_NAME' => '', 'WEBAUTHN_RP_ORIGINS' => '',
        'SMTP_ADMIN_EMAIL' => '', 'SMTP_SENDER_NAME' => '', 'SMTP_HOST' => '', 'SMTP_PORT' => '', 'SMTP_USER' => '', 'SMTP_PASS' => '',
        'MAILER_SUBJECTS_CONFIRMATION' => 'Confirm your email address',
        'MAILER_SUBJECTS_INVITE' => 'You have been invited',
        'MAILER_SUBJECTS_MAGIC_LINK' => 'Your sign-in link',
        'MAILER_SUBJECTS_RECOVERY' => 'Reset your password',
        'MAILER_SUBJECTS_EMAIL_CHANGE' => 'Confirm your new email address',
        'MAILER_SUBJECTS_REAUTHENTICATION' => '{{ .Token }} is your code',
        'MAILER_TEMPLATES_CONFIRMATION_CONTENT' => '<h2>Confirm your email address</h2><p>Follow this link to confirm your email address:</p><p><a href="{{ .ConfirmationURL }}">Confirm your email address</a></p><p>Or enter this code: {{ .Token }}</p>',
        'MAILER_TEMPLATES_INVITE_CONTENT' => '<h2>You have been invited</h2><p>You have been invited to create an account on {{ .SiteURL }}. Follow this link to accept:</p><p><a href="{{ .ConfirmationURL }}">Accept the invitation</a></p>',
        'MAILER_TEMPLATES_MAGIC_LINK_CONTENT' => '<h2>Your sign-in link</h2><p>Follow this link to sign in:</p><p><a href="{{ .ConfirmationURL }}">Sign in</a></p><p>Or enter this code: {{ .Token }}</p>',
        'MAILER_TEMPLATES_RECOVERY_CONTENT' => '<h2>Reset your password</h2><p>Follow this link to choose a new password:</p><p><a href="{{ .ConfirmationURL }}">Reset your password</a></p><p>Or enter this code: {{ .Token }}</p>',
        'MAILER_TEMPLATES_EMAIL_CHANGE_CONTENT' => '<h2>Confirm your new email address</h2><p>Follow this link to change your email address from {{ .Email }} to {{ .NewEmail }}:</p><p><a href="{{ .ConfirmationURL }}">Change the email address</a></p>',
        'MAILER_TEMPLATES_REAUTHENTICATION_CONTENT' => '<h2>Confirm that it is you</h2><p>Enter this code: {{ .Token }}</p>',
    ];

    /** Never shown again once they are set */
    public static function isSecret(string $name): bool
    {
        return $name === 'SMTP_PASS' || str_ends_with($name, '_SECRET') || str_ends_with($name, '_SECRETS') || preg_match('/_(AUTH_TOKEN|ACCESS_KEY|API_KEY|PRIVATE_KEY)$/D', $name) === 1;
    }

    public function __construct(private Project $project) {}

    public function get(string $name): mixed
    {
        return $this->project->settings['auth'][$name] ?? self::DEFAULTS[$name] ?? self::fields()[$name]['default'] ?? null;
    }

    /** @return array<string,array{type:string,default:mixed,min?:int,max?:int,oneOf?:list<string>}> every setting that there is */
    public static function fields(): array
    {
        static $fields;

        return $fields ??= json_decode(\Socket\Core\Support\Resource::text('auth-fields.json'), true);
    }

    public function on(string $name): bool
    {
        return filter_var($this->get($name), FILTER_VALIDATE_BOOL);
    }

    public function number(string $name): int
    {
        return (int) $this->get($name);
    }

    public function siteUrl(): string
    {
        return rtrim((string) ($this->get('SITE_URL') ?: $this->project->url()), '/');
    }

    public function issuer(): string
    {
        return $this->project->url().'/auth/v1';
    }

    /** Where a browser may be sent back to. Anything else goes to the site's own address. */
    public function redirect(?string $wanted): string
    {
        $home = $this->siteUrl();
        if ($wanted === null || $wanted === '' || ! $this->isAllowed($wanted)) {
            return $home;
        }

        return $wanted;
    }

    public function isAllowed(string $url): bool
    {
        if (preg_match('/[\x00-\x20\\\\<>"]/', $url) || ! preg_match('#^([a-z][a-z0-9+.-]*):#i', $url, $m)) {
            return false;
        }
        $scheme = strtolower($m[1]);
        if (in_array($scheme, ['javascript', 'data', 'vbscript', 'file', 'about', 'blob'], true)) {
            return false;
        }
        $parts = parse_url($url);
        if ($parts === false || isset($parts['user']) || isset($parts['pass'])) {
            return false;
        }
        $home = parse_url($this->siteUrl());
        if (in_array($scheme, ['http', 'https'], true) && strtolower($parts['host'] ?? '') === strtolower($home['host'] ?? '-')) {
            return true;
        }
        $plain = explode('#', $url)[0];
        foreach (preg_split('/[\s,]+/', (string) $this->get('URI_ALLOW_LIST'), -1, PREG_SPLIT_NO_EMPTY) as $pattern) {
            if (preg_match(self::glob($pattern), $plain)) {
                return true;
            }
        }

        return false;
    }

    /** "*" stands for anything up to a dot or a slash, "**" for anything at all */
    private static function glob(string $pattern): string
    {
        $regex = '';
        for ($i = 0; $i < strlen($pattern); $i++) {
            if (substr($pattern, $i, 2) === '**') {
                $regex .= '.*';
                $i++;
            } else {
                $regex .= match ($pattern[$i]) {
                    '*' => '[^./]*', '?' => '[^./]', default => preg_quote($pattern[$i], '#')
                };
            }
        }

        return "#^{$regex}$#Di";
    }
}
