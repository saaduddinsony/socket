<?php

namespace Socket\Core\Auth;

use Socket\Core\Fail;
use Socket\Core\Http\Request;
use Socket\Core\Project;
use Socket\Core\Support\Net;

/** What the owner asks of everybody who wants to sign in: not too often, and a captcha. */
final class Guard
{
    private const CAPTCHA = ['hcaptcha' => 'https://hcaptcha.com/siteverify', 'turnstile' => 'https://challenges.cloudflare.com/turnstile/v0/siteverify'];

    public function __construct(private Project $project, private Settings $settings) {}

    public function check(string $route, Request $request, array $body): void
    {
        $refreshes = $route === 'POST /token' && in_array($request->param('grant_type'), ['refresh_token', 'pkce', 'id_token'], true);
        $anonymous = $route === 'POST /signup' && ($body['email'] ?? '') === '' && ($body['phone'] ?? '') === '';
        [$setting, $seconds] = match (true) {
            $anonymous => ['RATE_LIMIT_ANONYMOUS_USERS', 3600],
            in_array($route, ['POST /otp', 'POST /magiclink', 'POST /recover', 'POST /resend'], true) => ['RATE_LIMIT_OTP', 300],
            $route === 'POST /verify', $route === 'GET /verify', $route === 'POST /passkeys/authentication/verify' => ['RATE_LIMIT_VERIFY', 300],
            $route === 'POST /token' && $request->param('grant_type') === 'web3' => ['RATE_LIMIT_WEB3', 300],
            $refreshes, $route === 'POST /passkeys/authentication/options' => ['RATE_LIMIT_TOKEN_REFRESH', 300],
            default => [null, 0],
        };
        $most = $setting === null ? 0 : $this->settings->number($setting);
        if ($most > 0) {
            $limits = new Limits($this->project);
            $limits->check($setting, $request->ip, $most);
            $limits->hit($setting, $request->ip, $seconds);
        }
        $asks = in_array($route, ['POST /signup', 'POST /otp', 'POST /magiclink', 'POST /recover', 'POST /resend', 'POST /passkeys/authentication/options'], true) || ($route === 'POST /token' && ! $refreshes);
        if ($asks && $this->settings->on('SECURITY_CAPTCHA_ENABLED')) {
            $this->captcha($request, ((array) Users::plain($body['gotrue_meta_security'] ?? []))['captcha_token'] ?? null);
        }
    }

    private function captcha(Request $request, mixed $token): void
    {
        if (! is_string($token) || trim($token) === '') {
            throw new Fail(400, 'captcha_failed', 'captcha protection: request disallowed (no captcha_token found)');
        }
        $url = $this->project->config['captcha_url'] ?? self::CAPTCHA[$this->settings->get('SECURITY_CAPTCHA_PROVIDER') ?: 'hcaptcha'];
        $answer = Net::json('POST', $url, ['content-type' => 'application/x-www-form-urlencoded'], http_build_query([
            'secret' => (string) $this->settings->get('SECURITY_CAPTCHA_SECRET'), 'response' => trim($token), 'remoteip' => $request->ip,
        ]));
        if ($answer === null) {
            throw new Fail(500, 'unexpected_failure', 'captcha verification process failed');
        }
        if (($answer['success'] ?? false) !== true) {
            $why = array_filter((array) ($answer['error-codes'] ?? []), 'is_string');
            throw new Fail(400, 'captcha_failed', 'captcha protection: request disallowed ('.(implode(', ', $why) ?: 'unknown').')');
        }
    }
}
