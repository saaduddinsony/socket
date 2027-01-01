"""Unit tests: citations through a session, in orchestration runs, and run keys."""

import contextvars

import pytest
from flask import Flask

from agentic_project_service.services.citation_registry import CitationRegistry, CitationUnit
from agentic_project_service.services.citations import build_citation_map
from agentic_project_service.services import run_provider_keys as rpk
from agentic_project_service.services.session_citations import (
    citations_event,
    load_orchestration_session_units,
    next_key_after,
    resolve_run_citations,
    units_from_events,
    without_citations_event,
)


def _unit(name, pages=None):
    return CitationUnit(kind="kb_chunk", source_name=name, title=name, meta={"pages": pages or []})


def test_registry_continues_after_a_first_key():
    events = []
    registry = CitationRegistry(on_register=events.append, first_key=8)
    assert registry.register_many([_unit("a"), _unit("b", [3])]) == [8, 9]
    assert list(registry.citation_map()) == ["8", "9"]
    assert events[1]["key"] == 9 and events[1]["page"] == 3
    assert CitationRegistry(first_key=0).register(_unit("x")) == 1


def test_build_citation_map_can_start_later():
    cmap = build_citation_map([{"id": "a", "text": "t"}, {"id": "b", "text": "u"}], first_key=5)
    assert list(cmap) == ["5", "6"]


def test_markers_resolve_against_run_and_session_units():
    carried = {"1": {"key": "1", "title": "old.pdf", "meta": {"pages": [2]}, "carried": True}}
    registry = CitationRegistry(first_key=next_key_after(carried))
    registry.register_many([_unit("new.pdf", [7]), _unit("unused.pdf")])
    cleaned, cited, rows = resolve_run_citations(
        "As said before [1], and new [2]. Made up [9].", registry.citation_map(), carried
    )
    assert "[9]" not in cleaned and "[1]" in cleaned and "[2]" in cleaned
    assert [c["key"] for c in cited] == ["1", "2"]
    assert cited[0]["page"] == 2 and cited[1]["page"] == 7
    by_key = {r["key"]: r for r in rows}
    assert by_key["3"]["cited"] is False and by_key["1"]["cited"] is True
    assert len(rows) == 3


def test_orchestration_units_round_trip_through_events():
    registry = CitationRegistry()
    registry.register_many([_unit("a.pdf", [4]), _unit("b.pdf")])
    _, cited, rows = resolve_run_citations("Fact [1].", registry.citation_map())
    events = [{"type": "delegate_start"}, citations_event(rows)]
    assert [u["key"] for u in units_from_events(events, cited_only=True)] == ["1"]
    assert len(units_from_events(events, cited_only=False)) == 2
    assert units_from_events(events, cited_only=True)[0]["page"] == 4
    assert without_citations_event(events) == [{"type": "delegate_start"}]
    assert units_from_events(None, cited_only=True) == []

    class Run:
        def __init__(self, events):
            self.events = events

    carried = load_orchestration_session_units([Run(events), Run([])])
    assert set(carried) == {"1", "2"} and next_key_after(carried) == 3


def test_run_keys_are_checked():
    assert rpk.parse_run_provider_keys({}) == ({}, None)
    assert rpk.parse_run_provider_keys({"provider_keys": None}) == ({}, None)
    keys, err = rpk.parse_run_provider_keys({"provider_keys": {"openai": " sk-abc "}})
    assert keys == {"openai": "sk-abc"} and err is None
    for bad in (["x"], {"mistral": "k"}, {"openai": ""}, {"openai": 5}, {"openai": "a b"},
                {"openai": "x" * 600}, {"openai": "a\nb"}):
        keys, err = rpk.parse_run_provider_keys({"provider_keys": bad})
        assert keys == {} and err, bad
        assert "sk-" not in err


def test_run_keys_need_the_service_role_and_stay_in_the_request():
    app = Flask(__name__)
    body = {"message": "hi", "provider_keys": {"anthropic": "sk-ant-1"}}
    with app.test_request_context():
        assert rpk.accept_run_provider_keys(body, is_service_role=False)[1] == 403
        assert rpk.current_run_provider_keys() == {}
        assert rpk.accept_run_provider_keys({"provider_keys": 3}, is_service_role=True)[1] == 400
        assert rpk.accept_run_provider_keys(body, is_service_role=True) is None
        assert rpk.current_run_provider_keys() == {"anthropic": "sk-ant-1"}
        worker = contextvars.copy_context()
        rpk.carry_into(worker)
    # Outside the request nothing is left behind in this thread ...
    assert rpk.current_run_provider_keys() == {}
    # ... while the worker's own context still has the run's keys.
    assert worker.run(rpk.current_run_provider_keys) == {"anthropic": "sk-ant-1"}
    with app.test_request_context():
        assert rpk.current_run_provider_keys() == {}
    assert "provider_keys" not in rpk.without_run_provider_keys(body)


def test_run_keys_lie_over_stored_keys(monkeypatch):
    from agentic_project_service.services import ai_provider_keys_resolver as resolver

    monkeypatch.setattr(
        resolver,
        "_stored_provider_keys_with_dropped",
        lambda: ({"openai": "stored-openai", "google": "stored-google"}, ["anthropic"]),
    )
    app = Flask(__name__)
    with app.test_request_context():
        assert resolver.get_user_provider_keys_with_dropped()[0]["openai"] == "stored-openai"
        rpk.bind_to_request({"openai": "run-openai", "anthropic": "run-anthropic"})
        keys, dropped = resolver.get_user_provider_keys_with_dropped()
        assert keys == {
            "openai": "run-openai",
            "google": "stored-google",
            "anthropic": "run-anthropic",
        }
        assert dropped == []
        assert resolver.resolve_api_key_or_raise_for_drop("gpt-4o") == "run-openai"
        assert resolver.resolve_api_key_or_raise_for_drop("claude-sonnet-4-5") == "run-anthropic"
    with app.test_request_context():
        with pytest.raises(resolver.ProviderKeyDecryptDropped):
            resolver.resolve_api_key_or_raise_for_drop("claude-sonnet-4-5")
