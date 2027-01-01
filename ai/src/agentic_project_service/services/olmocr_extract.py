"""Socket: extract a document with OlmOCR, a page at a time.

The vendored ingest PDF extractor handles the OCR providers it knows (Mistral, PaddleOCR, LightOn).
OlmOCR is Socket's own, so when a project chooses it (and it is configured) ``tasks/extraction.py``
routes to the extractor here, which renders each page with pypdfium2 and OCRs it through the
documented OlmOCR serving contract (``services/olmocr.extract_page``), then hands back the same
derivatives the other OCR methods produce: page images through the engine's page-image sink, one
``page_text`` derivative per page, and a combined ``markdown`` derivative. No change to the vendored
library.

Rendering is pypdfium2 (Apache/BSD), not the vendored library's PyMuPDF (AGPL): this is the one OCR
path Socket owns end to end, so it also keeps PyMuPDF out of it. pypdfium2 is not safe across
threads and the service renders on a thread pool, so one lock guards every pypdfium2 call.

A failed page does not lose a document that was partly read: each document is bounded (a page cap, a
per-page image-size cap, a time budget) and a page that can't be rendered, is too large, is cut off
by the token limit, or whose OCR call fails is recorded by its page number in ``auto_metadata``
while the rest goes on — the task then marks the source ``attention_required`` and names the pages.
But a document where NO page could be read raises ``OlmOCRExtractionFailed`` (the task marks the
source failed with the reason and keeps any earlier text), and the run stops early: a 401/403/404 or
a bad endpoint ends it at once, and a run of transient failures (connection, 429, 5xx), each after
one short retry that respects Retry-After, ends it after OLMOCR_MAX_CONSECUTIVE_FAILURES in a row.
"""

from __future__ import annotations

import io
import logging
import os
import time
from datetime import UTC, datetime
from typing import ClassVar

from agentic.ingest.extractor.base import Extractor
from agentic.ingest.models import Derivative, ExtractionResult, RawContent

from . import olmocr
from .outbound import AddressNotAllowed
from .pdfium_lock import PDFIUM_LOCK

logger = logging.getLogger(__name__)

# OlmOCR renders a page with its longest side at this many pixels (the model card's render step).
RENDER_LONGEST_SIDE = 1288

# Per-document bounds (an operator can raise them).
MAX_PAGES = int(os.environ.get("OLMOCR_MAX_PAGES", "500"))
MAX_IMAGE_BYTES = int(os.environ.get("OLMOCR_MAX_IMAGE_BYTES", str(16 * 1024 * 1024)))
DOC_TIME_BUDGET_SECONDS = float(os.environ.get("OLMOCR_DOC_TIMEOUT_SECONDS", "1800"))
MAX_CONSECUTIVE_FAILURES = int(os.environ.get("OLMOCR_MAX_CONSECUTIVE_FAILURES", "5"))
RETRY_BACKOFF_CAP_SECONDS = float(os.environ.get("OLMOCR_RETRY_BACKOFF_CAP_SECONDS", "30"))

_PDF_MIME = "application/pdf"
_IMAGE_MIMES = ("image/png", "image/jpeg", "image/jpg", "image/webp")

# pypdfium2 is not thread-safe; one shared lock (services.pdfium_lock) serialises every pypdfium2
# call in the process — this renderer and the PyMuPDF-replacement shim alike.
_PDFIUM_LOCK = PDFIUM_LOCK


class OlmOCRExtractionFailed(Exception):
    """No page of the document could be read, so there is nothing to store. Raised so the task
    marks the source failed with this reason and leaves any earlier extraction in place."""


def _render_page(doc, index0: int) -> bytes:
    """Render one already-open page (0-based) to PNG at RENDER_LONGEST_SIDE. Holds _PDFIUM_LOCK."""
    page = doc[index0]
    try:
        width, height = page.get_size()
        scale = RENDER_LONGEST_SIDE / (max(width, height) or 1.0)
        bitmap = page.render(scale=scale)
        try:
            pil = bitmap.to_pil()
        finally:
            bitmap.close()
        buf = io.BytesIO()
        pil.save(buf, format="PNG")
        return buf.getvalue()
    finally:
        page.close()


def _ocr_one_page(image_bytes: bytes, mime: str) -> str:
    """OCR one page, with a single short retry on a transient error (respecting Retry-After).
    A second transient error propagates so the caller can count it toward the stop limit."""
    try:
        return olmocr.extract_page(image_bytes, mime=mime)
    except olmocr.OlmOCRTransientError as e:
        delay = e.retry_after if e.retry_after is not None else 1.0
        time.sleep(min(max(delay, 0.0), RETRY_BACKOFF_CAP_SECONDS))
        return olmocr.extract_page(image_bytes, mime=mime)


class OlmOCRExtractor(Extractor):
    """Render each page with pypdfium2 and OCR it with OlmOCR, producing the standard derivatives."""

    name: ClassVar[str] = olmocr.OLMOCR_RESULT_METHOD  # "olmocr_ocr"
    supported_types: ClassVar[list[str]] = [_PDF_MIME, *_IMAGE_MIMES]

    async def extract(self, raw: RawContent) -> ExtractionResult:
        sink = raw.metadata.get("page_image_sink")
        is_pdf = raw.mime_type == _PDF_MIME
        if not is_pdf and raw.mime_type not in _IMAGE_MIMES:
            raise ValueError(f"OlmOCR cannot extract {raw.mime_type!r}")

        doc = None
        if is_pdf:
            import pypdfium2 as pdfium

            with _PDFIUM_LOCK:
                doc = pdfium.PdfDocument(raw.content)
                total_pages = len(doc)
        else:
            total_pages = 1

        deadline = time.monotonic() + DOC_TIME_BUDGET_SECONDS
        derivatives: list[Derivative] = []
        page_texts: list[str] = []
        failed_pages: list[dict] = []
        skipped_pages: list[dict] = []
        ocred = 0
        char_count = 0
        consecutive_failures = 0
        stop_reason: str | None = None

        try:
            for page_no in range(1, total_pages + 1):
                if stop_reason:
                    skipped_pages.append({"page": page_no, "reason": stop_reason})
                    continue
                if page_no > MAX_PAGES:
                    skipped_pages.append({"page": page_no, "reason": f"over the {MAX_PAGES}-page limit"})
                    continue
                if time.monotonic() > deadline:
                    skipped_pages.append({"page": page_no, "reason": "document time budget reached"})
                    continue

                # Render (pypdfium2 for a PDF, under the lock; an image input is already the page).
                try:
                    if is_pdf:
                        with _PDFIUM_LOCK:
                            image_bytes = _render_page(doc, page_no - 1)
                        mime = "image/png"
                    else:
                        image_bytes, mime = raw.content, raw.mime_type
                except Exception as e:
                    logger.warning("OlmOCR: page %d could not be rendered: %s", page_no, e)
                    failed_pages.append({"page": page_no, "reason": f"render failed: {type(e).__name__}"})
                    continue

                if len(image_bytes) > MAX_IMAGE_BYTES:
                    failed_pages.append(
                        {"page": page_no, "reason": f"rendered image over {MAX_IMAGE_BYTES} bytes"}
                    )
                    continue

                image_deriv = Derivative(type="image", content=image_bytes, format="png", page=page_no)
                if callable(sink):
                    sink(image_deriv)
                else:
                    derivatives.append(image_deriv)

                # OCR the page.
                try:
                    text = _ocr_one_page(image_bytes, mime)
                except olmocr.OlmOCRPageTruncated:
                    logger.warning("OlmOCR: page %d was cut off by the token limit", page_no)
                    failed_pages.append({"page": page_no, "reason": "answer cut off by the token limit"})
                    consecutive_failures = 0  # the server answered; not a connectivity failure
                    continue
                except (olmocr.OlmOCRAuthError, olmocr.OlmOCRNotConfigured, AddressNotAllowed) as e:
                    # No retry will help (wrong key/path, or a refused endpoint): stop the document.
                    stop_reason = f"stopped at page {page_no}: {e}"
                    logger.warning("OlmOCR: %s", stop_reason)
                    failed_pages.append({"page": page_no, "reason": str(e)})
                    continue
                except olmocr.OlmOCRTransientError as e:
                    consecutive_failures += 1
                    failed_pages.append({"page": page_no, "reason": f"endpoint error: {e}"})
                    if consecutive_failures >= MAX_CONSECUTIVE_FAILURES:
                        stop_reason = (
                            f"stopped after {consecutive_failures} endpoint failures in a row "
                            f"(last at page {page_no}): {e}"
                        )
                        logger.warning("OlmOCR: %s", stop_reason)
                    continue
                except Exception as e:
                    logger.warning("OlmOCR: page %d OCR failed: %s", page_no, e)
                    failed_pages.append({"page": page_no, "reason": f"OCR call failed: {type(e).__name__}"})
                    consecutive_failures = 0
                    continue

                page_texts.append(text)
                char_count += len(text)
                derivatives.append(Derivative(type="page_text", content=text, format="plain", page=page_no))
                ocred += 1
                consecutive_failures = 0
        finally:
            if doc is not None:
                with _PDFIUM_LOCK:
                    doc.close()

        # No page read at all: nothing to store. Raise so the task fails the source with a clear
        # reason and _delete_replaced_derivatives never runs — an earlier good extraction stays.
        if ocred == 0:
            reason = stop_reason or (failed_pages[0]["reason"] if failed_pages else "no pages could be read")
            raise OlmOCRExtractionFailed(
                f"OlmOCR read no pages of {total_pages} attempted: {reason}"
            )

        combined = "\n\n".join(t for t in page_texts if t).strip()
        # Primary text first, so get_primary_text() and the content.md derivative are the document.
        derivatives.insert(0, Derivative(type="markdown", content=combined, format="md"))

        auto_metadata = {
            "pages": total_pages,
            "pages_ocred": ocred,
            "page_count": ocred,  # billed pages = pages actually read
            "char_count": char_count,
        }
        if failed_pages:
            auto_metadata["failed_pages"] = failed_pages
        if skipped_pages:
            auto_metadata["skipped_pages"] = skipped_pages

        if failed_pages or skipped_pages:
            logger.warning(
                "OlmOCR extracted %d of %d page(s) from %s; %d failed, %d skipped",
                ocred, total_pages, raw.source_uri, len(failed_pages), len(skipped_pages),
            )
        else:
            logger.info("OlmOCR extracted %d page(s) from %s", total_pages, raw.source_uri)

        return ExtractionResult(
            source_uri=raw.source_uri,
            mime_type=raw.mime_type,
            derivatives=derivatives,
            auto_metadata=auto_metadata,
            extraction_method=olmocr.OLMOCR_RESULT_METHOD,
            extracted_at=datetime.now(UTC),
        )


def supports(mime_type: str | None) -> bool:
    """Whether the project's chosen OlmOCR method can read this MIME type."""
    return mime_type == _PDF_MIME or mime_type in _IMAGE_MIMES
