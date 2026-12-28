<?php

namespace Socket\Core\Auth\Saml;

/** What an identity provider said about somebody, once everything about it is right. */
final class Answer
{
    /** Clocks differ */
    private const SKEW = 180;

    /** @param array<string,list<string>> $attributes */
    private function __construct(public readonly string $id, public readonly string $name, public readonly string $format, public readonly array $attributes, public readonly int $until, public readonly ?int $sessionUntil) {}

    /** Who claims to have written it. Only to find the keys to check it with. */
    public static function issuer(string $xml): string
    {
        $root = Document::open($xml);
        $found = Document::inside($root, Document::ASSERTION, 'Issuer');
        foreach ($found === [] ? Document::inside($root, Document::ASSERTION, 'Assertion') : [] as $assertion) {
            $found = Document::inside($assertion, Document::ASSERTION, 'Issuer');
        }

        return $found === [] ? '' : trim($found[0]->textContent);
    }

    /**
     * @param  string  $here  the address that the answer has to be for
     * @param  string  $us  the name that this project has at the identity provider
     * @param  ?string  $asked  the request it answers. Null when the identity provider begins, and then it may name none.
     * @param  ?string  $private  the key for encrypted answers, where the owner allows them
     */
    public static function read(string $xml, Metadata $provider, string $here, string $us, ?string $asked, ?string $private): self
    {
        $root = Document::open($xml);
        if ($root->namespaceURI !== Document::PROTOCOL || $root->localName !== 'Response') {
            throw new Refused('This is not an answer to a sign-in');
        }
        Document::distinct($root);
        self::alone($root);
        $whole = Document::signed($root, $provider->keys);
        $root = $whole ?? $root;
        if ($root->getAttribute('Version') !== '2.0') {
            throw new Refused('This is not SAML 2.0');
        }
        $to = $root->getAttribute('Destination');
        if ($to !== '' && $to !== $here) {
            throw new Refused('The answer is for another address');
        }
        foreach (Document::inside($root, Document::ASSERTION, 'Issuer') as $issuer) {
            self::from($issuer, $provider);
        }
        $status = Document::one(Document::one($root, Document::PROTOCOL, 'Status'), Document::PROTOCOL, 'StatusCode')->getAttribute('Value');
        if ($status !== 'urn:oasis:names:tc:SAML:2.0:status:Success') {
            throw new Refused('The identity provider did not sign this person in: '.mb_substr(basename(str_replace(':', '/', $status)), 0, 100));
        }
        $locked = Document::inside($root, Document::ASSERTION, 'EncryptedAssertion');
        if ($locked !== []) {
            $assertion = self::unlock($locked[0], $private ?? throw new Refused('The answer is encrypted, which the settings of this project do not allow'));
            Document::distinct($assertion);
        } else {
            $assertion = Document::one($root, Document::ASSERTION, 'Assertion');
        }
        $assertion = Document::signed($assertion, $provider->keys) ?? ($whole !== null ? $assertion : throw new Refused('Neither the answer nor what it says about the person is signed'));

        return self::believe($assertion, $provider, $here, $us, $asked);
    }

    /** One assertion, in its place. More of them, or one somewhere else, is how a signature is made to cover for another. */
    private static function alone(\DOMElement $root): void
    {
        $all = 0;
        foreach (['Assertion', 'EncryptedAssertion'] as $name) {
            $all += $root->getElementsByTagNameNS(Document::ASSERTION, $name)->length;
        }
        if ($all !== 1 || count([...Document::inside($root, Document::ASSERTION, 'Assertion'), ...Document::inside($root, Document::ASSERTION, 'EncryptedAssertion')]) !== 1) {
            throw new Refused('The answer has not exactly one assertion');
        }
    }

    private static function from(\DOMElement $issuer, Metadata $provider): void
    {
        if (trim($issuer->textContent) !== $provider->entity) {
            throw new Refused('The answer is from another identity provider');
        }
    }

    private static function believe(\DOMElement $assertion, Metadata $provider, string $here, string $us, ?string $asked): self
    {
        $now = time();
        if ($assertion->namespaceURI !== Document::ASSERTION || $assertion->localName !== 'Assertion' || $assertion->getAttribute('Version') !== '2.0' || $assertion->getElementsByTagNameNS(Document::ASSERTION, 'Assertion')->length !== 0) {
            throw new Refused('The answer says nothing about a person');
        }
        self::from(Document::one($assertion, Document::ASSERTION, 'Issuer'), $provider);
        $subject = Document::one($assertion, Document::ASSERTION, 'Subject');
        $until = 0;
        $why = 'The answer does not say who may bring it';
        foreach (Document::inside($subject, Document::ASSERTION, 'SubjectConfirmation') as $confirmation) {
            $data = Document::inside($confirmation, Document::ASSERTION, 'SubjectConfirmationData')[0] ?? null;
            if ($confirmation->getAttribute('Method') !== 'urn:oasis:names:tc:SAML:2.0:cm:bearer' || $data === null) {
                continue;
            }
            $end = Document::time($data->getAttribute('NotOnOrAfter')) ?? 0;
            $why = match (true) {
                $data->getAttribute('Recipient') !== $here => 'The answer is for another address',
                $end + self::SKEW <= $now => 'The answer is too old. If this happens all the time, check the clock of this server',
                $data->getAttribute('NotBefore') !== '' && (Document::time($data->getAttribute('NotBefore')) ?? PHP_INT_MAX) - self::SKEW > $now => 'The answer is not valid yet. If this happens all the time, check the clock of this server',
                $data->getAttribute('InResponseTo') !== ($asked ?? '') => $asked === null ? 'The answer is to a question that this server did not ask, or whose time is over' : 'The answer is to another question',
                default => null,
            };
            if ($why === null) {
                $until = $end;
                break;
            }
        }
        if ($why !== null) {
            throw new Refused($why);
        }
        $conditions = Document::one($assertion, Document::ASSERTION, 'Conditions');
        foreach (['NotBefore' => fn ($time) => $time - self::SKEW <= $now, 'NotOnOrAfter' => fn ($time) => $time + self::SKEW > $now] as $name => $right) {
            $text = $conditions->getAttribute($name);
            if ($text !== '' && (($time = Document::time($text)) === null || ! $right($time))) {
                throw new Refused('The answer is not valid now. If this happens all the time, check the clock of this server');
            }
        }
        $audiences = Document::inside($conditions, Document::ASSERTION, 'AudienceRestriction');
        foreach ($audiences as $restriction) {
            if (! in_array($us, array_map(fn ($audience) => trim($audience->textContent), Document::inside($restriction, Document::ASSERTION, 'Audience')), true)) {
                throw new Refused("The answer is for another application. At the identity provider, the audience or entity ID has to be {$us}");
            }
        }
        if ($audiences === []) {
            throw new Refused('The answer does not say which application it is for');
        }
        $name = Document::one($subject, Document::ASSERTION, 'NameID');
        $attributes = [];
        foreach (Document::inside($assertion, Document::ASSERTION, 'AttributeStatement') as $statement) {
            foreach (Document::inside($statement, Document::ASSERTION, 'Attribute') as $attribute) {
                $values = array_map(fn ($value) => trim($value->textContent), Document::inside($attribute, Document::ASSERTION, 'AttributeValue'));
                foreach (array_unique([$attribute->getAttribute('Name'), $attribute->getAttribute('FriendlyName')]) as $called) {
                    if ($called !== '') {
                        $attributes[$called] = [...($attributes[$called] ?? []), ...$values];
                    }
                }
            }
        }
        $session = null;
        foreach (Document::inside($assertion, Document::ASSERTION, 'AuthnStatement') as $statement) {
            $session = Document::time($statement->getAttribute('SessionNotOnOrAfter')) ?? $session;
        }
        $id = $assertion->getAttribute('ID');
        if ($id === '' || trim($name->textContent) === '') {
            throw new Refused('The answer does not name the person');
        }

        return new self($id, trim($name->textContent), $name->getAttribute('Format'), $attributes, $until + self::SKEW, $session);
    }

    /** Every way in which this can go wrong says the same, so that nobody learns the text by trying */
    private static function unlock(\DOMElement $locked, string $private): \DOMElement
    {
        $wrong = new Refused('The answer could not be decrypted. It takes AES and RSA-OAEP, and the certificate from this project\'s metadata');
        try {
            $data = Document::one($locked, Document::ENCRYPTION, 'EncryptedData');
            $method = fn (\DOMElement $in) => Document::one($in, Document::ENCRYPTION, 'EncryptionMethod');
            $value = fn (\DOMElement $in) => Document::bytes(Document::one(Document::one($in, Document::ENCRYPTION, 'CipherData'), Document::ENCRYPTION, 'CipherValue')->textContent);
            $way = $method($data)->getAttribute('Algorithm');
            [$cipher, $length] = ['http://www.w3.org/2001/04/xmlenc#aes128-cbc' => ['aes-128-cbc', 16], 'http://www.w3.org/2001/04/xmlenc#aes256-cbc' => ['aes-256-cbc', 32],
                'http://www.w3.org/2009/xmlenc11#aes128-gcm' => ['aes-128-gcm', 16], 'http://www.w3.org/2009/xmlenc11#aes256-gcm' => ['aes-256-gcm', 32]][$way] ?? throw $wrong;
            $keys = [...Document::inside($locked, Document::ENCRYPTION, 'EncryptedKey'), ...array_merge(...array_map(fn ($info) => Document::inside($info, Document::ENCRYPTION, 'EncryptedKey'), Document::inside($data, Document::SIGNATURE, 'KeyInfo')))];
            if (count($keys) !== 1 || $method($keys[0])->getAttribute('Algorithm') !== 'http://www.w3.org/2001/04/xmlenc#rsa-oaep-mgf1p') {
                throw $wrong;
            }
            foreach (Document::inside($method($keys[0]), Document::SIGNATURE, 'DigestMethod') as $digest) {
                if ($digest->getAttribute('Algorithm') !== 'http://www.w3.org/2000/09/xmldsig#sha1') {
                    throw $wrong;
                }
            }
            $key = '';
            if (! openssl_private_decrypt($value($keys[0]), $key, $private, OPENSSL_PKCS1_OAEP_PADDING) || strlen($key) !== $length) {
                throw $wrong;
            }
            $text = $value($data);
            if (str_ends_with($cipher, 'gcm')) {
                $plain = strlen($text) < 29 ? false : openssl_decrypt(substr($text, 12, -16), $cipher, $key, OPENSSL_RAW_DATA, substr($text, 0, 12), substr($text, -16));
            } else {
                $plain = strlen($text) < 32 || strlen($text) % 16 !== 0 ? false : openssl_decrypt(substr($text, 16), $cipher, $key, OPENSSL_RAW_DATA | OPENSSL_ZERO_PADDING, substr($text, 0, 16));
                $pad = $plain === false ? 0 : ord($plain[-1]);
                $plain = $pad < 1 || $pad > 16 ? false : substr($plain, 0, -$pad);
            }
            if ($plain === false) {
                throw $wrong;
            }

            return Document::open($plain);
        } catch (Refused) {
            throw $wrong;
        } finally {
            while (openssl_error_string() !== false) {
            }
        }
    }
}
