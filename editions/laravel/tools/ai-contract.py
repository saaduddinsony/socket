"""Writes packages/core/resources/ai.json: the settings and tools of the AI service that this edition has too.

They come from the full edition's own files, so both editions show the same names, texts and limits.

    python3 editions/laravel/tools/ai-contract.py [--check]
"""

import ast
import dataclasses
import json
import pathlib
import sys
import types

here = pathlib.Path(__file__).resolve().parent
service = here.parents[2] / "ai/src/agentic_project_service"
target = here.parent / "packages/core/resources/ai.json"

# What has an effect here. A part that is added brings its own.
SETTINGS = {
    "AGENT_DEFAULT_MODEL", "DEFAULT_MAX_CONTEXT_TOKENS",
    "CUSTOM_TOOL_TIMEOUT", "MCP_TOOL_TIMEOUT", "MAX_TOOL_OUTPUT_LENGTH", "DEFAULT_MAX_RESULT_CHARS",
    "FIRECRAWL_API_BASE", "WEB_SCRAPE_MAX_CHARS",
    "VISION_MODEL", "CHUNK_EMBED_DEFAULT_CHUNK_SIZE", "CHUNK_EMBED_DEFAULT_OVERLAP", "CHUNK_EMBED_EMBEDDING_MODEL",
    "FULLDOC_SUMMARY_MODEL", "FULLDOC_EMBEDDING_MODEL", "FULLDOC_SUMMARY_INPUT_CHARS", "FULLDOC_SUMMARY_MAX_TOKENS",
    "EXTRACTION_DEFAULT_METHOD", "EMBEDDING_MAX_TOKENS_PER_BATCH", "KB_DEFAULT_TOP_K", "KB_DEFAULT_MAX_CONTEXT_TOKENS",
    "HYBRID_DEFAULT_VECTOR_WEIGHT", "RERANKER_DEFAULT_MODEL", "RERANKER_CANDIDATE_COUNT",
    "QUERY_ENRICHMENT_DEFAULT_MODEL", "QUERY_ENRICHMENT_TEMPERATURE", "METADATA_ENRICHMENT_DEFAULT_MODEL",
    "METADATA_ENRICHMENT_DEFAULT_MAX_TOKENS", "METADATA_ENRICHMENT_MAX_RETRIES", "METADATA_ENRICHMENT_MAX_INPUT_CHARS", "URL_IMPORT_MAX_PAGES",
    "copilot_model", "COPILOT_TEMPERATURE", "COPILOT_MAX_STEPS", "COPILOT_REASONING_EFFORT",
}
# Three more ways to index, which the dashboard shows after the one that reads whole documents
KINDS = [
    "PAGEINDEX_INDEXING_MODEL", "GRAPHINDEX_INDEXING_MODEL", "GRAPHINDEX_ENRICHMENT_MODEL", "GRAPHINDEX_EMBEDDING_MODEL",
    "DOC2JSON_EXTRACTION_MODEL", "DOC2JSON_EMBEDDING_MODEL", "PAGEINDEX_SUMMARY_TOKEN_THRESHOLD",
    "PAGEINDEX_MAX_TOKEN_NUM_EACH_NODE", "DOC2JSON_DEFAULT_WINDOW_SIZE", "DOC2JSON_DEFAULT_WINDOW_OVERLAP", "PAGEINDEX_RETRIEVAL_MODEL",
]
EMBEDDINGS = ["text-embedding-3-small", "text-embedding-3-large", "text-embedding-ada-002", "gemini/gemini-embedding-001",
              "gemini/gemini-embedding-2", "openrouter/openai/text-embedding-3-small", "openrouter/openai/text-embedding-3-large"]
# Where this edition does the same thing in its own way
OWN = {
    "FIRECRAWL_API_BASE": {"description": "Base URL for Firecrawl API. Change for self-hosted instances."},
    "GRAPHINDEX_EMBEDDING_MODEL": {"choices": EMBEDDINGS},
    "DOC2JSON_EMBEDDING_MODEL": {"choices": EMBEDDINGS},
    "PAGEINDEX_MAX_TOKEN_NUM_EACH_NODE": {"description": "Max tokens per node before it is split into parts."},
    "VISION_MODEL": {"description": "Reads scanned pages and pictures when documents are made into text. It has to be a model that sees."},
    "CHUNK_EMBED_DEFAULT_CHUNK_SIZE": {"label": "Chunk Size (tokens)", "min": 50, "max": 7000},
    "CHUNK_EMBED_DEFAULT_OVERLAP": {"label": "Chunk Overlap (tokens)", "max": 3500},
    "CHUNK_EMBED_EMBEDDING_MODEL": {"choices": EMBEDDINGS},
    "FULLDOC_EMBEDDING_MODEL": {"choices": EMBEDDINGS},
    "EXTRACTION_DEFAULT_METHOD": {
        "label": "Extraction Method", "choices": ["auto", "text", "model"],
        "description": "How documents become text. auto: Socket reads what is text, and the Vision Analysis Model reads scans and pictures. text: never a model. model: the model reads every page.",
    },
}
TOOLS = {"database_write", "database_query", "http_request", "storage_read", "storage_write", "web_search", "web_scrape"}


class Anything(types.ModuleType):
    """Stands for a library that the registry imports and does not need while it is built"""

    def __getattr__(self, name):
        if name.startswith("__"):
            raise AttributeError(name)
        return lambda *a, **k: None


def settings():
    for name in ("flask", "sqlalchemy", "service", "service.db"):
        sys.modules[name] = Anything(name)
    path = service / "services/settings_registry.py"
    module = types.ModuleType("service.services.settings_registry")
    module.__package__ = "service.services"
    sys.modules["service.services"] = Anything("service.services")
    sys.modules[module.__name__] = module
    exec(compile(path.read_text(), str(path), "exec"), module.__dict__)
    kept = [d for key, d in module.SETTINGS_REGISTRY.items() if key in SETTINGS]
    after = next(i for i, d in enumerate(kept) if d.key == "FULLDOC_SUMMARY_MAX_TOKENS") + 1
    kept[after:after] = [module.SETTINGS_REGISTRY[key] for key in KINDS if key in module.SETTINGS_REGISTRY]
    missing = (SETTINGS | set(KINDS)) - {d.key for d in kept}
    if missing:
        raise SystemExit(f"The full edition has no setting {sorted(missing)}")
    return (
        [dataclasses.asdict(d) | OWN.get(d.key, {}) for d in kept],
        {d.category: module.CATEGORY_META[d.category] for d in kept},
        module._LLM_MODEL_CHOICES,
    )


def tools():
    tree = ast.parse((service / "tools/builtin.py").read_text())
    for node in tree.body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "BUILTIN_TOOL_DEFINITIONS":
            return [tool for tool in ast.literal_eval(node.value) if tool["name"] in TOOLS]
    raise SystemExit("The full edition's tools were not found")


def copilot():
    tree = ast.parse((service / "services/copilot_config.py").read_text())
    for node in tree.body:
        if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", "") == "COPILOT_MODEL_OPTIONS":
            return [{"label": label, "value": value} for label, value in ast.literal_eval(node.value)]
    raise SystemExit("The models of the full edition's copilot were not found")


found, categories, models = settings()
text = json.dumps({"settings": found, "categories": categories, "models": models, "tools": tools(), "copilot": copilot()}, indent=1, ensure_ascii=False) + "\n"
if "--check" in sys.argv:
    if target.read_text() != text:
        raise SystemExit("ai.json is behind the full edition. Run this without --check.")
else:
    target.write_text(text)
