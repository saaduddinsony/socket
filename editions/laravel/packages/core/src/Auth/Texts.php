<?php

namespace Socket\Core\Auth;

use Socket\Core\Fail;
use Socket\Core\Project;
use Socket\Core\Support\Net;

/** Codes that go to a phone: through a service that sends texts, or a hook of the app's own. */
final class Texts
{
    /** What each service has to know before it sends anything */
    private const NEEDS = [
        'twilio' => ['ACCOUNT_SID', 'AUTH_TOKEN', 'MESSAGE_SERVICE_SID'],
        'twilio_verify' => ['ACCOUNT_SID', 'AUTH_TOKEN', 'MESSAGE_SERVICE_SID'],
        'messagebird' => ['ACCESS_KEY', 'ORIGINATOR'],
        'textlocal' => ['API_KEY', 'SENDER'],
        'vonage' => ['API_KEY', 'API_SECRET', 'FROM'],
    ];

    public function __construct(private Project $project, private Settings $settings) {}

    /**
     * Why no text could be sent with these settings, or null.
     *
     * @param  callable(string):mixed  $get
     */
    public static function missing(callable $get): ?string
    {
        if (filter_var($get('HOOK_SEND_SMS_ENABLED'), FILTER_VALIDATE_BOOL)) {
            return null;
        }
        $provider = (string) $get('SMS_PROVIDER');
        $needs = self::NEEDS[$provider] ?? null;
        if ($needs === null) {
            return self::tests((string) $get('SMS_TEST_OTP')) === [] ? 'Choose a service that sends the texts' : null;
        }
        foreach ($needs as $name) {
            if (trim((string) $get('SMS_'.strtoupper($provider)."_{$name}")) === '') {
                return 'The service that sends the texts needs its '.strtolower(str_replace('_', ' ', $name));
            }
        }

        return null;
    }

    /** @return array<string,string> numbers for trying things out, with the code that always works for them */
    private static function tests(string $list): array
    {
        $tests = [];
        foreach (explode(',', $list) as $pair) {
            if (preg_match('/^\s*\+?(\d+)\s*[=:]\s*(\d+)\s*$/', $pair, $m)) {
                $tests[$m[1]] = $m[2];
            }
        }

        return $tests;
    }

    public function test(string $phone): ?string
    {
        $until = trim((string) $this->settings->get('SMS_TEST_OTP_VALID_UNTIL'));
        if ($until !== '' && (strtotime($until) ?: 0) < time()) {
            return null;
        }

        return self::tests((string) $this->settings->get('SMS_TEST_OTP'))[$phone] ?? null;
    }

    /** Twilio Verify makes the codes itself, and says whether one is right */
    public function isTheirs(string $phone): bool
    {
        return $this->settings->get('SMS_PROVIDER') === 'twilio_verify' && ! $this->settings->on('HOOK_SEND_SMS_ENABLED') && $this->test($phone) === null;
    }

    public function code(string $phone, string $length = 'SMS_OTP_LENGTH'): string
    {
        return $this->test($phone) ?? Links::digits(min(30, max(6, $this->settings->number($length))));
    }

    /**
     * Counts a text that is asked for. Each of them costs the owner money, so there is a pause for a number
     * and a most for all of them. It is counted before anybody looks who has this number.
     */
    public function may(string $phone, string $pause = 'SMS_MAX_FREQUENCY'): void
    {
        if ($this->test($phone) !== null) {
            return;
        }
        $limits = new Limits($this->project);
        $pause = $this->settings->number($pause);
        $hourly = $this->settings->number('RATE_LIMIT_SMS_SENT');
        if ($pause > 0) {
            $limits->check('sms', $phone, 1);
        }
        if ($hourly > 0) {
            $limits->check('sms', 'all', $hourly);
            $limits->hit('sms', 'all', 3600);
        }
        if ($pause > 0) {
            $limits->hit('sms', $phone, $pause);
        }
    }

    public static function channel(mixed $wanted): string
    {
        $wanted = $wanted === null || $wanted === '' ? 'sms' : $wanted;
        if (! in_array($wanted, ['sms', 'whatsapp'], true)) {
            throw new Fail(400, 'validation_failed', 'Invalid channel, supported values are \'sms\' or \'whatsapp\'.');
        }

        return $wanted;
    }

    /** @return string the number that the service gave the message, where it gave one */
    public function send(array $user, string $phone, string $code, string $channel, string $template = 'SMS_TEMPLATE'): string
    {
        if ($this->test($phone) !== null) {
            return 'test-otp';
        }
        if ($this->settings->on('HOOK_SEND_SMS_ENABLED')) {
            (new Hook($this->project, $this->settings))->ask('SEND_SMS', ['user' => (new Users($this->project, $this->settings))->show($user), 'sms' => ['otp' => $code, 'phone' => $phone]], true);

            return '';
        }
        if ($channel === 'whatsapp' && ! in_array($this->settings->get('SMS_PROVIDER'), ['twilio', 'twilio_verify'], true)) {
            throw new Fail(400, 'validation_failed', 'Only Twilio sends codes through WhatsApp');
        }
        $text = preg_replace('/\{\{\s*\.Code\s*\}\}/', $code, (string) $this->settings->get($template));
        try {
            return $this->hand($phone, $code, $text, $channel);
        } catch (\RuntimeException $error) {
            // Without the number or the code, and never what the service was sent
            $this->project->host?->log('auth', 'error', 'A text could not be sent: '.$error->getMessage(), ['provider' => (string) $this->settings->get('SMS_PROVIDER')]);
            throw new Fail(422, 'sms_send_failed', 'Error sending the code to this number. The log of the project says why.');
        }
    }

    private function hand(string $phone, string $code, string $text, string $channel): string
    {
        $provider = (string) $this->settings->get('SMS_PROVIDER');
        $of = fn (string $name) => trim((string) $this->settings->get('SMS_'.strtoupper($provider)."_{$name}"));
        if (($why = self::missing($this->settings->get(...))) !== null) {
            throw new \RuntimeException($why);
        }
        switch ($provider) {
            case 'twilio':
                $from = $of('MESSAGE_SERVICE_SID');
                $form = ['To' => "+{$phone}", 'From' => $from, 'Body' => $text];
                if ($channel === 'whatsapp') {
                    $form = ['To' => "whatsapp:+{$phone}", 'From' => str_starts_with($from, 'MG') ? $from : 'whatsapp:'.$from, 'Body' => $text];
                    if ($of('CONTENT_SID') !== '') {
                        $form = ['ContentSid' => $of('CONTENT_SID'), 'ContentVariables' => json_encode(['1' => $code])] + $form;
                    }
                }
                $said = $this->post('https://api.twilio.com/2010-04-01/Accounts/'.rawurlencode($of('ACCOUNT_SID')).'/Messages.json', $form, self::basic($of('ACCOUNT_SID'), $of('AUTH_TOKEN')));

                return in_array($said['status'] ?? '', ['failed', 'undelivered'], true) ? throw new \RuntimeException('Twilio says '.self::short($said['error_message'] ?? $said['status'])) : (string) ($said['sid'] ?? '');
            case 'twilio_verify':
                $said = $this->post($this->service().'/Verifications', ['To' => "+{$phone}", 'Channel' => $channel], self::basic($of('ACCOUNT_SID'), $of('AUTH_TOKEN')));

                return (string) ($said['sid'] ?? '');
            case 'messagebird':
                $said = $this->post('https://rest.messagebird.com/messages', ['originator' => $of('ORIGINATOR'), 'body' => $text, 'recipients' => $phone, 'type' => 'sms', 'datacoding' => 'auto'], ['authorization' => 'AccessKey '.$of('ACCESS_KEY')]);

                return (string) ($said['id'] ?? '');
            case 'textlocal':
                $said = $this->post('https://api.textlocal.in/send/', ['sender' => $of('SENDER'), 'apikey' => $of('API_KEY'), 'message' => $text, 'numbers' => $phone]);

                return ($said['status'] ?? '') === 'success' ? (string) ($said['messages'][0]['id'] ?? '') : throw new \RuntimeException('Textlocal says '.self::short($said['errors'][0]['message'] ?? 'no'));
            default:
                $said = $this->post('https://rest.nexmo.com/sms/json', ['from' => $of('FROM'), 'to' => $phone, 'text' => $text, 'api_key' => $of('API_KEY'), 'api_secret' => $of('API_SECRET')] + (preg_match('/[^\x00-\x7f]/', $text) ? ['type' => 'unicode'] : []));

                return (string) ($said['messages'][0]['status'] ?? '') === '0' ? (string) ($said['messages'][0]['message-id'] ?? '') : throw new \RuntimeException('Vonage says '.self::short($said['messages'][0]['error-text'] ?? 'no'));
        }
    }

    /** Asks Twilio Verify whether this is the code it sent */
    public function isRight(string $phone, string $code): bool
    {
        if (! preg_match('/^\d{4,10}$/D', $code)) {
            return false;
        }
        try {
            $said = $this->post($this->service().'/VerificationCheck', ['To' => "+{$phone}", 'Code' => $code], self::basic((string) $this->settings->get('SMS_TWILIO_VERIFY_ACCOUNT_SID'), (string) $this->settings->get('SMS_TWILIO_VERIFY_AUTH_TOKEN')));
        } catch (\RuntimeException) {
            // Also said of a code that is over or was used
            return false;
        }

        return ($said['status'] ?? '') === 'approved' && ($said['to'] ?? '') === "+{$phone}";
    }

    private function service(): string
    {
        return 'https://verify.twilio.com/v2/Services/'.rawurlencode(trim((string) $this->settings->get('SMS_TWILIO_VERIFY_MESSAGE_SERVICE_SID')));
    }

    private static function basic(string $name, string $word): array
    {
        return ['authorization' => 'Basic '.base64_encode(trim($name).':'.trim($word))];
    }

    private static function short(mixed $text): string
    {
        // A service may repeat the number it was given
        return mb_substr(preg_replace('/\d{5,}/', '…', is_scalar($text) ? (string) $text : 'no'), 0, 200);
    }

    /** @return array<string,mixed> */
    private function post(string $url, array $form, array $headers = []): array
    {
        // The tests stand in for these services
        $stand = getenv('SOCKET_SMS_URL');
        $answer = Net::request('POST', $stand ? rtrim($stand, '/').'/'.substr($url, 8) : $url, $headers + ['content-type' => 'application/x-www-form-urlencoded', 'accept' => 'application/json', 'user-agent' => 'Socket'], http_build_query($form), 10_000);
        $said = json_decode($answer['body'], true);
        if ($answer['status'] < 200 || $answer['status'] > 299 || ! is_array($said)) {
            throw new \RuntimeException($answer['status'] === 0 ? 'the service could not be reached' : "the service answered {$answer['status']}: ".self::short($said['message'] ?? $said['errors'][0]['description'] ?? 'no reason given'));
        }

        return $said;
    }
}
