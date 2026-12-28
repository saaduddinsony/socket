<?php

namespace Socket\Core\Auth\Saml;

use Socket\Core\Support\Outside;

/** What an identity provider says about itself: its name, where it signs people in, and its keys. */
final class Metadata
{
    private const REDIRECT = 'urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect';

    /** @param list<string> $keys */
    private function __construct(public readonly string $entity, public readonly string $address, public readonly array $keys, public readonly bool $signedOnly) {}

    public static function read(string $xml): self
    {
        $root = Document::open(trim($xml));
        if ($root->namespaceURI !== Document::METADATA || ! in_array($root->localName, ['EntityDescriptor', 'EntitiesDescriptor'], true)) {
            throw new Refused('This is not the metadata of an identity provider');
        }
        $all = array_filter($root->localName === 'EntityDescriptor' ? [$root] : Document::inside($root, Document::METADATA, 'EntityDescriptor'), fn ($entity) => Document::inside($entity, Document::METADATA, 'IDPSSODescriptor') !== []);
        if (count($all) !== 1) {
            throw new Refused($all === [] ? 'The metadata names no identity provider' : 'The metadata names more than one identity provider');
        }
        $entity = reset($all);
        $name = trim($entity->getAttribute('entityID'));
        if ($name === '' || strlen($name) > 500) {
            throw new Refused('The metadata has no entityID');
        }
        $provider = Document::inside($entity, Document::METADATA, 'IDPSSODescriptor')[0];
        $address = '';
        foreach (Document::inside($provider, Document::METADATA, 'SingleSignOnService') as $service) {
            if ($service->getAttribute('Binding') === self::REDIRECT) {
                $address = $address ?: trim($service->getAttribute('Location'));
            }
        }
        if (! preg_match('#^https?://[^\s<>"\\\\]+$#Di', $address)) {
            throw new Refused('The metadata names no address for signing in with the HTTP-Redirect binding');
        }
        $keys = [];
        foreach (Document::inside($provider, Document::METADATA, 'KeyDescriptor') as $descriptor) {
            if ($descriptor->getAttribute('use') === 'encryption') {
                continue;
            }
            foreach ($descriptor->getElementsByTagNameNS(Document::SIGNATURE, 'X509Certificate') as $certificate) {
                $keys[] = self::key($certificate->textContent);
            }
        }
        $keys = array_values(array_unique(array_filter($keys)));
        if ($keys === []) {
            throw new Refused('The metadata has no RSA key of 2048 bits or more to check signatures with');
        }

        return new self($name, $address, $keys, in_array($provider->getAttribute('WantAuthnRequestsSigned'), ['true', '1'], true));
    }

    private static function key(string $certificate): ?string
    {
        $pem = "-----BEGIN CERTIFICATE-----\n".chunk_split(base64_encode(Document::bytes($certificate)), 64, "\n")."-----END CERTIFICATE-----\n";
        $key = @openssl_pkey_get_public($pem);
        $about = $key === false ? false : openssl_pkey_get_details($key);
        while (openssl_error_string() !== false) {
        }

        return $about !== false && $about['type'] === OPENSSL_KEYTYPE_RSA && $about['bits'] >= 2048 ? $about['key'] : null;
    }

    public static function fetch(string $url, string $home): string
    {
        $answer = Outside::request('GET', $url, ['accept' => 'application/samlmetadata+xml,application/xml,text/xml,*/*;q=0.5', 'user-agent' => 'Socket'], null, 10_000, 1_000_001, $home);
        if ($answer['status'] !== 200 || strlen($answer['body']) > 1_000_000) {
            throw new Refused('The metadata could not be read from its address: '.($answer['status'] === 0 ? $answer['error'] ?? 'no answer' : "it answered {$answer['status']}"));
        }

        return $answer['body'];
    }
}
