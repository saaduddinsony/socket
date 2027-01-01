"""Socket OlmOCR extractor: real page rendering (pypdfium2), stand-in for the OlmOCR HTTP call.

The render path (pypdfium2) is real; only ``olmocr.extract_page`` (the network call) is stubbed.
Test PDFs are built with PyMuPDF (fitz) as a fixture only — the extractor renders with pypdfium2.
"""

from __future__ import annotations

import asyncio

import fitz  # PyMuPDF — fixture authoring only; the extractor renders with pypdfium2
import pytest
from agentic.ingest.models import RawContent

from agentic_project_service.services import olmocr as olmocr_mod
from agentic_project_service.services import olmocr_extract
from agentic_project_service.services.olmocr_extract import (
    RENDER_LONGEST_SIDE,
    OlmOCRExtractionFailed,
    OlmOCRExtractor,
)


def _make_pdf(pages: int) -> bytes:
    doc = fitz.open()
    for i in range(pages):
        page = doc.new_page(width=612, height=792)
        page.insert_text((72, 144), f"page {i + 1} text")
    data = doc.tobytes()
    doc.close()
    return data


def _png_longest_side(png: bytes) -> int:
    assert png[:8] == b"\x89PNG\r\n\x1a\n"
    return max(int.from_bytes(png[16:20], "big"), int.from_bytes(png[20:24], "big"))


def _run(raw):
    return asyncio.run(OlmOCRExtractor().extract(raw))


def _pdf_raw(pages, sink=None):
    raw = RawContent(content=_make_pdf(pages), mime_type="application/pdf", source_uri="upload://d.pdf")
    if sink is not None:
        raw.metadata["page_image_sink"] = sink
    return raw


@pytest.fixture
def ok_pages(monkeypatch):
    seen: list[bytes] = []

    def fake(image_png: bytes, *, mime: str = "image/png") -> str:
        seen.append(image_png)
        return f"ocr text {len(seen)}"

    monkeypatch.setattr(olmocr_mod, "extract_page", fake)
    return seen


# --- happy path ---------------------------------------------------------------

def test_supports_pdf_and_images_not_text():
    assert olmocr_extract.supports("application/pdf")
    assert olmocr_extract.supports("image/png")
    assert not olmocr_extract.supports("text/plain")
    assert not olmocr_extract.supports(None)


def test_renders_each_page_at_1288_with_pypdfium2(ok_pages):
    _run(_pdf_raw(2))
    assert len(ok_pages) == 2
    for png in ok_pages:
        assert abs(_png_longest_side(png) - RENDER_LONGEST_SIDE) <= 1


def test_shape_method_and_billed_counts(ok_pages):
    result = _run(_pdf_raw(2))
    assert result.extraction_method == "olmocr_ocr"
    assert result.auto_metadata["pages"] == 2
    assert result.auto_metadata["pages_ocred"] == 2
    assert result.auto_metadata["page_count"] == 2  # billed pages = pages read
    assert result.auto_metadata["char_count"] == len("ocr text 1") + len("ocr text 2")
    assert "failed_pages" not in result.auto_metadata
    assert result.derivatives[0].type == "markdown"
    assert result.derivatives[0].get_text() == "ocr text 1\n\nocr text 2"


def test_page_images_to_sink(ok_pages):
    stored: list[int] = []
    result = _run(_pdf_raw(3, sink=lambda d: stored.append(d.page)))
    assert stored == [1, 2, 3]
    assert not [d for d in result.derivatives if d.type == "image"]


def test_single_image_passthrough(ok_pages):
    raw = RawContent(content=b"\x89PNG-bytes", mime_type="image/png", source_uri="upload://p.png")
    result = _run(raw)
    assert ok_pages == [b"\x89PNG-bytes"]  # not re-rendered
    assert result.auto_metadata["page_count"] == 1


# --- a failed page names itself; the document goes on -------------------------

def test_one_failing_page_recorded_rest_extract(monkeypatch):
    n = {"i": 0}

    def flaky(image_png, *, mime="image/png"):
        n["i"] += 1
        if n["i"] == 2:
            raise RuntimeError("hiccup")
        return f"ocr {n['i']}"

    monkeypatch.setattr(olmocr_mod, "extract_page", flaky)
    result = _run(_pdf_raw(3))
    assert result.auto_metadata["pages_ocred"] == 2
    assert result.auto_metadata["page_count"] == 2
    assert [f["page"] for f in result.auto_metadata["failed_pages"]] == [2]
    assert [d.page for d in result.derivatives if d.type == "page_text"] == [1, 3]


def test_truncated_page_recorded_not_half(monkeypatch):
    n = {"i": 0}

    def maybe_trunc(image_png, *, mime="image/png"):
        n["i"] += 1
        if n["i"] == 1:
            raise olmocr_mod.OlmOCRPageTruncated("cut off")
        return "ocr 2"

    monkeypatch.setattr(olmocr_mod, "extract_page", maybe_trunc)
    result = _run(_pdf_raw(2))
    assert result.auto_metadata["pages_ocred"] == 1
    assert "cut off by the token limit" in result.auto_metadata["failed_pages"][0]["reason"]


# --- no page read at all -> raise so the task fails and old text stays ---------

def test_all_pages_fail_raises(monkeypatch):
    monkeypatch.setattr(olmocr_mod, "extract_page", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("down")))
    with pytest.raises(OlmOCRExtractionFailed):
        _run(_pdf_raw(2))


def test_not_configured_raises(monkeypatch):
    def boom(*a, **k):
        raise olmocr_mod.OlmOCRNotConfigured("no endpoint")

    monkeypatch.setattr(olmocr_mod, "extract_page", boom)
    with pytest.raises(OlmOCRExtractionFailed):
        _run(_pdf_raw(1))


# --- early stop ---------------------------------------------------------------

def test_auth_error_stops_at_once(monkeypatch):
    n = {"i": 0}

    def auth_on_2(image_png, *, mime="image/png"):
        n["i"] += 1
        if n["i"] == 1:
            return "ocr 1"
        raise olmocr_mod.OlmOCRAuthError(401)

    monkeypatch.setattr(olmocr_mod, "extract_page", auth_on_2)
    result = _run(_pdf_raw(4))  # page 1 reads, page 2 = 401, pages 3-4 skipped
    assert result.auto_metadata["pages_ocred"] == 1
    assert [f["page"] for f in result.auto_metadata["failed_pages"]] == [2]
    assert [s["page"] for s in result.auto_metadata["skipped_pages"]] == [3, 4]
    assert "stopped" in result.auto_metadata["skipped_pages"][0]["reason"]


def test_transient_run_stops_after_the_limit(monkeypatch):
    monkeypatch.setattr(olmocr_extract, "MAX_CONSECUTIVE_FAILURES", 2)
    n = {"i": 0}

    def ok_then_transient(image_png, *, mime="image/png"):
        n["i"] += 1
        if n["i"] == 1:
            return "ocr 1"
        raise olmocr_mod.OlmOCRTransientError("502", retry_after=0)

    monkeypatch.setattr(olmocr_mod, "extract_page", ok_then_transient)
    result = _run(_pdf_raw(5))  # page1 ok; pages2,3 transient (x2 with retry) -> stop; 4,5 skipped
    assert result.auto_metadata["pages_ocred"] == 1
    assert [f["page"] for f in result.auto_metadata["failed_pages"]] == [2, 3]
    assert [s["page"] for s in result.auto_metadata["skipped_pages"]] == [4, 5]


def test_transient_then_success_is_one_retry(monkeypatch):
    calls = {"i": 0}

    def transient_once(image_png, *, mime="image/png"):
        calls["i"] += 1
        if calls["i"] == 1:
            raise olmocr_mod.OlmOCRTransientError("429", retry_after=0)
        return "ocr after retry"

    monkeypatch.setattr(olmocr_mod, "extract_page", transient_once)
    result = _run(_pdf_raw(1))
    assert result.auto_metadata["pages_ocred"] == 1
    assert "failed_pages" not in result.auto_metadata


# --- limits -------------------------------------------------------------------

def test_page_limit_skips_rest(monkeypatch, ok_pages):
    monkeypatch.setattr(olmocr_extract, "MAX_PAGES", 1)
    result = _run(_pdf_raw(3))
    assert result.auto_metadata["pages_ocred"] == 1
    assert [s["page"] for s in result.auto_metadata["skipped_pages"]] == [2, 3]
    assert "limit" in result.auto_metadata["skipped_pages"][0]["reason"]


def test_time_budget_past_reads_nothing_and_raises(monkeypatch, ok_pages):
    monkeypatch.setattr(olmocr_extract, "DOC_TIME_BUDGET_SECONDS", -1.0)
    with pytest.raises(OlmOCRExtractionFailed):  # every page skipped -> nothing read
        _run(_pdf_raw(2))


def test_oversize_image_reads_nothing_and_raises(monkeypatch, ok_pages):
    monkeypatch.setattr(olmocr_extract, "MAX_IMAGE_BYTES", 10)
    with pytest.raises(OlmOCRExtractionFailed):
        _run(_pdf_raw(1))
    assert ok_pages == []  # never sent to the endpoint


def test_render_failure_is_a_per_page_failure(monkeypatch):
    monkeypatch.setattr(olmocr_mod, "extract_page", lambda *a, **k: "ocr")
    real = olmocr_extract._render_page

    def render(doc, index0):
        if index0 == 0:
            raise RuntimeError("bad page")
        return real(doc, index0)

    monkeypatch.setattr(olmocr_extract, "_render_page", render)
    result = _run(_pdf_raw(2))
    assert result.auto_metadata["pages_ocred"] == 1
    assert result.auto_metadata["failed_pages"][0]["page"] == 1
    assert "render failed" in result.auto_metadata["failed_pages"][0]["reason"]


def test_unsupported_mime_raises():
    raw = RawContent(content=b"x", mime_type="text/plain", source_uri="upload://d.txt")
    with pytest.raises(ValueError, match="cannot extract"):
        _run(raw)


def test_menu_lists_olmocr():
    from agentic_project_service.services.settings_registry import EXTRACTION_METHOD_CHOICES

    assert "olmocr" in EXTRACTION_METHOD_CHOICES
