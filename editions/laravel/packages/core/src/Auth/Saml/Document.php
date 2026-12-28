<?php

namespace Socket\Core\Auth\Saml;

/** XML that somebody else wrote, and the signatures in it. Only what a signature covers is ever read. */
final class Document
{
    public const PROTOCOL = 'urn:oasis:names:tc:SAML:2.0:protocol';

    public const ASSERTION = 'urn:oasis:names:tc:SAML:2.0:assertion';

    public const METADATA = 'urn:oasis:names:tc:SAML:2.0:metadata';

    public const SIGNATURE = 'http://www.w3.org/2000/09/xmldsig#';

    public const ENCRYPTION = 'http://www.w3.org/2001/04/xmlenc#';

    private const PLAIN = 'http://www.w3.org/2001/10/xml-exc-c14n#';

    private const ENVELOPED = 'http://www.w3.org/2000/09/xmldsig#enveloped-signature';

    /** SHA-1 is not among them: two documents can be made that have the same one */
    private const SIGNED_WITH = [
        'http://www.w3.org/2001/04/xmldsig-more#rsa-sha256' => OPENSSL_ALGO_SHA256,
        'http://www.w3.org/2001/04/xmldsig-more#rsa-sha384' => OPENSSL_ALGO_SHA384,
        'http://www.w3.org/2001/04/xmldsig-more#rsa-sha512' => OPENSSL_ALGO_SHA512,
    ];

    private const DIGESTS = [
        'http://www.w3.org/2001/04/xmlenc#sha256' => 'sha256', 'http://www.w3.org/2001/04/xmldsig-more#sha384' => 'sha384', 'http://www.w3.org/2001/04/xmlenc#sha512' => 'sha512',
    ];

    public static function open(string $xml): \DOMElement
    {
        if (! class_exists(\DOMDocument::class)) {
            throw new Refused('This server lacks the PHP extension dom, which company sign-in needs');
        }
        $xml = preg_replace('/^\xEF\xBB\xBF/', '', $xml);
        if ($xml === '' || strlen($xml) > 1_000_000) {
            throw new Refused($xml === '' ? 'The document is empty' : 'The document is larger than 1 MB');
        }
        // Another encoding could hide from the next look what the parser sees
        if (str_contains($xml, "\0") || ! mb_check_encoding($xml, 'UTF-8') || (preg_match('/^\s*<\?xml[^>]*encoding\s*=\s*["\']([^"\']+)/i', $xml, $m) && ! in_array(strtolower($m[1]), ['utf-8', 'us-ascii', 'ascii'], true))) {
            throw new Refused('The document is not written in UTF-8');
        }
        if (preg_match('/<!(DOCTYPE|ENTITY)/i', $xml)) {
            throw new Refused('The document has a DOCTYPE, which Socket does not read');
        }
        $document = new \DOMDocument;
        $before = libxml_use_internal_errors(true);
        $read = $document->loadXML($xml, LIBXML_NONET);
        libxml_clear_errors();
        libxml_use_internal_errors($before);
        if (! $read || $document->documentElement === null || $document->doctype !== null) {
            throw new Refused('The document is not XML');
        }

        return $document->documentElement;
    }

    /** @return list<\DOMElement> the elements right inside this one */
    public static function inside(\DOMElement $element, string $space, string $name): array
    {
        $found = [];
        foreach ($element->childNodes as $child) {
            if ($child instanceof \DOMElement && $child->namespaceURI === $space && $child->localName === $name) {
                $found[] = $child;
            }
        }

        return $found;
    }

    public static function one(\DOMElement $element, string $space, string $name): \DOMElement
    {
        $found = self::inside($element, $space, $name);

        return count($found) === 1 ? $found[0] : throw new Refused("The document has not exactly one {$name} where it belongs");
    }

    /** Two elements with one name could make a signature speak of another part than the one that is read */
    public static function distinct(\DOMElement $root): void
    {
        $seen = [];
        foreach ([$root, ...iterator_to_array($root->getElementsByTagName('*'), false)] as $element) {
            foreach ($element->attributes as $attribute) {
                if (strtolower($attribute->localName) === 'id') {
                    if (isset($seen[$attribute->value])) {
                        throw new Refused('Two parts of the document have the same ID');
                    }
                    $seen[$attribute->value] = true;
                }
            }
        }
    }

    /**
     * The element as its signature covers it, read again from the very bytes that were signed. Null when it has no signature.
     *
     * @param  list<string>  $keys  certificates that this signature may be made with. What the document says about its key is not looked at.
     */
    public static function signed(\DOMElement $element, array $keys): ?\DOMElement
    {
        if (self::inside($element, self::SIGNATURE, 'Signature') === []) {
            return null;
        }
        $signature = self::one($element, self::SIGNATURE, 'Signature');
        $info = self::one($signature, self::SIGNATURE, 'SignedInfo');
        $algorithm = fn (\DOMElement $in, string $name) => self::one($in, self::SIGNATURE, $name)->getAttribute('Algorithm');
        $way = self::one($info, self::SIGNATURE, 'CanonicalizationMethod');
        $with = self::SIGNED_WITH[$algorithm($info, 'SignatureMethod')] ?? throw new Refused('The document is signed in a way that Socket does not accept. RSA with SHA-256 is one that it does');
        if ($way->getAttribute('Algorithm') !== self::PLAIN) {
            throw new Refused('The signature uses a form of XML that Socket does not accept');
        }
        $reference = self::one($info, self::SIGNATURE, 'Reference');
        $id = $element->getAttribute('ID');
        if ($id === '' || $reference->getAttribute('URI') !== "#{$id}") {
            throw new Refused('The signature is of another part of the document');
        }
        [$enveloped, $plain, $names] = [0, 0, []];
        foreach (self::one($reference, self::SIGNATURE, 'Transforms')->childNodes as $transform) {
            if (! $transform instanceof \DOMElement) {
                continue;
            }
            match ($transform->localName === 'Transform' && $transform->namespaceURI === self::SIGNATURE ? $transform->getAttribute('Algorithm') : '') {
                self::ENVELOPED => $enveloped++,
                self::PLAIN => [$plain++, $names = self::names($transform)],
                default => throw new Refused('The signature changes the document in a way that Socket does not accept'),
            };
        }
        if ($enveloped !== 1 || $plain !== 1) {
            throw new Refused('The signature changes the document in a way that Socket does not accept');
        }
        $digest = self::DIGESTS[$algorithm($reference, 'DigestMethod')] ?? throw new Refused('The document is signed in a way that Socket does not accept');
        $said = (string) $info->C14N(true, false, null, self::names($way) ?: null);
        $value = self::bytes(self::one($signature, self::SIGNATURE, 'SignatureValue')->textContent);
        $wanted = self::bytes(self::one($reference, self::SIGNATURE, 'DigestValue')->textContent);
        $right = false;
        foreach ($keys as $key) {
            $right = $right || openssl_verify($said, $value, $key, $with) === 1;
        }
        while (openssl_error_string() !== false) {
        }
        if (! $right) {
            throw new Refused('The signature was not made with a key that this identity provider has in its metadata');
        }
        $element->removeChild($signature);
        $bytes = (string) $element->C14N(true, false, null, $names ?: null);
        if ($bytes === '' || ! hash_equals($wanted, hash($digest, $bytes, true))) {
            throw new Refused('The document was changed after it was signed');
        }

        return self::open($bytes);
    }

    /** @return list<string> */
    private static function names(\DOMElement $in): array
    {
        $found = self::inside($in, self::PLAIN, 'InclusiveNamespaces');

        return $found === [] ? [] : preg_split('/\s+/', $found[0]->getAttribute('PrefixList'), -1, PREG_SPLIT_NO_EMPTY);
    }

    public static function bytes(string $text): string
    {
        return base64_decode(preg_replace('/\s+/', '', $text), true) ?: '';
    }

    /** Seconds since 1970 of a time as SAML writes it */
    public static function time(string $text): ?int
    {
        return preg_match('/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?(Z|[+-]\d\d:\d\d)?$/D', $text, $m) ? (strtotime(preg_replace('/\.\d+/', '', $text).(isset($m[2]) ? '' : 'Z')) ?: null) : null;
    }
}
