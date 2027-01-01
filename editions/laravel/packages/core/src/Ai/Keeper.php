<?php

namespace Socket\Core\Ai;

/** Where a run is written down: as one of an agent, or as one of a team */
interface Keeper
{
    /** @return bool false when somebody deleted the run */
    public function alive(array $run): bool;

    public function note(array $run, array $events): void;

    public function called(array $run, string $model, int $step, int $number, string $name, array $arguments, string $said, bool $failed, int $took): void;

    public function end(array $run, array $made, array $events): void;

    /** @return list<array> */
    public function history(array $session, array $run, ?Citations $cites, int $room): array;

    /** What the answers before cited can be cited again */
    public function carry(array $session, Citations $cites): void;

    /** @param list<array> $cited */
    public function cited(array $run, Citations $cites, array $cited): void;

    /** @return string which question this is */
    public function wait(array $run, int $asked): string;

    public function waited(array $run): void;

    /** @return ?array{approved:bool,reason?:string} */
    public function decided(array $run): ?array;
}
