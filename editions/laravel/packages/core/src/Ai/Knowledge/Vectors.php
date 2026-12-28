<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Llm;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Models;
use Socket\Core\Support\Net;

/**
 * Turns texts into numbers that lie close together when the texts mean the same, and compares them.
 *
 * Every database can keep them, since they are a text to it. The signs of the first 512 numbers stand beside them as
 * eight whole numbers: a database counts quickly in how many of those two texts differ, and only the nearest few hundred
 * are then compared in full, here.
 */
final class Vectors
{
    private const PATHS = ['openai' => '/v1/embeddings', 'google' => '/v1beta/openai/embeddings', 'openrouter' => '/api/v1/embeddings'];

    /** How many texts go into one request */
    public const TOGETHER = 64;

    /** @return ?string what is wrong with a model, or null */
    public static function wrong(string $model): ?string
    {
        try {
            [$provider, $name] = Models::of($model);
        } catch (\Socket\Core\Fail $fail) {
            return $fail->getMessage();
        }

        return isset(self::PATHS[$provider]) && preg_match('/embed/', $name) ? null : "Model {$model} does not make embeddings that Socket knows of. Take text-embedding-3-small, gemini/gemini-embedding-001 or one of OpenRouter's.";
    }

    /**
     * @param  list<string>  $texts
     * @return array{0:list<list<float>>,1:int} the numbers of each text, all of one length, and the tokens they cost
     */
    public static function of(string $model, string $key, array $texts, float $until): array
    {
        [$provider, $name] = Models::of($model);
        $path = self::PATHS[$provider] ?? throw new LlmError("Model {$model} makes no embeddings");
        $body = json_encode(['model' => $name, 'input' => $texts, 'encoding_format' => 'float'], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
        for ($try = 0; ; $try++) {
            $answer = Net::request('POST', Llm::base($provider).$path, ['authorization' => "Bearer {$key}", 'content-type' => 'application/json'], $body, max(1000, (int) min(60_000, ($until - microtime(true)) * 1000)), 60_000_000);
            $said = json_decode($answer['body'], true);
            if ($answer['status'] === 200 && is_array($said['data'] ?? null)) {
                break;
            }
            $why = $said['error']['message'] ?? $said[0]['error']['message'] ?? null;
            $again = $answer['status'] === 0 || $answer['status'] === 429 || $answer['status'] >= 500;
            $wait = (float) (is_numeric($answer['headers']['retry-after'] ?? null) ? $answer['headers']['retry-after'] : 2 ** $try);
            if (! $again || $try >= 2 || $wait > 20 || microtime(true) + $wait > $until) {
                throw new LlmError($answer['status'] === 0 ? "The provider of {$model} could not be reached: {$answer['error']}" : (is_string($why) ? mb_strcut($why, 0, 500) : "The provider of {$model} answered with status {$answer['status']}"), $answer['status'], $again, $wait);
            }
            usleep((int) ($wait * 1_000_000));
        }
        $found = [];
        foreach ($said['data'] as $at => $one) {
            is_array($one['embedding'] ?? null) && $found[(int) ($one['index'] ?? $at)] = self::even($one['embedding']);
        }
        if (count($found) !== count($texts)) {
            if (count($texts) > 1) {
                // Some models make one of all the texts in a request
                $all = array_map(fn ($text) => self::of($model, $key, [$text], $until), $texts);

                return [array_map(fn ($one) => $one[0][0], $all), array_sum(array_column($all, 1))];
            }
            throw new LlmError("The provider of {$model} sent no embedding");
        }
        ksort($found);

        return [array_values($found), (int) ($said['usage']['total_tokens'] ?? 0)];
    }

    /** @return list<float> the same direction, with a length of one */
    private static function even(array $numbers): array
    {
        $sum = 0.0;
        foreach ($numbers as $number) {
            $sum += $number * $number;
        }
        $long = sqrt($sum) ?: 1.0;

        return array_map(fn ($number) => $number / $long, array_values($numbers));
    }

    /** @param list<float> $numbers */
    public static function pack(array $numbers): string
    {
        return base64_encode(pack('g*', ...$numbers));
    }

    /** @param list<float> $numbers @return list<int> their signs, 64 to a number */
    public static function signs(array $numbers): array
    {
        $signs = [];
        for ($part = 0; $part < 8; $part++) {
            $bits = 0;
            for ($at = 0; $at < 64; $at++) {
                $bits = ($bits << 1) | (($numbers[$part * 64 + $at] ?? 0) > 0 ? 1 : 0);
            }
            $signs[] = $bits;
        }

        return $signs;
    }

    /** @param list<float> $one @param string $other as pack() made it */
    public static function near(array $one, string $other): float
    {
        $sum = 0.0;
        foreach (unpack('g*', (string) base64_decode($other)) ?: [] as $at => $number) {
            $sum += $number * ($one[$at - 1] ?? 0.0);
        }

        return $sum;
    }
}
