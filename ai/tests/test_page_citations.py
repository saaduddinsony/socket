"""Unit tests for Socket's page-exact citations (run inside the AI image)."""

from agentic.knowledge.models import RetrievedItem

from agentic_project_service.services.citation_registry import (
    CitationRegistry,
    kb_chunk_unit_from_item,
)
from agentic_project_service.services.citations import build_citation_map
from agentic_project_service.services.page_citations import (
    compute_page_breaks,
    page_fields,
    pages_of,
    split_item_by_page,
    split_items_by_page,
    with_page_fields,
)
from agentic_project_service.tasks.indexing import compute_page_boundaries, map_chunk_to_pages

PAGES = [
    "Page one talks about apples and how they grow in orchards.",
    "Page two talks about bananas, which grow in warm countries.",
    "Page three is about cherries and the short cherry season.",
]


def _content(sep="\n\n"):
    return sep.join(PAGES), compute_page_boundaries(PAGES, separator=sep)


def test_pages_of_reads_both_shapes():
    assert pages_of({"pages": [5, 4, "6"]}) == [4, 5, 6]
    assert pages_of({"start_page": 3, "end_page": 5}) == [3, 4, 5]
    assert pages_of({"start_page": 7}) == [7]
    assert pages_of({}) == []
    assert pages_of(None) == []
    assert pages_of({"pages": ["x"]}) == []


def test_page_fields_exact_and_range():
    assert page_fields({"pages": [4]}) == {"page": 4, "page_end": None, "pages": [4]}
    assert page_fields({"pages": [4, 5]}) == {"page": 4, "page_end": 5, "pages": [4, 5]}
    assert page_fields({}) == {}
    assert with_page_fields({"meta": {}})["page"] is None
    assert with_page_fields({"meta": {"pages": [9]}})["page"] == 9


def test_breaks_for_a_chunk_that_is_a_plain_slice():
    content, bounds = _content()
    start, end = 20, len(content) - 10
    chunk = content[start:end]
    assert map_chunk_to_pages(start, end, bounds) == [1, 2, 3]
    breaks = compute_page_breaks(chunk, content, start, end, bounds)
    assert breaks is not None and len(breaks) == 2
    assert chunk[breaks[0] :].lstrip().startswith("Page two")
    assert chunk[breaks[1] :].lstrip().startswith("Page three")


def test_breaks_when_the_chunker_added_a_heading():
    content, bounds = _content()
    start, end = 20, len(content) - 10
    chunk = "# Fruit\n\n" + content[start:end]
    breaks = compute_page_breaks(chunk, content, start, end, bounds)
    assert breaks is not None
    assert chunk[breaks[0] :].lstrip().startswith("Page two")


def test_no_breaks_on_one_page_or_when_unsure():
    content, bounds = _content()
    assert compute_page_breaks(content[5:30], content, 5, 30, bounds) is None
    # The chunk text does not contain the page start at all.
    assert compute_page_breaks("something else entirely", content, 20, 100, bounds) is None
    # The same words repeat, so the break cannot be placed.
    repeated = ["same words here again", "same words here again", "same words here again"]
    text = "\n".join(repeated)
    rb = compute_page_breaks("X" + text, text, 0, len(text), compute_page_boundaries(repeated))
    assert rb is None


def _item(pages, breaks=None, text=None):
    content, _ = _content()
    meta = {"pages": pages, "source_name": "fruit.pdf"}
    if breaks is not None:
        meta["page_breaks"] = breaks
    return RetrievedItem(
        item_id="11111111-1111-1111-1111-111111111111",
        text=text if text is not None else content,
        score=0.9,
        source_id="22222222-2222-2222-2222-222222222222",
        knowledge_base_id="33333333-3333-3333-3333-333333333333",
        meta=meta,
    )


def test_split_gives_one_item_per_page():
    content, bounds = _content()
    breaks = compute_page_breaks(content, content, 0, len(content), bounds)
    parts = split_item_by_page(_item([1, 2, 3], breaks))
    assert [p.meta["pages"] for p in parts] == [[1], [2], [3]]
    assert [p.meta["page_segment"] for p in parts] == [0, 1, 2]
    assert all(p.item_id == parts[0].item_id for p in parts)
    assert parts[1].text.startswith("Page two")
    assert "page_breaks" not in parts[0].meta
    # Splitting twice changes nothing.
    assert len(split_items_by_page(parts)) == 3


def test_old_chunks_and_bad_breaks_stay_whole():
    assert len(split_item_by_page(_item([1, 2]))) == 1
    assert len(split_item_by_page(_item([1, 2], [5, 9]))) == 1
    assert len(split_item_by_page(_item([1, 2], [99999]))) == 1
    assert len(split_item_by_page(_item([1], []))) == 1


def test_a_sliver_of_a_page_joins_its_neighbour():
    text = "A long first page with plenty of words on it.\n\nxy"
    parts = split_item_by_page(_item([1, 2], [len(text) - 2], text))
    assert len(parts) == 1


def test_registry_and_map_carry_the_page():
    content, bounds = _content()
    breaks = compute_page_breaks(content, content, 0, len(content), bounds)
    events = []
    registry = CitationRegistry(on_register=events.append)
    parts = split_item_by_page(_item([1, 2, 3], breaks))
    keys = registry.register_many(
        kb_chunk_unit_from_item(p, tool_name="knowledge_search", call_id="c1") for p in parts
    )
    assert keys == [1, 2, 3]
    cmap = registry.citation_map()
    assert cmap["2"]["page"] == 2 and cmap["2"]["page_end"] is None
    assert events[2]["page"] == 3 and events[2]["source_id"]
    plain = build_citation_map([{"id": "a", "text": "t", "meta": {"pages": [7, 8]}}, {"id": "b"}])
    assert plain["1"]["page"] == 7 and plain["1"]["page_end"] == 8
    assert plain["2"]["page"] is None and plain["2"]["pages"] == []
