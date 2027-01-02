<?php

namespace Socket\Core;

/** What the application around the core does for it. */
interface Host
{
    /** @param array{to:string,subject:string,html:string,text?:string} $mail */
    public function sendMail(Project $project, array $mail): void;

    /** Runs work after the answer has gone out, where the server allows it */
    public function later(callable $work): void;

    /** @param array<string,mixed> $context */
    public function log(string $service, string $level, string $message, array $context = []): void;

    /** From now on the project's tables are those with this prefix */
    public function usePrefix(Project $project, string $prefix): void;

    /** A new and empty project of the same install */
    public function newProject(string $name): Project;

    /** Keeps the project's settings after they changed */
    public function saveSettings(Project $project, array $settings): void;

    /**
     * Changes the keys of a project, one request after the other
     *
     * @param \Closure(array{jwt_secret:string,anon_key:string,service_key:string,signing?:array}):array $change gives what they are from now on
     */
    public function changeKeys(Project $project, \Closure $change): void;

    /** Who may sign in to the dashboard. @return array<string,string> id => user name, the server's own login first */
    public function members(): array;

    /**
     * Whether an access token that came beside the key of a project may change the project's settings. Without that it
     * fails, and nothing was changed yet. What it gives back writes the change into the activity log.
     */
    public function settingsBy(Project $project, string $token): \Closure;

    /** Reads the project's settings and its keys again, for work that goes on while somebody may change them */
    public function refresh(Project $project): void;
}
