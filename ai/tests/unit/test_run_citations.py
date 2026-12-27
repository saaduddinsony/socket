"""What the last answers cited can be cited again (services/run_citations.py)."""

from agentic_project_service.services import run_citations as rc
from agentic_project_service.services.citation_registry import CitationRegistry


def _cited(key, item, **extra):
    return {
        "key": key,
        "item_id": item,
        "source_id": "s",
        "source_name": "a.pdf",
        "text_excerpt": f"text of {item}",
        "meta": {"pages": [2], "citation_pages": {"page": 2}},
        "kind": "kb_chunk",
        **extra,
    }


def test_the_same_unit_of_two_answers_gets_one_key():
    carried = rc.collect(
        [("new", [_cited("3", "A"), _cited("1", "B")]), ("old", [_cited("7", "B")])]
    )
    registry = CitationRegistry()
    carried.register(registry)
    assert carried.rewrite("new", "x [3] y [1].") == "x [1] y [2]."
    assert carried.rewrite("old", "z [7].") == "z [2]."
    assert carried.rewrite("old", "z [9].") == "z ."
    assert carried.rewrite("unknown run", "z [1]") == "z"
    assert carried.keys() == {"1", "2"}


def test_nothing_to_carry_is_falsy():
    carried = rc.collect([])
    assert not carried and carried.keys() == set()


def test_an_old_page_is_worked_out_again():
    unit = rc.collect([("r", [_cited("1", "A")])]).units[0]
    assert unit.meta == {"pages": [2]}, "the page of the old sentence must not stay"


def test_a_run_without_a_registry_extends_its_map():
    carried = rc.collect([("r", [_cited("1", "A")])])
    known = {"1": {"key": "1"}, "2": {"key": "2"}}
    carried.extend(known)
    assert set(known) == {"1", "2", "3"} and known["3"]["item_id"] == "A"
    assert carried.rewrite("r", "x [1]") == "x [3]"


def test_the_stored_event():
    events = [{"type": "tool_call"}, {"type": "citations", "citations": [_cited("1", "A"), "bad"]}]
    assert [c["key"] for c in rc.run_citations(events)] == ["1"]
    assert rc.without_citations_event(events) == [{"type": "tool_call"}]
    assert rc.run_citations(None) == [] and rc.run_citations([{"type": "citations"}]) == []
    assert rc.without_citations_event(None) is None
