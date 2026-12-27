<?php

namespace Socket\Core;

/** Who a request comes from: a visitor (anon), a signed-in user (authenticated) or the owner (service_role). */
final class Caller
{
    public const ROLES = ['anon', 'authenticated', 'service_role'];

    /** @param array<string,mixed> $claims */
    public function __construct(
        public readonly string $role,
        public readonly array $claims = [],
        /** Values that current_setting() and realtime.topic() read */
        public readonly array $settings = [],
        /** What set_config() changed while this request runs */
        public readonly \ArrayObject $live = new \ArrayObject,
    ) {}

    public static function service(): self
    {
        return new self('service_role', ['role' => 'service_role']);
    }

    public static function anon(): self
    {
        return new self('anon', ['role' => 'anon']);
    }

    public function isService(): bool
    {
        return $this->role === 'service_role';
    }

    public function id(): ?string
    {
        $sub = $this->claims['sub'] ?? null;

        return Support\Uuid::normal(is_string($sub) ? $sub : '');
    }

    public function with(array $settings): self
    {
        return new self($this->role, $this->claims, $settings + $this->settings, $this->live);
    }
}
