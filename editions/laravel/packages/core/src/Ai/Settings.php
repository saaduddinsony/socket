<?php

namespace Socket\Core\Ai;

use Socket\Core\Data\Own;
use Socket\Core\Fail;
use Socket\Core\Http\Reply;
use Socket\Core\Project;
use Socket\Core\Support\Resource;
use Socket\Core\Support\Outside;
use Socket\Core\Support\Seal;
use Socket\Core\Support\Time;

/** What the owner can tune, by the names and limits of the full edition */
final class Settings
{
    public const MASK = '••••••••';

    /** The full edition reads these from its server's environment, which a website does not have */
    private const HERE = [
        ['key' => 'EXA_API_KEY', 'category' => 'tools', 'label' => 'Exa API Key', 'type' => 'str', 'default' => '', 'secret' => true, 'description' => 'Your key at exa.ai. The web search tool needs it.'],
        ['key' => 'FIRECRAWL_API_KEY', 'category' => 'tools', 'label' => 'Firecrawl API Key', 'type' => 'str', 'default' => '', 'secret' => true, 'description' => 'Your key at firecrawl.dev, for pages that need a browser. Without it the web page tool reads pages by itself.'],
        ['key' => 'COHERE_API_KEY', 'category' => 'knowledge-retrieval', 'label' => 'Cohere API Key', 'type' => 'str', 'default' => '', 'secret' => true, 'description' => 'Your key at cohere.com, for its rerankers.'],
        ['key' => 'JINA_API_KEY', 'category' => 'knowledge-retrieval', 'label' => 'Jina AI API Key', 'type' => 'str', 'default' => '', 'secret' => true, 'description' => 'Your key at jina.ai, for its rerankers.'],
        ['key' => 'VOYAGE_API_KEY', 'category' => 'knowledge-retrieval', 'label' => 'Voyage API Key', 'type' => 'str', 'default' => '', 'secret' => true, 'description' => 'Your key at voyageai.com, for its rerankers.'],
        ['key' => 'ZEROENTROPY_API_KEY', 'category' => 'knowledge-retrieval', 'label' => 'ZeroEntropy API Key', 'type' => 'str', 'default' => '', 'secret' => true, 'description' => 'Your key at zeroentropy.dev, for its reranker.'],
    ];

    private static ?array $resource = null;

    private ?array $set = null;

    private Own $own;

    public function __construct(private Project $project)
    {
        $this->own = new Own($project);
    }

    /** @return array{settings:list<array>,categories:array<string,string>,models:list<string>,tools:list<array>} */
    public static function resource(): array
    {
        return self::$resource ??= json_decode(Resource::text('ai.json'), true, 64, JSON_THROW_ON_ERROR);
    }

    /** @return array<string,array> */
    private static function known(): array
    {
        return array_column([...self::resource()['settings'], ...self::HERE], null, 'key');
    }

    /** @return ?string what is wrong with a value */
    public static function refuses(string $key, mixed $value): ?string
    {
        return self::wrong(self::known()[$key], $value);
    }

    public function set(string $key, string $value): void
    {
        $this->change([$key => $value]);
    }

    public function get(string $key): mixed
    {
        $about = self::known()[$key];
        $this->set ??= array_column($this->own->all('ai.project_settings'), 'value', 'key');
        $value = $this->set[$key] ?? null;
        if ($value === null) {
            return $about['default'];
        }

        return ($about['secret'] ?? false) ? Seal::open($this->project, "ai {$key}", $value) ?? '' : self::typed($value, $about['type']);
    }

    private static function typed(string $value, string $type): mixed
    {
        return match ($type) {
            'int' => (int) $value,
            'float' => (float) $value,
            'bool' => in_array(strtolower($value), ['true', '1', 'yes'], true),
            default => $value,
        };
    }

    public function answer(string $method, string $path, array $body): ?Reply
    {
        if ($path === '' && $method === 'GET') {
            return Reply::json($this->all());
        }
        if ($path === '' && $method === 'PUT') {
            return $this->change(is_array($body['settings'] ?? null) ? $body['settings'] : []);
        }
        if ($path === '/reset-category' && $method === 'POST') {
            $category = $body['category'] ?? null;
            if (! is_string($category) || ! isset(self::resource()['categories'][$category])) {
                throw new Fail(400, 'unknown_category', 'Unknown category: '.(is_string($category) ? $category : ''));
            }
            $keys = array_column(array_filter(self::known(), fn ($one) => $one['category'] === $category), 'key');
            $this->own->delete('ai.project_settings', ['key' => $keys]);

            return Reply::json(['ok' => true, 'category' => $category, 'reset_keys' => $keys]);
        }
        if ($method === 'DELETE' && preg_match('#^/([A-Za-z0-9_]+)$#D', $path, $m)) {
            $about = self::known()[$m[1]] ?? throw new Fail(404, 'unknown_setting', "Unknown setting: {$m[1]}");
            $this->own->delete('ai.project_settings', ['key' => $m[1]]);

            return Reply::json(['ok' => true, 'key' => $m[1], 'default' => ($about['secret'] ?? false) ? '' : $about['default']]);
        }

        return null;
    }

    private function all(): array
    {
        $categories = [];
        foreach (self::known() as $key => $about) {
            $secret = $about['secret'] ?? false;
            $value = $this->get($key);
            $categories[$about['category']] ??= ['label' => self::resource()['categories'][$about['category']], 'settings' => []];
            $categories[$about['category']]['settings'][] = [
                'key' => $key, 'label' => $about['label'], 'description' => $about['description'] ?? '', 'type' => $about['type'],
                'default' => $secret ? '' : $about['default'], 'value' => $secret ? ($value === '' ? '' : self::MASK) : $value,
                'advanced' => $about['advanced'] ?? false, 'secret' => $secret,
            ] + array_filter(['min' => $about['min'] ?? null, 'max' => $about['max'] ?? null, 'choices' => ($about['choices'] ?? []) ?: null, 'allow_custom' => self::isModel($about) ?: null,
                'value_not_listed' => self::isModel($about) && $value !== '' && ! in_array($value, $about['choices'], true) ?: null, 'subcategory' => ($about['subcategory'] ?? '') ?: null], fn ($one) => $one !== null);
        }

        return ['categories' => $categories];
    }

    private function change(array $given): Reply
    {
        if ($given === []) {
            throw new Fail(400, 'nothing', 'No settings provided');
        }
        $valid = $wrong = [];
        foreach ($given as $key => $value) {
            $about = self::known()[$key] ?? null;
            if ($about !== null && ($about['secret'] ?? false) && $value === self::MASK) {
                continue;
            }
            $error = $about === null ? "Unknown setting: {$key}" : self::wrong($about, $value);
            if ($error === null && $key === 'FIRECRAWL_API_BASE' && $value !== $about['default']) {
                $error = Outside::wrong((string) $value, $this->project->url());
            }
            $error === null ? $valid[$key] = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value : $wrong[$key] = $error;
        }
        if ($wrong !== []) {
            throw new Refused(400, ['error' => 'Validation failed', 'message' => 'Validation failed: '.implode('; ', array_map(fn ($key, $why) => "{$key}: {$why}", array_keys($wrong), $wrong)), 'details' => $wrong]);
        }
        $this->project->db->transaction(function () use ($valid) {
            foreach ($valid as $key => $value) {
                if (self::known()[$key]['secret'] ?? false) {
                    if ($value === '') {
                        $this->own->delete('ai.project_settings', ['key' => $key]);

                        continue;
                    }
                    $value = Seal::close($this->project, "ai {$key}", $value);
                }
                $this->own->one('ai.project_settings', ['key' => $key]) === null
                    ? $this->own->insert('ai.project_settings', ['key' => $key, 'value' => $value, 'updated_at' => Time::now()])
                    : $this->own->update('ai.project_settings', ['key' => $key], ['value' => $value, 'updated_at' => Time::now()]);
            }
        });
        $this->set = null;

        return Reply::json(['ok' => true, 'updated' => array_keys($valid)]);
    }

    /** Whether its list only suggests: providers bring out models faster than a list can follow */
    private static function isModel(array $about): bool
    {
        return ($about['choices'] ?? []) !== [] && $about['choices'] === self::resource()['models'];
    }

    /** @return ?string why no request could go out with this name */
    private static function noModel(string $name): ?string
    {
        if (! preg_match('#^[A-Za-z0-9][\w.:/@-]{0,199}$#D', $name)) {
            return 'This is not the name of a model';
        }
        try {
            Models::of($name);
        } catch (Fail $fail) {
            return $fail->getMessage();
        }

        return null;
    }

    private static function wrong(array $about, mixed $value): ?string
    {
        if (! is_scalar($value) || strlen((string) $value) > 2000) {
            return 'Invalid value';
        }
        $text = is_bool($value) ? ($value ? 'true' : 'false') : (string) $value;
        $fits = match ($about['type']) {
            'int' => preg_match('/^-?\d{1,15}$/D', $text) === 1,
            'float' => is_numeric($text),
            'bool' => in_array(strtolower($text), ['true', 'false', '1', '0', 'yes', 'no'], true),
            default => true,
        };

        return match (true) {
            ! $fits => "Invalid {$about['type']} value: {$text}",
            isset($about['min']) && (float) $text < $about['min'] => "Value must be >= {$about['min']}",
            isset($about['max']) && (float) $text > $about['max'] => "Value must be <= {$about['max']}",
            self::isModel($about) => self::noModel($text),
            ($about['choices'] ?? []) !== [] && ! in_array($text, $about['choices'], true) => 'Value must be one of: '.implode(', ', $about['choices']),
            default => null,
        };
    }
}
