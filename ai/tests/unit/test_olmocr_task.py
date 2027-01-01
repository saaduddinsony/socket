"""OlmOCR through the extraction TASK, not only the extractor.

Findings 1 and 3 from review were invisible to the extractor-only tests: whether the task
bills the pages actually read, flags a partly-read document, and — when nothing could be read —
fails the source and leaves an earlier extraction in place. These drive ``run_extraction`` and
``extract_source`` themselves.
"""

from __future__ import annotations

import asyncio

import fitz
import pytest
from unittest.mock import MagicMock
from types import SimpleNamespace

from agentic_project_service.tasks import extraction as ext_mod
from agentic_project_service.services import olmocr as olmocr_mod
from agentic_project_service.services.olmocr_extract import OlmOCRExtractionFailed


def _make_pdf(pages: int) -> bytes:
    doc = fitz.open()
    for i in range(pages):
        doc.new_page(width=612, height=792).insert_text((72, 144), f"page {i + 1}")
    data = doc.tobytes()
    doc.close()
    return data


class _Storage:
    def __init__(self, pdf: bytes):
        self._pdf = pdf
        self.uploaded: list[str] = []

    def download_to_file(self, storage_path, fileobj):
        fileobj.write(self._pdf)

    def upload(self, *, bucket_id, path, file_data, content_type):
        self.uploaded.append(path)
        return f"{bucket_id}/{path}"


_SOURCE = {
    "id": "src-1",
    "name": "d.pdf",
    "file_type": "application/pdf",
    "storage_path": "sources/d.pdf",
    "extraction_status": "pending",
    "metadata": {},
    "auto_metadata": {},
    "derivatives": {"markdown": [{"storage_path": "old/content.md"}]},
}


# --- through run_extraction ---------------------------------------------------

def test_run_extraction_raises_when_no_page_read(monkeypatch):
    monkeypatch.setattr(olmocr_mod, "is_configured", lambda: True)
    monkeypatch.setattr(olmocr_mod, "extract_page", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("down")))
    storage = _Storage(_make_pdf(2))
    with pytest.raises(OlmOCRExtractionFailed):
        asyncio.run(ext_mod.run_extraction(storage, dict(_SOURCE), "sources", extraction_model="olmocr"))


def test_run_extraction_partial_sets_billed_page_count(monkeypatch):
    monkeypatch.setattr(olmocr_mod, "is_configured", lambda: True)
    n = {"i": 0}

    def flaky(image_png, *, mime="image/png"):
        n["i"] += 1
        if n["i"] == 2:
            raise RuntimeError("hiccup")
        return f"ocr {n['i']}"

    monkeypatch.setattr(olmocr_mod, "extract_page", flaky)
    storage = _Storage(_make_pdf(3))
    _derivs, auto = asyncio.run(
        ext_mod.run_extraction(storage, dict(_SOURCE), "sources", extraction_model="olmocr")
    )
    assert auto["extraction_method"] == "olmocr_ocr"
    assert auto["pages_ocred"] == 2
    assert auto["page_count"] == 2  # billed pages, not the 3 total
    assert [f["page"] for f in auto["failed_pages"]] == [2]


def test_run_extraction_unconfigured_olmocr_falls_through(monkeypatch):
    # is_configured False -> the vendored chain runs instead of OlmOCR (never a hard error).
    monkeypatch.setattr(olmocr_mod, "is_configured", lambda: False)
    storage = _Storage(_make_pdf(1))
    _derivs, auto = asyncio.run(
        ext_mod.run_extraction(storage, dict(_SOURCE), "sources", extraction_model="olmocr")
    )
    assert auto["extraction_method"] != "olmocr_ocr"


# --- through extract_source (status + billing) --------------------------------

def _drive_task(monkeypatch, mock_db_session, *, auto=None, raises=None):
    monkeypatch.setattr(ext_mod, "get_source", lambda _: dict(_SOURCE))
    status_calls: list[tuple] = []
    result_calls: list[dict] = []
    monkeypatch.setattr(
        ext_mod, "update_source_status",
        lambda sid, st, msg=None, tid=None, **kw: status_calls.append((st, msg)) or True,
    )
    monkeypatch.setattr(
        ext_mod, "update_source_extraction_result",
        lambda sid, derivs, am, st, warn, **kw: result_calls.append({"status": st, "warn": warn}) or True,
    )
    monkeypatch.setattr(ext_mod, "_delete_replaced_derivatives", lambda *a, **k: None)
    storage = MagicMock()
    storage.object_size.return_value = 1024
    monkeypatch.setattr(ext_mod, "get_storage", lambda: storage)

    def run(coro):
        coro.close()
        if raises is not None:
            raise raises
        return ({}, auto)

    monkeypatch.setattr(ext_mod, "asyncio", SimpleNamespace(run=run))
    mock_db_session.execute.return_value.scalar.return_value = "extracting"
    ext_mod.extract_source.run(source_id="src-1", bucket_id="sources", extraction_model="olmocr")
    return status_calls, result_calls


def test_task_bills_pages_read_and_flags_missing_pages(monkeypatch, mock_db_session, recording_billing):
    auto = {
        "extraction_method": "olmocr_ocr",
        "page_count": 3,
        "char_count": 900,
        "failed_pages": [{"page": 2, "reason": "endpoint error: 502"}],
        "skipped_pages": [{"page": 7, "reason": "over the limit"}],
    }
    _status, result_calls = _drive_task(monkeypatch, mock_db_session, auto=auto)

    # Billed the pages actually read (page_count), not one-per-document.
    assert len(recording_billing.charges) == 1
    assert recording_billing.charges[0]["action"] == "ocr_pages"
    assert recording_billing.charges[0]["quantity"] == 3
    # Flagged for attention, naming the missing pages.
    assert result_calls[0]["status"] == "attention_required"
    assert "page(s)" in result_calls[0]["warn"]
    assert "2" in result_calls[0]["warn"] and "7" in result_calls[0]["warn"]


def test_task_all_fail_marks_failed_keeps_old_text_no_charge(
    monkeypatch, mock_db_session, recording_billing
):
    status_calls, result_calls = _drive_task(
        monkeypatch, mock_db_session,
        raises=OlmOCRExtractionFailed("OlmOCR read no pages of 2 attempted: 401"),
    )
    # Source failed with the reason; the result write (which would delete old text) never ran.
    assert ("failed", "OlmOCR read no pages of 2 attempted: 401") in [
        (st, msg) for st, msg in status_calls
    ]
    assert result_calls == []
    assert recording_billing.charges == []
