"""Which page of a document a citation points at. Part of Socket.

A knowledge-base chunk records the pages it covers (``meta.pages``, or
``start_page``/``end_page`` for tree nodes). One page is an exact answer. When a
chunk runs over several, the page is found by comparing the sentence that carries
the citation with the text of each page, and only a clear winner counts: a page
number that is wrong is worse than a page range that is right.

Nothing is stored at indexing time, so documents indexed before this existed get
page citations too.

Each knowledge-base citation of a paged document gains:

* ``page``: the page the first marker points at, or None when it is unclear
* ``pages``: the pages cited; the whole range of the chunk when it is unclear
* ``page_exact``: whether every marker of this citation has its own page
* ``page_mentions``: one entry per ``[n]`` in the answer, in order: page or None
* ``page_excerpts``: for a chunk over several pages, ``{"3": the sentence found
  on page 3}``. The chunk's own excerpt is its beginning, which can be on
  another page.

Text and Markdown files have no pages. Their chunks carry numbers of the
"virtual" pages the extractor made up, and those are never reported.
"""

from __future__ import annotations

import logging
import math
import re
import unicodedata
import uuid
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from sqlalchemy import text
from sqlalchemy.orm import Session

from .citations import CITATION_PATTERN

logger = logging.getLogger(__name__)

AI_SCHEMA = "ai"
META_KEY = "citation_pages"
FIELDS = ("page", "pages", "page_exact", "page_mentions", "page_excerpts")

# A chunk over more pages than this keeps its range: telling 40 pages apart by
# one sentence is guessing, and each page costs a download.
MAX_PAGES_PER_CITATION = 12
MAX_PAGE_DOWNLOADS = 60
DOWNLOAD_WORKERS = 8
# How much better the best page must fit than the next one, as a share of its score.
CLEAR_WIN = 0.25
# How much of a page's beginning is looked for inside a chunk.
PAGE_HEAD_CHARS = 60
MIN_HEAD_CHARS = 12
# Distinctive words a statement must share with its page; a number is enough.
MIN_EVIDENCE = 2
MAX_EXCERPT_CHARS = 240

_VIRTUAL_PAGES_SUFFIX = "-native"
_SENTENCE_END = re.compile(r"(?<=[.!?。!?।॥])\s+|\n+")
_MARKERS = re.compile(r"(?:\s*\[\d+\])+")


def chunk_pages(meta: dict[str, Any] | None) -> list[int]:
    """The pages a chunk covers, sorted; empty when it has none."""
    meta = meta or {}
    raw = meta.get("pages")
    if not (isinstance(raw, list) and raw):
        start, end = meta.get("start_page"), meta.get("end_page")
        try:
            first = int(start)
            last = int(end) if end is not None else first
        except (TypeError, ValueError):
            return []
        # A stored range is data: never let a bad one build a huge list.
        raw = range(first, last + 1) if 0 <= last - first < 10_000 else [first]
    pages = set()
    for page in raw:
        try:
            number = int(page)
        except (TypeError, ValueError):
            continue
        if number >= 1:
            pages.add(number)
    return sorted(pages)


def _is_wide_script(char: str) -> bool:
    """Scripts written without spaces, where words are compared as pairs of characters."""
    code = ord(char)
    return (
        0x3040 <= code <= 0x30FF  # Japanese kana
        or 0x3400 <= code <= 0x4DBF
        or 0x4E00 <= code <= 0x9FFF  # Chinese characters
        or 0x0E00 <= code <= 0x0EFF  # Thai, Lao
        or 0x1780 <= code <= 0x17FF  # Khmer
        or 0x1000 <= code <= 0x109F  # Burmese
    )


def words(value: str) -> set[str]:
    """The words of a text in any script, without case and punctuation.

    ``\\w`` drops the vowel signs of Bangla, Hindi and others, so words are cut
    at spaces, punctuation and symbols instead.
    """
    found: set[str] = set()
    current: list[str] = []
    wide: list[str] = []

    def flush() -> None:
        if current:
            found.add("".join(current))
            current.clear()
        if wide:
            run = "".join(wide)
            found.update(run[i : i + 2] for i in range(max(1, len(run) - 1)))
            wide.clear()

    for char in unicodedata.normalize("NFKC", value).casefold():
        if _is_wide_script(char):
            if current:
                flush()
            wide.append(char)
        elif char.isspace() or unicodedata.category(char)[0] in "PSZC":
            flush()
        else:
            if wide:
                flush()
            current.append(char)
    flush()
    return found


def _squash(value: str) -> str:
    return "".join(c for c in unicodedata.normalize("NFKC", value).casefold() if c.isalnum())


def split_chunk(chunk_text: str, page_texts: dict[int, str]) -> dict[int, set[str]]:
    """The words of each page that are inside the chunk.

    A chunk holds the end of its first page and the start of its last one. The
    model saw only that part, so only that part may prove a citation. Where the
    beginning of a page cannot be found in the chunk (a heading was put in front,
    a table was drawn differently), the words both have in common stand in.
    """
    if not chunk_text:
        return {page: words(content) for page, content in page_texts.items()}

    squashed = _squash(chunk_text)
    chunk_words = words(chunk_text)
    pages = sorted(page_texts)
    starts: dict[int, int] = {pages[0]: 0}
    position = 0
    for page in pages[1:]:
        head = _squash(page_texts[page])[:PAGE_HEAD_CHARS]
        found = squashed.find(head, position + 1) if len(head) >= MIN_HEAD_CHARS else -1
        if found < 0 and page == pages[-1]:
            # The chunk ends inside the first lines of its last page.
            for length in range(len(head) - 1, MIN_HEAD_CHARS - 1, -1):
                if squashed.endswith(head[:length]):
                    found = len(squashed) - length
                    break
        if found < 0:
            continue
        starts[page] = position = found

    result: dict[int, set[str]] = {}
    for index, page in enumerate(pages):
        page_words = words(page_texts[page]) & chunk_words
        following = pages[index + 1] if index + 1 < len(pages) else None
        if page in starts and (following is None or following in starts):
            end = starts[following] if following is not None else len(squashed)
            segment = squashed[starts[page] : end]
            page_words = {w for w in page_words if _squash(w) in segment}
        result[page] = page_words
    return result


def claims(content: str) -> dict[str, list[str]]:
    """For each citation key, the statement before each of its markers, in order."""
    found: dict[str, list[str]] = {}
    for group in _MARKERS.finditer(content):
        before = content[: group.start()]
        # An answer may put the marker after the full stop.
        parts = [p for p in _SENTENCE_END.split(before) if p and p.strip()]
        statement = parts[-1] if parts else ""
        statement = CITATION_PATTERN.sub(" ", statement)
        # "Yes [1]." or a bare number says little alone; add what led to it.
        for earlier in reversed(parts[:-1]):
            if len(words(statement)) >= 4:
                break
            statement = CITATION_PATTERN.sub(" ", earlier) + " " + statement
        for key in CITATION_PATTERN.findall(group.group()):
            found.setdefault(key, []).append(statement)
    return found


def best_page(statement: str, segments: dict[int, set[str]]) -> int | None:
    """The one page that supports a statement, or None when it is not clear."""
    wanted = words(statement)
    if not wanted or not segments:
        return None
    if len(segments) == 1:
        return next(iter(segments))
    weights: dict[str, float] = {}
    for word in wanted:
        on_pages = sum(1 for page_words in segments.values() if word in page_words)
        if not on_pages:
            continue
        # A word on every page tells nothing. Numbers are what people check.
        weight = math.log(len(segments) / on_pages)
        weights[word] = weight * (2.0 if any(c.isdigit() for c in word) else 1.0)
    ranked = sorted(
        (
            (sum(weights.get(word, 0.0) for word in page_words & wanted), page)
            for page, page_words in segments.items()
        ),
        key=lambda entry: (-entry[0], entry[1]),
    )
    best, second = ranked[0], ranked[1]
    if best[0] <= 0 or best[0] - second[0] < CLEAR_WIN * best[0]:
        return None
    # "That is what the document says" must not land on the page with a "the".
    proof = [w for w in segments[best[1]] & wanted if weights.get(w, 0.0) > 0 and _is_telling(w)]
    if len(proof) >= MIN_EVIDENCE or any(c.isdigit() for word in proof for c in word):
        return best[1]
    return None


def _excerpt(statement: str, page_text: str) -> str:
    """The sentence of a page that is closest to a statement."""
    wanted = words(statement)
    sentences = [" ".join(s.split()) for s in _SENTENCE_END.split(page_text) if s and s.strip()]
    best = max(sentences, key=lambda sentence: len(words(sentence) & wanted), default="")
    return best if len(best) <= MAX_EXCERPT_CHARS else best[: MAX_EXCERPT_CHARS - 1].rstrip() + "…"


def _is_telling(word: str) -> bool:
    return len(word) >= 4 or not word.isascii() or any(c.isdigit() for c in word)


def _uuid(value: Any) -> str | None:
    try:
        return str(uuid.UUID(str(value)))
    except (ValueError, TypeError, AttributeError):
        return None


def _paged_sources(db_session: Session, source_ids: set[str]) -> dict[str, dict[int, str]]:
    """source id -> {page: storage path of its text}, for sources with real pages."""
    if not source_ids:
        return {}
    rows = db_session.execute(
        text(
            f"""
            SELECT id, derivatives -> 'page_text', auto_metadata ->> 'extraction_method'
            FROM "{AI_SCHEMA}".sources WHERE id = ANY(CAST(:ids AS uuid[]))
            """
        ),
        {"ids": sorted(source_ids)},
    ).fetchall()
    result: dict[str, dict[int, str]] = {}
    for source_id, records, method in rows:
        if (method or "").endswith(_VIRTUAL_PAGES_SUFFIX):
            continue
        paths: dict[int, str] = {}
        for record in records if isinstance(records, list) else []:
            if isinstance(record, dict) and record.get("page") and record.get("storage_path"):
                paths[int(record["page"])] = record["storage_path"]
        result[str(source_id)] = paths
    return result


def _download(paths: set[str], storage: Any) -> dict[str, str]:
    def fetch(path: str) -> tuple[str, str | None]:
        try:
            return path, storage.download_from_path(path).decode("utf-8", "replace")
        except Exception as error:
            logger.warning("Could not read a page text for a citation: %s", type(error).__name__)
            return path, None

    wanted = sorted(paths)[:MAX_PAGE_DOWNLOADS]
    if not wanted:
        return {}
    with ThreadPoolExecutor(max_workers=min(DOWNLOAD_WORKERS, len(wanted))) as pool:
        return {path: content for path, content in pool.map(fetch, wanted) if content}


def add_pages(
    db_session: Session,
    content: str,
    citations: list[dict[str, Any]],
    texts: dict[str, str] | None = None,
    storage: Any = None,
) -> list[dict[str, Any]]:
    """``citations`` with their pages. Never raises: an answer matters more.

    ``texts`` maps a citation key to the whole text of its chunk, so that only
    what the model saw is compared. Without it whole pages are compared.
    """
    try:
        return _add_pages(db_session, content, citations, texts or {}, storage)
    except Exception:
        logger.exception("Could not work out the pages of the citations")
        try:
            db_session.rollback()
        except Exception:
            logger.exception("Could not reset the session after a page lookup")
        return citations


def _add_pages(db_session, content, citations, texts, storage) -> list[dict[str, Any]]:
    candidates: dict[str, list[int]] = {}
    for citation in citations:
        if (citation.get("kind") or "kb_chunk") != "kb_chunk" or not _uuid(
            citation.get("source_id")
        ):
            continue
        pages = chunk_pages(citation.get("meta"))
        if pages:
            candidates[citation["key"]] = pages
    if not candidates:
        return citations

    by_key = {citation["key"]: citation for citation in citations}
    sources = _paged_sources(db_session, {_uuid(by_key[k]["source_id"]) for k in candidates})
    statements = claims(content)

    def paths_of(key: str) -> dict[int, str]:
        known = sources[_uuid(by_key[key]["source_id"])]
        return {page: known[page] for page in candidates[key] if page in known}

    unclear = {
        key
        for key, pages in candidates.items()
        if 1 < len(pages) <= MAX_PAGES_PER_CITATION and _uuid(by_key[key]["source_id"]) in sources
    }
    needed = {path for key in unclear for path in paths_of(key).values()}
    downloaded: dict[str, str] = {}
    if needed:
        if storage is None:
            from .storage import get_storage

            storage = get_storage()
        downloaded = _download(needed, storage)

    result = []
    for citation in citations:
        key = citation["key"]
        pages = candidates.get(key)
        if pages is None or _uuid(citation["source_id"]) not in sources:
            result.append(citation)
            continue
        said = statements.get(key, [])
        mentions: list[int | None]
        excerpts: dict[str, str] = {}
        if len(pages) == 1:
            mentions = [pages[0]] * len(said)
        else:
            page_texts = {
                page: downloaded[path]
                for page, path in (paths_of(key).items() if key in unclear else ())
                if path in downloaded
            }
            # A page that could not be read might be the right one.
            segments = (
                split_chunk(texts.get(key, ""), page_texts) if len(page_texts) == len(pages) else {}
            )
            mentions = [best_page(statement, segments) for statement in said]
            for statement, page in zip(said, mentions, strict=True):
                if page is not None and str(page) not in excerpts:
                    excerpts[str(page)] = _excerpt(statement, page_texts[page])
        exact = bool(mentions) and all(page is not None for page in mentions)
        details = {
            "page": pages[0] if len(pages) == 1 else next((p for p in mentions if p), None),
            "pages": sorted(set(mentions)) if exact else pages,
            "page_exact": exact or len(pages) == 1,
            "page_mentions": mentions,
        }
        if excerpts:
            details["page_excerpts"] = excerpts
        result.append(
            {**citation, **details, "meta": {**(citation.get("meta") or {}), META_KEY: details}}
        )
    return result


def lift_pages(citation: dict[str, Any]) -> dict[str, Any]:
    """Bring the stored pages of a citation back to where a live run has them."""
    meta = citation.get("meta")
    details = meta.get(META_KEY) if isinstance(meta, dict) else None
    if isinstance(details, dict):
        citation.update({field: details[field] for field in FIELDS if field in details})
    return citation
