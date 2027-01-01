"""Page-exact citations for documents that have pages (Socket addition).

A chunk of a PDF often runs over a page break. Citing such a chunk can only
say "pages 4-5". To let an answer name the one page a statement came from,
indexing records where inside the chunk each new page starts
(``meta.page_breaks``), and retrieval splits a multi-page chunk into one
citable segment per page. Each segment gets its own citation key, so the key
the model writes names exactly one page.

Chunks indexed before this existed have ``meta.pages`` but no
``meta.page_breaks``. They stay one unit and are cited by their page range
until the source is indexed again.

Nothing here needs a new column: page fields are derived from the ``meta``
that chunks and stored citations already carry.
"""

from __future__ import annotations

import copy
from typing import Any

from agentic.knowledge.models import RetrievedItem

# How much text around a page break is compared to accept its position.
_ANCHOR_LEN = 24
# A segment with less text than this is merged into its neighbour: a break
# that leaves three characters on a page is not worth a citation of its own.
_MIN_SEGMENT_CHARS = 20


def pages_of(meta: dict[str, Any] | None) -> list[int]:
    """The 1-based page numbers a chunk or tree node covers, in order."""
    meta = meta or {}
    pages = meta.get("pages")
    out: list[int] = []
    if isinstance(pages, list) and pages:
        for page in pages:
            try:
                out.append(int(page))
            except (TypeError, ValueError):
                continue
        return sorted(set(out))
    start, end = meta.get("start_page"), meta.get("end_page")
    try:
        start_i = int(start) if start is not None else None
        end_i = int(end) if end is not None else start_i
    except (TypeError, ValueError):
        return []
    if start_i is None or start_i < 1:
        return []
    if end_i is None or end_i < start_i:
        end_i = start_i
    # A tree node can cover a whole book; a citation names its first pages.
    return list(range(start_i, min(end_i, start_i + 499) + 1))


def page_fields(meta: dict[str, Any] | None) -> dict[str, Any]:
    """``page`` / ``page_end`` / ``pages`` for a citation, or ``{}``.

    ``page`` is where the cited text starts. ``page_end`` is set only when the
    unit runs over several pages, so ``page_end is None`` means the citation
    is exact to one page.
    """
    pages = pages_of(meta)
    if not pages:
        return {}
    return {
        "page": pages[0],
        "page_end": pages[-1] if pages[-1] != pages[0] else None,
        "pages": pages,
    }


def with_page_fields(payload: dict[str, Any]) -> dict[str, Any]:
    """Add the page fields to a citation dict that carries ``meta``."""
    fields = page_fields(payload.get("meta"))
    if not fields:
        fields = {"page": None, "page_end": None, "pages": []}
    return {**payload, **fields}


def compute_page_breaks(
    chunk_text: str,
    content: str,
    start_char: int | None,
    end_char: int | None,
    boundaries: list[int] | None,
) -> list[int] | None:
    """Offsets inside ``chunk_text`` at which each following page starts.

    ``boundaries`` are the cumulative character offsets of the pages inside
    ``content`` (see ``compute_page_boundaries``). For a chunk on pages
    ``[4, 5, 6]`` the result has two offsets: where page 5 starts and where
    page 6 starts. Returns ``None`` when the chunk is on one page, or when a
    break cannot be placed with certainty, because a chunker may add or trim
    text and a wrong break would cite the wrong page.
    """
    if not boundaries or start_char is None or end_char is None or not chunk_text:
        return None
    inner = [b for b in boundaries[1:-1] if start_char < b < end_char]
    if not inner:
        return None

    breaks: list[int] = []
    cursor = 0
    for boundary in inner:
        anchor = content[boundary : boundary + _ANCHOR_LEN]
        # Page text usually starts after the separator's whitespace.
        stripped = anchor.lstrip()
        if len(stripped) < 6:
            return None
        guess = boundary - start_char
        position = -1
        if 0 <= guess <= len(chunk_text) and chunk_text.startswith(anchor, guess):
            position = guess
        else:
            found = chunk_text.find(stripped, cursor)
            # The anchor must be unique after the previous break, or the
            # break could sit at an earlier repetition of the same words.
            if found != -1 and chunk_text.find(stripped, found + 1) == -1:
                position = found
        if position < cursor:
            return None
        breaks.append(position)
        cursor = position
    return breaks


def split_item_by_page(item: RetrievedItem) -> list[RetrievedItem]:
    """One item per page for a multi-page chunk with known breaks."""
    meta = item.meta or {}
    pages = meta.get("pages")
    breaks = meta.get("page_breaks")
    if (
        not isinstance(pages, list)
        or len(pages) < 2
        or not isinstance(breaks, list)
        or len(breaks) != len(pages) - 1
        or meta.get("page_segment") is not None
    ):
        return [item]
    text = item.text or ""
    try:
        cuts = [0, *[int(b) for b in breaks], len(text)]
        page_numbers = [int(p) for p in pages]
    except (TypeError, ValueError):
        return [item]
    if any(a > b for a, b in zip(cuts, cuts[1:])) or cuts[-2] > len(text):
        return [item]

    # (pages covered, text) per segment; tiny segments join a neighbour.
    segments: list[tuple[list[int], str]] = []
    for idx, page in enumerate(page_numbers):
        piece = text[cuts[idx] : cuts[idx + 1]]
        if len(piece.strip()) < _MIN_SEGMENT_CHARS and segments:
            prev_pages, prev_text = segments[-1]
            segments[-1] = (prev_pages + [page], prev_text + piece)
        else:
            segments.append(([page], piece))
    if len(segments) > 1 and len(segments[0][1].strip()) < _MIN_SEGMENT_CHARS:
        first_pages, first_text = segments[0]
        next_pages, next_text = segments[1]
        segments[1] = (first_pages + next_pages, first_text + next_text)
        segments.pop(0)
    if len(segments) < 2:
        return [item]

    out: list[RetrievedItem] = []
    for index, (segment_pages, piece) in enumerate(segments):
        segment_meta = copy.copy(meta)
        segment_meta.pop("page_breaks", None)
        segment_meta["pages"] = segment_pages
        segment_meta["page_segment"] = index
        segment_meta["page_segments"] = len(segments)
        out.append(
            RetrievedItem(
                item_id=item.item_id,
                text=piece.strip("\n"),
                score=item.score,
                source_id=item.source_id,
                knowledge_base_id=item.knowledge_base_id,
                meta=segment_meta,
            )
        )
    return out


def split_items_by_page(items: list[RetrievedItem]) -> list[RetrievedItem]:
    """Split every multi-page chunk; order and scores are kept."""
    out: list[RetrievedItem] = []
    for item in items:
        out.extend(split_item_by_page(item))
    return out


def segment_key(entry: dict[str, Any]) -> tuple[Any, Any]:
    """Identity of a retrieved-context entry: the chunk and its page segment."""
    meta = entry.get("meta") or {}
    return entry.get("id"), meta.get("page_segment")
