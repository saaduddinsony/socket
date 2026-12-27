<?php

namespace Socket\Core\Dashboard;

/** Who is signed in to the dashboard. */
final class Who
{
    public const OWNER = 1;

    public const ADMINISTRATOR = 2;

    public const DEVELOPER = 3;

    public const READ_ONLY = 4;

    public function __construct(public readonly string $id, public readonly string $email, public readonly string $username, public readonly int $role, public readonly bool $isServerLogin = false) {}

    public function atLeast(int $role): bool
    {
        return $this->role <= $role;
    }
}
