"""The model pickers take a free-text model id, and a saved model that later drops off the picker
still saves. The suggestions (_LLM_MODEL_CHOICES) are not the only allowed values; the embedding and
enum pickers stay strict."""

from __future__ import annotations

from agentic_project_service.services import settings_registry as sr
from agentic_project_service.services.settings_registry import (
    _EMBEDDING_MODEL_CHOICES,
    _LLM_MODEL_CHOICES,
    SETTINGS_REGISTRY,
    validate_setting,
)


def _a_model_key() -> str:
    return next(k for k, d in SETTINGS_REGISTRY.items() if d.choices is _LLM_MODEL_CHOICES)


def _an_embedding_key() -> str:
    return next(k for k, d in SETTINGS_REGISTRY.items() if d.choices is _EMBEDDING_MODEL_CHOICES)


def test_every_model_picker_allows_custom_and_no_other_picker_does():
    model_defs = [d for d in SETTINGS_REGISTRY.values() if d.choices is _LLM_MODEL_CHOICES]
    assert model_defs and all(d.allow_custom for d in model_defs)
    # copilot_model and AGENT_DEFAULT_MODEL are the ones the task names.
    assert SETTINGS_REGISTRY["copilot_model"].allow_custom is True
    assert SETTINGS_REGISTRY["AGENT_DEFAULT_MODEL"].allow_custom is True
    # Embedding and enum pickers must NOT accept free text.
    assert SETTINGS_REGISTRY[_an_embedding_key()].allow_custom is False
    assert SETTINGS_REGISTRY["COPILOT_REASONING_EFFORT"].allow_custom is False


def test_a_model_picker_accepts_a_model_not_on_the_list():
    key = _a_model_key()
    assert validate_setting(key, "openrouter/some/brand-new-model-2099") == (True, "")
    # a listed suggestion still validates
    assert validate_setting(key, _LLM_MODEL_CHOICES[0]) == (True, "")


def test_a_saved_model_that_dropped_off_the_list_still_validates():
    # A model the picker used to offer and no longer does must not become unsaveable.
    key = _a_model_key()
    ok, _ = validate_setting(key, "gpt-4o-retired-2024")
    assert ok is True


def test_a_strict_picker_still_rejects_an_unlisted_value():
    ok, msg = validate_setting(_an_embedding_key(), "not-a-real-embedding-model")
    assert ok is False and "one of" in msg
    ok, msg = validate_setting("COPILOT_REASONING_EFFORT", "sideways")
    assert ok is False


def test_schema_marks_custom_and_unlisted_values(monkeypatch):
    # get_settings_schema exposes allow_custom, and flags a saved value no longer on the list.
    key = _a_model_key()
    monkeypatch.setattr(sr, "_load_overrides", lambda: {key: "some/unlisted-model-x"})
    schema = sr.get_all_settings()
    found = None
    for cat in schema["categories"].values():
        for s in cat["settings"]:
            if s["key"] == key:
                found = s
    assert found is not None
    assert found.get("allow_custom") is True
    assert found.get("value_not_listed") is True
