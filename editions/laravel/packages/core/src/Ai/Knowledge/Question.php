<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\Keys;
use Socket\Core\Ai\Llm;
use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Settings;
use Socket\Core\Fail;

/** A question as somebody asked it, and as a search is best asked. A model may write the second from the first. */
final class Question
{
    private const SYSTEM = <<<'TEXT'
        You are a search query optimizer. Given a user question, return a JSON object with exactly two fields:

        "enriched_query": A self-contained sentence rephrasing the question for semantic search. Resolve pronouns using session history if provided.

        "keywords": Search terms and synonyms joined with OR for keyword search. Wrap multi-word phrases in double quotes.

        Return ONLY valid JSON. No markdown, no code fences, no explanation.
        Example:
        {"enriched_query": "What are the benefits of cloud computing?", "keywords": "benefits OR advantages OR \"cloud computing\" OR scalability"}
        TEXT;

    /** @param ?array $about what is kept with the search, or null when no model was asked */
    private function __construct(public readonly string $meaning, public readonly string $words, public readonly ?array $about) {}

    public static function plain(string $question): self
    {
        return new self($question, $question, null);
    }

    /**
     * @param  array  $how  the retrieval_config of the knowledge base
     * @param  ?\Closure():list<array>  $history  what was said before, which the question may lean on
     * @param  array<string,string>  $run  keys that came with a run
     */
    public static function of(string $question, array $how, Settings $settings, Keys $keys, ?\Closure $history = null, array $run = []): self
    {
        $how = $how['query_enrichment'] ?? null;
        $before = is_array($how) && ($how['enabled'] ?? false) ? array_slice($history === null ? [] : $history(), -6) : null;
        if ($before === null || (mb_strlen(trim($question)) < 2 && $before === [])) {
            return self::plain($question);
        }
        $model = is_string($how['model'] ?? null) && $how['model'] !== '' ? $how['model'] : (string) $settings->get('QUERY_ENRICHMENT_DEFAULT_MODEL');
        $ask = $before === [] ? '' : "Session context:\n".implode("\n", array_map(fn ($one) => $one['role'].': '.mb_substr((string) $one['content'], 0, 200), $before))."\n\n";
        $error = null;
        $said = [];
        try {
            $answer = (new Llm(fn () => null, fn () => true))->ask($model, $keys->for($model, $run), self::SYSTEM, [['role' => 'user', 'content' => "{$ask}User query: {$question}"]], [],
                ['temperature' => (float) $settings->get('QUERY_ENRICHMENT_TEMPERATURE'), 'effort' => is_string($how['reasoning_effort'] ?? null) ? $how['reasoning_effort'] : 'low'], microtime(true) + 30)['content'];
            $said = preg_match('/\{.*\}/s', $answer, $m) ? json_decode($m[0], true) : null;
            is_array($said) || $said = [];
        } catch (LlmError|Fail $fail) {
            $error = 'Query enrichment failed: '.$fail->getMessage();
        }
        [$meaning, $words] = array_map(fn ($name) => is_string($said[$name] ?? null) && trim($said[$name]) !== '' ? mb_substr(trim($said[$name]), 0, 4_000) : null, ['enriched_query', 'keywords']);
        $error ??= $meaning === null || $words === null ? 'The model did not answer with a question and keywords' : null;
        $about = ['original_query' => $question, 'enriched_query' => $meaning ?? $question, 'keyword_query' => $words ?? $question, 'model' => $model, 'method' => 'llm_enrichment'] + ($error === null ? [] : ['error' => $error]);

        return new self($meaning ?? $question, preg_replace('/\bOR\b/', ' ', $words ?? $question), $about);
    }
}
