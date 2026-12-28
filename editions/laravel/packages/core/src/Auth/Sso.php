<?php

namespace Socket\Core\Auth;

use Socket\Core\Auth\Saml\Answer;
use Socket\Core\Auth\Saml\Metadata;
use Socket\Core\Auth\Saml\Refused;
use Socket\Core\Data\Own;
use Socket\Core\Db\DbError;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Json;
use Socket\Core\Support\Time;
use Socket\Core\Support\Uuid;

/** Sign-in through the identity provider of a company, with SAML 2.0. */
final class Sso
{
    private const DOMAIN = '/^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])$/D';

    /** Under which names identity providers say somebody's address, when the owner names none */
    private const MAIL = ['email', 'mail', 'Mail', 'Email', 'emailaddress', 'emailAddress', 'urn:oid:0.9.2342.19200300.100.1.3',
        'http://schemas.xmlsoap.org/ws/2005/05/identity/claims/emailaddress', 'http://schemas.xmlsoap.org/claims/EmailAddress'];

    private Own $own;

    public function __construct(private Project $project, private Settings $settings)
    {
        $this->own = new Own($project);
    }

    public function need(): void
    {
        if (! $this->settings->on('SAML_ENABLED') || (string) $this->settings->get('SAML_PRIVATE_KEY') === '') {
            throw new Fail(404, 'saml_provider_disabled', 'SAML 2.0 is disabled');
        }
    }

    /**
     * The key that this project signs its questions with, and the certificate that identity providers know it by.
     * Made once and kept, also while company sign-in is off, because those who were set up hold the certificate.
     *
     * @return array{SAML_PRIVATE_KEY:string,SAML_CERTIFICATE:string}
     */
    public static function keys(): array
    {
        $key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
        $request = $key === false ? false : openssl_csr_new(['commonName' => 'Socket'], $key, ['digest_alg' => 'sha256']);
        $certificate = $request === false ? false : openssl_csr_sign($request, null, $key, 7300, ['digest_alg' => 'sha256'], random_int(1, PHP_INT_MAX));
        if ($certificate === false || ! openssl_pkey_export($key, $private) || ! openssl_x509_export($certificate, $public)) {
            throw new Fail(500, 'unexpected_failure', 'This server could not make a key for company sign-in: '.(openssl_error_string() ?: 'openssl gives no reason'));
        }

        return ['SAML_PRIVATE_KEY' => $private, 'SAML_CERTIFICATE' => $public];
    }

    private function base(): string
    {
        return rtrim((string) $this->settings->get('SAML_EXTERNAL_URL') ?: $this->settings->issuer(), '/').'/sso/saml';
    }

    private static function plain(string $text): string
    {
        return htmlspecialchars($text, ENT_XML1 | ENT_QUOTES);
    }

    /** What an identity provider has to know about this project */
    public function metadata(bool $asFile): Reply
    {
        $certificate = preg_replace('/-----[A-Z ]+-----|\s/', '', (string) $this->settings->get('SAML_CERTIFICATE'));
        $key = fn (string $use) => "<md:KeyDescriptor use=\"{$use}\"><ds:KeyInfo xmlns:ds=\"http://www.w3.org/2000/09/xmldsig#\"><ds:X509Data><ds:X509Certificate>{$certificate}</ds:X509Certificate></ds:X509Data></ds:KeyInfo>"
            .($use === 'encryption' ? '<md:EncryptionMethod Algorithm="http://www.w3.org/2009/xmlenc11#aes256-gcm"/><md:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#aes256-cbc"/><md:EncryptionMethod Algorithm="http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p"/>' : '').'</md:KeyDescriptor>';
        $xml = '<?xml version="1.0" encoding="UTF-8"?>'."\n".'<md:EntityDescriptor xmlns:md="urn:oasis:names:tc:SAML:2.0:metadata" entityID="'.self::plain($this->base()).'/metadata">'
            .'<md:SPSSODescriptor AuthnRequestsSigned="true" WantAssertionsSigned="true" protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">'
            .$key('signing').($this->settings->on('SAML_ALLOW_ENCRYPTED_ASSERTIONS') ? $key('encryption') : '')
            .implode('', array_map(fn ($format) => "<md:NameIDFormat>{$format}</md:NameIDFormat>", ['urn:oasis:names:tc:SAML:2.0:nameid-format:persistent', 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress']))
            .'<md:AssertionConsumerService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" Location="'.self::plain($this->base()).'/acs" index="0" isDefault="true"/>'
            .'</md:SPSSODescriptor></md:EntityDescriptor>'."\n";

        return new Reply(200, $xml, ['content-type' => 'application/samlmetadata+xml', 'cache-control' => 'public, max-age=600'] + ($asFile ? ['content-disposition' => 'attachment; filename="metadata.xml"'] : []));
    }

    // ------------------------------------------------------------------ the providers

    /** @return list<array> */
    private function all(): array
    {
        return $this->own->all('auth.sso_providers', [], 'created_at');
    }

    public function find(string $id): array
    {
        $id = Uuid::normal($id);

        return ($id === null ? null : $this->own->one('auth.sso_providers', ['id' => $id])) ?? throw new Fail(404, 'sso_provider_not_found', 'No such SSO provider');
    }

    public function forDomain(string $domain): array
    {
        $domain = strtolower(trim($domain));
        foreach ($this->all() as $provider) {
            if (in_array($domain, Json::arrays($provider['domains']), true)) {
                return $provider;
            }
        }
        throw new Fail(404, 'sso_provider_not_found', 'No SSO provider assigned for this domain');
    }

    public static function show(array $provider, bool $whole = true): array
    {
        [$made, $changed] = [Time::zulu($provider['created_at']), Time::zulu($provider['updated_at'])];

        return [
            'id' => $provider['id'], 'resource_id' => $provider['resource_id'], 'disabled' => (bool) $provider['disabled'],
            'saml' => array_filter(['entity_id' => $provider['entity_id'], 'metadata_url' => $provider['metadata_url'], 'metadata_xml' => $whole ? $provider['metadata_xml'] : null, 'name_id_format' => $provider['name_id_format']], fn ($value) => $value !== null)
                + ['attribute_mapping' => Json::decode($provider['attribute_mapping'])],
            'domains' => array_map(fn ($domain) => ['domain' => $domain, 'created_at' => $made, 'updated_at' => $changed], Json::arrays($provider['domains'])),
            'created_at' => $made, 'updated_at' => $changed,
        ];
    }

    /** What the service key asks for at /admin/sso/providers */
    public function admin(string $method, ?string $id, array $body): Reply
    {
        if ($method === 'GET' && $id === null && ! $this->settings->on('SAML_ENABLED')) {
            return Reply::json(['items' => []]);
        }
        $this->need();
        $provider = $id === null ? null : $this->find($id);

        return match (true) {
            $method === 'GET' => Reply::json($provider === null ? ['items' => array_map(fn ($one) => self::show($one, false), $this->all())] : self::show($provider)),
            $method === 'POST' && $provider === null => Reply::json(self::show($this->save(null, $body)), 201),
            in_array($method, ['PUT', 'PATCH'], true) && $provider !== null => Reply::json(self::show($this->save($provider, $body))),
            $method === 'DELETE' && $provider !== null => $this->remove($provider),
            default => throw new Fail(405, 'not_found', 'Method not allowed'),
        };
    }

    private function remove(array $provider): Reply
    {
        $this->own->delete('auth.sso_providers', ['id' => $provider['id']]);

        return Reply::json(self::show($provider));
    }

    private function save(?array $there, array $body): array
    {
        $bad = fn (string $why) => new Fail(400, 'validation_failed', $why);
        $body = json_decode(Json::encode((object) $body), true);
        $text = fn (string $name) => is_string($body[$name] ?? null) ? trim($body[$name]) : '';
        if ($there === null && $text('type') !== 'saml') {
            throw $bad('Only \'saml\' supported for SSO provider type');
        }
        [$url, $xml] = [$text('metadata_url'), $text('metadata_xml')];
        if ($url !== '' && $xml !== '') {
            throw $bad('Only one of metadata_xml or metadata_url needs to be set');
        }
        $set = [];
        if ($url !== '' || $xml !== '') {
            if ($url !== '' && ! preg_match('#^https://#i', $url)) {
                throw $bad('metadata_url is not a HTTPS URL');
            }
            try {
                $xml = $url === '' ? $xml : Metadata::fetch($url, $this->project->url());
                $entity = Metadata::read($xml)->entity;
            } catch (Refused $why) {
                throw new Fail(400, 'saml_metadata_fetch_failed', $why->getMessage());
            }
            if ($there !== null && $entity !== $there['entity_id']) {
                throw new Fail(400, 'saml_entity_id_mismatch', 'SAML Metadata can be updated only if the EntityID matches for the provider; expected \''.$there['entity_id']."' but got '{$entity}'");
            }
            $set = ['entity_id' => $entity, 'metadata_url' => $url ?: null, 'metadata_xml' => $xml, 'read_at' => Time::now()];
        } elseif ($there === null) {
            throw $bad('Either metadata_xml or metadata_url must be set');
        }
        if (array_key_exists('domains', $body) || $there === null) {
            $domains = [];
            foreach (is_array($body['domains'] ?? []) ? $body['domains'] ?? [] : throw $bad('domains is a list') as $domain) {
                $domain = is_string($domain) ? strtolower(trim($domain)) : '';
                $domains[] = preg_match(self::DOMAIN, $domain) ? $domain : throw $bad('"'.mb_substr($domain, 0, 100).'" is not a domain, such as example.com');
            }
            $domains = array_values(array_unique($domains));
            foreach ($this->all() as $other) {
                if ($other['id'] !== ($there['id'] ?? null) && ($twice = array_intersect($domains, Json::arrays($other['domains']))) !== []) {
                    throw new Fail(400, 'sso_domain_already_exists', "SSO Domain '".reset($twice)."' is already assigned to an SSO provider");
                }
            }
            $set['domains'] = Json::encode($domains);
        }
        if (array_key_exists('attribute_mapping', $body) || $there === null) {
            $set['attribute_mapping'] = Json::encode((object) self::mapping($body['attribute_mapping'] ?? null, $bad));
        }
        if (array_key_exists('name_id_format', $body)) {
            $format = $text('name_id_format');
            if (! in_array($format, ['', 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent', 'urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress', 'urn:oasis:names:tc:SAML:1.1:nameid-format:unspecified', 'urn:oasis:names:tc:SAML:2.0:nameid-format:transient'], true)) {
                throw $bad('name_id_format must be unspecified or one of persistent, transient, emailAddress and unspecified');
            }
            $set['name_id_format'] = $format ?: null;
        }
        if (array_key_exists('resource_id', $body)) {
            $set['resource_id'] = mb_substr($text('resource_id'), 0, 200) ?: null;
        }
        if (array_key_exists('disabled', $body)) {
            $set['disabled'] = $body['disabled'] === true;
        }
        $same = $set['entity_id'] ?? null;
        if ($there === null && $this->own->one('auth.sso_providers', ['entity_id' => $same]) !== null) {
            throw new Fail(422, 'saml_idp_already_exists', "SAML Identity Provider with this EntityID ({$same}) already exists");
        }
        if ($there === null) {
            $id = Uuid::v4();
            try {
                $this->own->insert('auth.sso_providers', ['id' => $id] + $set);
            } catch (DbError $error) {
                throw $error->sqlstate === '23505' ? new Fail(422, 'saml_idp_already_exists', "SAML Identity Provider with this EntityID ({$same}) already exists") : $error;
            }

            return $this->find($id);
        }
        $this->own->update('auth.sso_providers', ['id' => $there['id']], $set + ['updated_at' => Time::now()]);

        return $this->find($there['id']);
    }

    /** @return array<string,mixed> */
    private static function mapping(mixed $given, \Closure $bad): array
    {
        if ($given === null || $given === []) {
            return [];
        }
        $keys = is_array($given) && is_array($given['keys'] ?? null) ? $given['keys'] : throw $bad('attribute_mapping is an object such as { "keys": { "email": { "name": "mail" } } }');
        $good = [];
        foreach ($keys as $name => $from) {
            if (! is_array($from) || count($keys) > 100 || ! is_string($name) || preg_match('/^[A-Za-z0-9_.-]{1,100}$/D', $name) !== 1) {
                throw $bad('attribute_mapping is an object such as { "keys": { "email": { "name": "mail" } } }');
            }
            $names = array_filter([$from['name'] ?? null, ...(is_array($from['names'] ?? null) ? $from['names'] : [])], fn ($one) => is_string($one) && $one !== '');
            $good[$name] = array_filter(['names' => array_values(array_unique($names)), 'default' => is_scalar($from['default'] ?? null) ? $from['default'] : null, 'array' => ($from['array'] ?? false) === true ?: null], fn ($value) => $value !== null);
        }

        return ['keys' => $good];
    }

    // ------------------------------------------------------------------ a sign-in

    /** @return array{0:string,1:string} the ID of the question, and the address to send a browser to */
    public function ask(array $provider, string $state): array
    {
        if ((bool) $provider['disabled']) {
            throw new Fail(404, 'sso_provider_disabled', 'This SSO provider is disabled');
        }
        try {
            $about = Metadata::read($provider['metadata_xml']);
        } catch (Refused $why) {
            throw new Fail(500, 'unexpected_failure', $why->getMessage());
        }
        $id = '_'.bin2hex(random_bytes(20));
        $format = $provider['name_id_format'] === null ? '' : ' Format="'.self::plain($provider['name_id_format']).'"';
        $xml = '<samlp:AuthnRequest xmlns:samlp="urn:oasis:names:tc:SAML:2.0:protocol" xmlns:saml="urn:oasis:names:tc:SAML:2.0:assertion" ID="'.$id.'" Version="2.0" IssueInstant="'.gmdate('Y-m-d\TH:i:s\Z').'" Destination="'.self::plain($about->address)
            .'" ProtocolBinding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-POST" AssertionConsumerServiceURL="'.self::plain($this->base()).'/acs"><saml:Issuer>'.self::plain($this->base()).'/metadata</saml:Issuer>'
            .'<samlp:NameIDPolicy'.$format.' AllowCreate="true"/></samlp:AuthnRequest>';
        $query = 'SAMLRequest='.rawurlencode(base64_encode(gzdeflate($xml))).'&RelayState='.rawurlencode($state).'&SigAlg='.rawurlencode('http://www.w3.org/2001/04/xmldsig-more#rsa-sha256');
        if (! openssl_sign($query, $signature, (string) $this->settings->get('SAML_PRIVATE_KEY'), OPENSSL_ALGO_SHA256)) {
            throw new Fail(500, 'unexpected_failure', 'The question to the identity provider could not be signed');
        }

        return [$id, $about->address.(str_contains($about->address, '?') ? '&' : '?').$query.'&Signature='.rawurlencode(base64_encode($signature))];
    }

    /** Identity providers change their keys. What they say about themselves at their address is read once a day. */
    public function refresh(array $provider): void
    {
        if (($provider['metadata_url'] ?? '') === '' || Time::unix($provider['read_at']) > time() - 86_400) {
            return;
        }
        try {
            $xml = Metadata::fetch($provider['metadata_url'], $this->project->url());
            $entity = Metadata::read($xml)->entity;
            if ($entity !== $provider['entity_id']) {
                throw new Refused("The metadata is of {$entity} now");
            }
            $this->own->update('auth.sso_providers', ['id' => $provider['id']], ['metadata_xml' => $xml, 'read_at' => Time::now()]);
        } catch (Refused $why) {
            $this->own->update('auth.sso_providers', ['id' => $provider['id']], ['read_at' => Time::in(3600 - 86_400)]);
            $this->log("The metadata of {$provider['entity_id']} could not be read again: ".$why->getMessage());
        }
    }

    private function log(string $why): void
    {
        $this->project->host?->log('auth', 'error', "Company sign-in: {$why}", []);
    }

    /**
     * Checks what came back. Whoever brought it learns only that it was not accepted, and the owner finds the reason in the log.
     *
     * @param  ?array  $flow  the sign-in that this server began, if it did
     * @return array{provider:array,id:string,data:array,until:?int}
     */
    public function answered(string $given, ?array $flow): array
    {
        $xml = base64_decode(preg_replace('/\s+/', '', $given), true) ?: '';
        $no = new Fail(400, 'saml_assertion_no_user_id', 'The identity provider did not say who this is');
        try {
            if ($flow === null) {
                $provider = $this->own->one('auth.sso_providers', ['entity_id' => Answer::issuer($xml)]) ?? throw new Refused('The answer is from an identity provider that is not set up here');
            } else {
                $provider = $this->find(substr($flow['provider'], 4));
            }
            if ((bool) $provider['disabled']) {
                throw new Refused('This identity provider is disabled');
            }
            $answer = Answer::read($xml, Metadata::read($provider['metadata_xml']), $this->base().'/acs', $this->base().'/metadata', $flow === null ? null : (string) $flow['provider_verifier'],
                $this->settings->on('SAML_ALLOW_ENCRYPTED_ASSERTIONS') ? (string) $this->settings->get('SAML_PRIVATE_KEY') : null);
            $this->once($provider['id'].'|'.$answer->id, $answer->until);
        } catch (Refused $why) {
            $this->log($why->getMessage());
            throw new Fail(400, 'saml_assertion_invalid', 'The answer of the identity provider was not accepted. The log of the project says why.');
        }
        $id = $answer->attributes['urn:oasis:names:tc:SAML:attribute:subject-id'][0] ?? $answer->name;
        if (str_ends_with($answer->format, ':transient') && $id === $answer->name) {
            $this->log('The identity provider names people anew each time (a transient NameID). Choose a persistent one, or the email address');
            throw $no;
        }
        if (strlen($id) > 200) {
            throw $no;
        }
        [$mail, $claims] = $this->about($answer, Json::arrays($provider['attribute_mapping'])['keys'] ?? []);
        if ($mail === '') {
            $this->log('The answer has no email address of the person. The identity provider has to send one as the attribute "email", or the attribute mapping has to name another');
            throw new Fail(400, 'saml_assertion_no_email', 'SAML Assertion does not contain an email address');
        }

        return ['provider' => $provider, 'id' => $id, 'until' => $answer->sessionUntil, 'data' => ['iss' => $provider['entity_id'], 'sub' => $id, 'email' => Users::email($mail), 'email_verified' => true, 'phone_verified' => false] + ($claims === [] ? [] : ['custom_claims' => $claims])];
    }

    /** An answer works once, even if somebody caught it on its way */
    private function once(string $answer, int $until): void
    {
        try {
            $this->own->insert('auth.flow_state', ['id' => Uuid::v4(), 'state' => hash('sha256', "answer|{$answer}"), 'provider' => 'answer', 'expires_at' => Time::in(max(60, $until - time() + 60))]);
        } catch (DbError $error) {
            throw $error->sqlstate === '23505' ? new Refused('The answer was used before') : $error;
        }
    }

    /** @return array{0:string,1:array<string,mixed>} the address, and what else the owner wants to know */
    private function about(Answer $answer, array $keys): array
    {
        $claims = [];
        foreach ($keys as $name => $from) {
            foreach ($from['names'] ?? [] as $called) {
                if (($answer->attributes[$called] ?? []) !== []) {
                    $claims[$name] = ($from['array'] ?? false) ? $answer->attributes[$called] : $answer->attributes[$called][0];
                    break;
                }
            }
            $claims[$name] ??= $from['default'] ?? null;
        }
        $mail = $claims['email'] ?? null;
        unset($claims['email']);
        foreach (isset($keys['email']) ? [] : self::MAIL as $called) {
            $mail ??= $answer->attributes[$called][0] ?? null;
        }
        if ($mail === null && (str_ends_with($answer->format, ':emailAddress') || (! isset($keys['email']) && filter_var($answer->name, FILTER_VALIDATE_EMAIL) !== false))) {
            $mail = $answer->name;
        }

        return [is_scalar($mail) ? trim((string) $mail) : '', array_filter($claims, fn ($value) => $value !== null)];
    }
}
