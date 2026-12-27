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
}
