<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Llm;
use Socket\Core\Ai\LlmError;

/** Asks a model for something in JSON, and once more when it answers with something else */
final class Asking
{
    public const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

    /** @param ?\Closure():bool $goOn false when somebody stopped the work meanwhile */
    public static function json(string $model, string $key, string $system, string $ask, mixed $effort, int $most, ?\Closure $goOn = null, int $seconds = 170): array
    {
        $until = microtime(true) + $seconds;
        $options = ['max_tokens' => $most, 'effort' => is_string($effort) && in_array($effort, self::EFFORTS, true) ? $effort : 'low'];
        for ($try = 0; $try < 2; $try++) {
            $answer = (new Llm(fn () => null, $goOn ?? fn () => true))->ask($model, $key, $system, [['role' => 'user', 'content' => $ask]], [], $options, $until);
            $said = preg_match('/\{.*\}/s', $answer['content'], $m) ? json_decode($m[0], true) : null;
            if (is_array($said)) {
                return $said;
            }
            if ($answer['cut']) {
                throw new LlmError('The model used all its tokens before it was done. Raise Full Doc Summary Max Tokens in Settings.');
            }
        }
        throw new LlmError('The model did not answer with JSON: '.mb_strcut(trim($answer['content']), 0, 200));
    }

    /** A provider that is busy, or that does not take the key, is no fault of the document */
    public static function away(LlmError $error): bool
    {
        return $error->again || in_array($error->status, [401, 402, 403, 404, 429], true);
    }
}
