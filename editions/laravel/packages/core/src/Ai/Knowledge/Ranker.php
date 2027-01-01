<?php

namespace Socket\Core\Ai\Knowledge;

use Socket\Core\Ai\LlmError;
use Socket\Core\Ai\Settings;
use Socket\Core\Support\Net;

/** Reads what a search found together with the question, and puts it in a better order. Each service has its own key. */
final class Ranker
{
    public const MODELS = [
        ['value' => 'cohere/rerank-english-v3.0', 'label' => 'Cohere Rerank English v3', 'provider' => 'Cohere'],
        ['value' => 'cohere/rerank-multilingual-v3.0', 'label' => 'Cohere Rerank Multilingual v3', 'provider' => 'Cohere'],
        ['value' => 'jina_ai/jina-reranker-v2-base-multilingual', 'label' => 'Jina Reranker v2', 'provider' => 'Jina AI'],
        ['value' => 'voyage/rerank-2.5', 'label' => 'Voyage Rerank 2.5', 'provider' => 'Voyage'],
        ['value' => 'voyage/rerank-2.5-lite', 'label' => 'Voyage Rerank 2.5 Lite', 'provider' => 'Voyage'],
        ['value' => 'zerank-2', 'label' => 'ZeroEntropy zerank-2', 'provider' => 'ZeroEntropy'],
    ];

    /** By the first word of a model's name: the service, its address, the setting with its key, and what it calls the number of answers */
    private const SERVICES = [
        'cohere' => ['Cohere', 'https://api.cohere.com', '/v2/rerank', 'COHERE_API_KEY', 'top_n'],
        'jina_ai' => ['Jina AI', 'https://api.jina.ai', '/v1/rerank', 'JINA_API_KEY', 'top_n'],
        'voyage' => ['Voyage', 'https://api.voyageai.com', '/v1/rerank', 'VOYAGE_API_KEY', 'top_k'],
        'zerank' => ['ZeroEntropy', 'https://api.zeroentropy.dev', '/v1/models/rerank', 'ZEROENTROPY_API_KEY', 'top_n'],
    ];

    /** The services read only so much of a text anyway */
    private const LONGEST = 24_000;

    /** @return ?array{0:string,1:string} the service and the name it knows the model by */
    private static function of(string $model): ?array
    {
        if (preg_match('/^zerank[\w.-]*$/D', $model)) {
            return ['zerank', $model];
        }

        return preg_match('#^(cohere|jina_ai|voyage)/([\w.:-]+)$#D', $model, $m) ? [$m[1], $m[2]] : null;
    }

    public static function wrong(string $model): ?string
    {
        return self::of($model) !== null ? null : "Reranker {$model} is not one that Socket knows of. Take one of: ".implode(', ', array_column(self::MODELS, 'value'));
    }

    /** @param list<string> $texts @return array<int,float> how well each fits, the best first */
    public static function rank(Settings $settings, string $model, string $question, array $texts): array
    {
        [$service, $name] = self::of($model) ?? throw new LlmError((string) self::wrong($model));
        [$called, $base, $path, $setting, $many] = self::SERVICES[$service];
        $key = (string) $settings->get($setting);
        if ($key === '') {
            throw new LlmError("The reranker {$model} needs your key at {$called}. Add it in the AI settings, under Knowledge Retrieval.");
        }
        $base = rtrim(getenv('SOCKET_AI_'.strtoupper($service).'_URL') ?: $base, '/');
        $body = json_encode(['model' => $name, 'query' => mb_strcut($question, 0, 8_000), 'documents' => array_map(fn ($text) => mb_strcut($text, 0, self::LONGEST), $texts), $many => count($texts)], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_INVALID_UTF8_SUBSTITUTE);
        $answer = Net::request('POST', $base.$path, ['authorization' => "Bearer {$key}", 'content-type' => 'application/json', 'accept' => 'application/json'], $body, 20_000);
        $said = json_decode($answer['body'], true);
        $scores = [];
        foreach ($answer['status'] === 200 && is_array($said) ? $said['results'] ?? $said['data'] ?? [] : [] as $one) {
            is_int($one['index'] ?? null) && isset($texts[$one['index']]) && is_numeric($one['relevance_score'] ?? null) && $scores[$one['index']] = (float) $one['relevance_score'];
        }
        if ($scores === []) {
            $why = $said['message'] ?? $said['detail'] ?? $said['error']['message'] ?? $said['error'] ?? null;
            throw new LlmError($answer['status'] === 0 ? "The reranker of {$called} could not be reached: {$answer['error']}" : "The reranker of {$called} answered with status {$answer['status']}".(is_string($why) ? ': '.mb_strcut($why, 0, 300) : ''), $answer['status']);
        }
        arsort($scores);

        return $scores;
    }
}
