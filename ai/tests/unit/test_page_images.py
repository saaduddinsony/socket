"""When the "auto" context mode sends the image of a page."""

import pytest
from agentic.knowledge.models import RetrievedItem

from agentic_project_service.services.knowledge_search import (
    format_items_as_context,
    item_context_mode,
)
from agentic_project_service.services.page_images import text_needs_image

PROSE = "The parcel leaves the warehouse every morning and arrives two days later. " * 4


@pytest.mark.parametrize(
    "text",
    [
        "",
        "Page 7",
        PROSE + "\nFigure 3: revenue by quarter",
        PROSE + "\n| a | b |\n| 1 | 2 |",
        PROSE + "\n![](img-0.png)",
        PROSE + "\ufffd" * 40,
    ],
)
def test_pages_that_must_be_seen(text):
    assert text_needs_image(text)


def test_prose_is_read():
    assert not text_needs_image(PROSE)
    assert not text_needs_image(PROSE + " As figure 3 shows, sales rose.")


def _item(item_id, text, page, kb="kb"):
    return RetrievedItem(
        item_id=item_id,
        text=text,
        score=1.0,
        source_id="s1",
        knowledge_base_id=kb,
        meta={"pages": [page]} if page else {},
    )


def test_auto_mixes_text_and_images():
    images = {"s1": [{"page": p, "content": f"b64-{p}", "format": "png"} for p in (1, 2)]}
    blocks, _ = format_items_as_context(
        [_item("a", PROSE, 1), _item("b", "Figure 1: sales", 2)],
        per_kb_context_mode={"kb": "auto"},
        source_image_map=images,
    )
    shown = [b["image_url"]["url"] for b in blocks if b["type"] == "image_url"]
    assert shown == ["data:image/png;base64,b64-2"]
    assert any(PROSE in b.get("text", "") for b in blocks)


def test_an_item_without_pages_stays_text():
    assert item_context_mode(_item("a", "", None), {"kb": "auto"}) == "text"
    assert item_context_mode(_item("a", "", None), {"kb": "image"}) == "image"
    assert item_context_mode(_item("a", "", 1), {}) == "text"
