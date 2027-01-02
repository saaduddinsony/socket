<?php

namespace Socket\Core\Contract;

use Socket\Core\Fail;
use Socket\Core\Functions\Runner;
use Socket\Core\Functions\Store;
use Socket\Core\Project;
use Socket\Core\Support\Json;

/**
 * The server functions of a project, as a bundle carries them: functions/functions.json lists them, and their
 * files lie in functions/<name>/. A secret never travels. Its name does, so that an import can say what is missing.
 */
final class FunctionFiles
{
    /** What a file in a bundle may be called, below the folder of its function */
    private const FITS = '#^[A-Za-z0-9_][A-Za-z0-9_.-]*(/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$#D';

    /** Where people keep passwords. Such a file stays where it is. */
    private const PRIVATE = '#(^|/)\.env[^/]*$#Di';

    private Store $store;

    private bool $php;

    public function __construct(private Project $project)
    {
        $this->store = new Store($project);
        $this->php = $project->setting('functions.php') === true;
    }

    private static function refuse(string $message): Fail
    {
        return new Fail(400, 'bad_bundle', $message);
    }

    /** @return array{list:list<array<string,mixed>>,files:array<string,string>,secrets:list<string>,left_out:list<string>} */
    public function export(): array
    {
        $list = $files = $out = [];
        $slugs = array_column($this->store->all(), 'slug');
        sort($slugs, SORT_STRING);
        foreach ($slugs as $slug) {
            $row = $this->store->row($slug);
            if (Runner::isPhp($row) && ! $this->php) {
                $out[] = $slug;

                continue;
            }
            $odd = $private = [];
            $all = Json::arrays($row['files']);
            ksort($all, SORT_STRING);
            foreach ($all as $path => $text) {
                $path = (string) $path;
                if (preg_match(self::PRIVATE, $path)) {
                    $private[] = $path;
                } elseif (preg_match(self::FITS, $path) && ! str_contains($path, '..')) {
                    $files["functions/{$slug}/{$path}"] = $text;
                } else {
                    $odd[$path] = $text;
                }
            }
            $list[] = ['slug' => $slug, 'name' => $row['name'], 'entrypoint' => $row['entrypoint'], 'verify_jwt' => (bool) $row['verify_jwt']]
                + ($odd === [] ? [] : ['files' => (object) $odd]) + ($private === [] ? [] : ['left_out' => $private]);
        }

        return ['list' => $list, 'files' => $files, 'secrets' => array_column($this->store->secrets(), 'name'), 'left_out' => $out];
    }

    /**
     * Looks at the functions of a bundle before anything is written.
     *
     * @param  array<string,string>  $files  the whole bundle
     * @param  array<mixed>  $list  functions/functions.json
     * @param  array<mixed>  $secrets  functions/secrets.json
     * @return array{write:list<array<string,mixed>>,answer:array<string,mixed>}
     */
    public function read(array $files, array $list, array $secrets, string $mode): array
    {
        if (! array_is_list($list)) {
            throw self::refuse('functions/functions.json must be a list');
        }
        $texts = [];
        foreach ($files as $path => $text) {
            if (preg_match('#^functions/([^/]+)/(.+)$#Ds', (string) $path, $m)) {
                $texts[$m[1]][$m[2]] = $text;
            }
        }
        $answer = ['written' => [], 'unchanged' => [], 'skipped' => [], 'failed' => [], 'waiting' => [], 'missing_secrets' => $this->missing($secrets)];
        $write = $seen = [];
        foreach ($list as $entry) {
            $slug = is_array($entry) ? $entry['slug'] ?? null : null;
            if (! is_string($slug)) {
                throw self::refuse('functions/functions.json has a function without a "slug"');
            }
            if (isset($seen[$slug])) {
                throw self::refuse("functions/functions.json lists \"{$slug}\" twice");
            }
            $seen[$slug] = true;
            $own = $texts[$slug] ?? [];
            foreach (is_array($entry['files'] ?? null) ? $entry['files'] : [] as $path => $text) {
                if (preg_match(self::PRIVATE, (string) $path)) {
                    throw self::refuse("The file {$path} of the function \"{$slug}\" holds secrets, and a bundle never does. Set them under Functions, Secrets.");
                }
                if (isset($own[$path])) {
                    throw self::refuse("The function \"{$slug}\" has the file {$path} twice");
                }
                $own[$path] = $text;
            }
            if (Runner::isPhp(['entrypoint' => (string) ($entry['entrypoint'] ?? '')]) && ! $this->php) {
                $answer['skipped'][] = ['slug' => $slug, 'why' => 'PHP functions are switched off on this install. An owner switches them on under Functions.'];

                continue;
            }
            $there = $this->store->row($slug);
            $old = $there === null ? [] : Json::arrays($there['files']);
            foreach (is_array($entry['left_out'] ?? null) ? $entry['left_out'] : [] as $path) {
                // It was named and not sent, so the one that is here stays
                if (is_string($path) && isset($old[$path]) && ! isset($own[$path])) {
                    $own[$path] = $old[$path];
                }
            }
            try {
                $one = Store::check(['files' => $own] + $entry);
            } catch (Fail $fail) {
                throw self::refuse("Function \"{$slug}\": {$fail->getMessage()}");
            }
            if ($there !== null) {
                ksort($old);
                ksort($own);
                if ($one['name'] === $there['name'] && $one['verify_jwt'] === (bool) $there['verify_jwt'] && $one['entrypoint'] === $there['entrypoint'] && $own === $old) {
                    $answer['unchanged'][] = $slug;

                    continue;
                }
                if ($mode !== 'replace') {
                    throw new Fail(422, 'already_there', "There is already a function \"{$slug}\", and it is not the same");
                }
            }
            $write[] = $one;
            $answer['written'][] = $slug;
            if (Runner::isPhp($one)) {
                $answer['waiting'][] = $slug;
            }
        }
        foreach (array_keys(array_diff_key($texts, $seen)) as $slug) {
            $answer['skipped'][] = ['slug' => (string) $slug, 'why' => 'functions/functions.json does not list it'];
        }

        return ['write' => $write, 'answer' => $answer];
    }

    /** @param array<mixed> $names @return list<string> */
    private function missing(array $names): array
    {
        foreach ($names as $name) {
            if (! is_string($name) || ! preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,127}$/D', $name)) {
                throw self::refuse('functions/secrets.json must be a list of names');
            }
        }
        $names = array_values(array_unique(array_diff($names, array_column($this->store->secrets(), 'name'))));
        sort($names, SORT_STRING);

        return $names;
    }

    /** @param list<array<string,mixed>> $write */
    public function save(array $write): void
    {
        $waits = [];
        foreach ($write as $one) {
            // PHP comes in, and waits: whatever an owner allowed under this name before was another function
            if (Runner::isPhp($one)) {
                $waits[$one['slug']] = true;
            }
            $this->store->update($one['slug'], $one, true) ?? $this->store->create($one, true);
        }
        $allowed = $this->project->setting('functions.allowed', []);
        if (array_intersect_key($allowed, $waits) !== []) {
            $settings = $this->project->settings;
            $settings['functions']['allowed'] = array_diff_key($allowed, $waits);
            $this->project->settings = $settings;
            $this->project->host->saveSettings($this->project, $settings);
        }
    }
}
