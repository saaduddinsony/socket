<?php

namespace Socket\Core\Ai;

use Socket\Core\Fail;

/** Which company a model belongs to, and what its API takes */
final class Models
{
    public const PROVIDERS = ['anthropic', 'google', 'openai', 'openrouter'];

    /** @return array{0:string,1:string} the provider, and the name it knows the model by */
    public static function of(string $model): array
    {
        $model = trim($model);
        $sides = explode('/', $model, 2);
        $known = ['openai' => 'openai', 'anthropic' => 'anthropic', 'gemini' => 'google', 'google' => 'google', 'openrouter' => 'openrouter'];
        if (count($sides) === 2 && isset($known[$sides[0]])) {
            return [$known[$sides[0]], $sides[1]];
        }

        return match (true) {
            count($sides) === 2 => throw new Fail(400, 'unknown_model', "Model {$model} belongs to no provider that Socket knows. Write openrouter/{$model} to reach it through OpenRouter."),
            str_starts_with($model, 'claude') => ['anthropic', $model],
            str_starts_with($model, 'gemini') => ['google', $model],
            preg_match('/^(gpt-|o\d|chatgpt|text-embedding-|codex)/', $model) === 1 => ['openai', $model],
            default => throw new Fail(400, 'unknown_model', "Model {$model} belongs to no provider that Socket knows"),
        };
    }

    /** Whether an OpenAI model thinks first. Such a model takes an effort, and no temperature. */
    public static function thinks(string $name): bool
    {
        return preg_match('/^(o\d|gpt-([5-9]|\d\d))/', $name) === 1 && ! str_contains($name, '-chat');
    }

    /** @return ?array{0:int,1:int} the version of a Claude model, whichever way its name is written */
    private static function claude(string $name): ?array
    {
        if (preg_match('/^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?(?:-|$)/', $name, $m)) {
            return [(int) $m[1], (int) ($m[2] ?? 0)];
        }

        return preg_match('/^claude-(\d+)(?:-(\d{1,2}))?-/', $name, $m) ? [(int) $m[1], (int) ($m[2] ?? 0)] : null;
    }

    /** What a request to a Claude model holds about thinking and chance @return array<string,mixed> */
    public static function claudeOptions(string $name, ?string $effort, ?float $temperature): array
    {
        $version = self::claude($name) ?? [99, 0];
        $since = fn (int $major, int $minor) => $version >= [$major, $minor];
        $options = [];
        if ($since(5, 0) || ($effort !== null && $since(4, 6))) {
            // They decide by themselves how long they think, and say in short what about
            $options['thinking'] = ['type' => 'adaptive', 'display' => 'summarized'];
        }
        if ($effort !== null && ($since(4, 6) || preg_match('/^claude-opus-4-5/', $name))) {
            $effort = ['minimal' => 'low', 'none' => 'low'][$effort] ?? $effort;
            $options['output_config'] = ['effort' => ! $since(4, 6) && in_array($effort, ['xhigh', 'max'], true) ? 'high' : ($effort === 'xhigh' && ! $since(4, 7) ? 'high' : $effort)];
        }
        if ($temperature !== null && ! $since(4, 7)) {
            $options['temperature'] = max(0.0, min(1.0, $temperature));
            // They take one or the other
            unset($options['thinking']);
        }

        return $options;
    }

    /** The longest answer to ask for. A model that takes less says so, and is asked again. */
    public static function longest(string $name): int
    {
        $version = self::claude($name) ?? [99, 0];

        return $version >= [4, 6] ? 64_000 : ($version >= [4, 5] ? 32_000 : 8_000);
    }
}
