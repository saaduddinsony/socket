<?php

namespace Socket\Core\Auth\Saml;

/** Why a document of an identity provider is not believed. For the owner's log, not for whoever sent it. */
final class Refused extends \RuntimeException {}
