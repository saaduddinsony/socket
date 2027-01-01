<?php

namespace App\Dashboard;

use Socket\Core\Dashboard\Who;

/** What the token of a request allows */
final class Grant
{
    /** @param ?list<string> $projects null for all of them, later ones too @param list<string> $permissions */
    public function __construct(public readonly int $id, public readonly string $name, private Who $who, public readonly ?array $projects, public readonly array $permissions) {}

    public function covers(string $ref): bool
    {
        return $this->projects === null || in_array($ref, $this->projects, true);
    }

    /** The role that whoever made the token has now */
    public function role(): int
    {
        return $this->who->role;
    }

    public function allows(string $permission): bool
    {
        return in_array($permission, $this->permissions, true);
    }

    /**
     * Whom the project's own code takes the request for. Never the owner: what only an owner may do, such
     * as letting PHP run, is done in the dashboard.
     */
    public function who(int $role): Who
    {
        return new Who("token:{$this->id}", $this->who->email ?: $this->who->username, "{$this->who->username}, token \"{$this->name}\"", max($role, Who::ADMINISTRATOR));
    }
}
