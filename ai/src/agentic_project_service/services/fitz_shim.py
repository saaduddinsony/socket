"""A drop-in stand-in for the small slice of PyMuPDF (``fitz``) the vendored extractor uses.

PyMuPDF is AGPL-3.0 (or a paid Artifex licence), which Socket can't ship. The vendored
``agentic.ingest.extractor.pdf`` imports ``fitz`` lazily in a handful of places — to count pages,
to split a PDF into page-range sub-PDFs for chunked OCR, to render page images, and for the local
``fitz`` text method. This module implements exactly that surface over **pypdfium2**
(Apache-2.0 / BSD-3-Clause) — render, split, count AND page text — and ``install()`` registers it as
``sys.modules["fitz"]`` so every ``import fitz`` in the vendored code resolves here instead. The real
PyMuPDF is not installed.

Page text comes from pypdfium2's own text layer: on PDFs made by real software it returns Arabic in
logical order and Bengali with its conjuncts and vowel signs intact, where pdfplumber reverses Arabic
and drops Bengali to ``(cid:N)``. **pdfplumber** (MIT, pure-Python) is kept only as a fallback for a
page pypdfium2 finds no text on.

Only what pdf.py uses is implemented; anything else raises ``AttributeError`` loudly rather than
silently misbehaving. Every pypdfium2 call goes through the one shared lock in
``services.pdfium_lock`` — the same lock the OlmOCR renderer takes — because pypdfium2 is not
thread-safe.
"""

from __future__ import annotations

import builtins
import io
import logging
import math
import sys

import pypdfium2 as pdfium

from .pdfium_lock import PDFIUM_LOCK

logger = logging.getLogger(__name__)

# A page's text is read in slices of this many characters and joined, so a single
# get_text_range call never silently caps a very dense page.
_TEXT_CHUNK = 8000


# A rendered page is width*height*4 bytes in memory. At a fixed 150 dpi a normal page is small
# (A0, the largest ISO sheet, is ~35 MP), but a PDF may declare a page of any size: a 200-inch
# (14,400 pt) page would render to ~900 MP, billions of bytes, and take the worker down. (PyMuPDF
# had no cap here either.) So cap the rendered area well above any real page and scale the zoom down
# past it — A0 at 150 dpi still renders in full.
MAX_RENDER_PIXELS = 40_000_000


def _clamp_zoom(zoom: float, width_pt: float, height_pt: float, page_no: int) -> float:
    """Reduce zoom so width*height in pixels stays under MAX_RENDER_PIXELS; log when it bites."""
    if width_pt <= 0 or height_pt <= 0 or zoom <= 0:
        return zoom
    want = (width_pt * zoom) * (height_pt * zoom)
    if want <= MAX_RENDER_PIXELS:
        return zoom
    scaled = zoom * math.sqrt(MAX_RENDER_PIXELS / want)
    logger.warning(
        "fitz shim: page %d is %.0fx%.0f pt; clamping render zoom %.4f -> %.4f to stay under "
        "%d pixels",
        page_no,
        width_pt,
        height_pt,
        zoom,
        scaled,
        MAX_RENDER_PIXELS,
    )
    return scaled


class Matrix:
    """``fitz.Matrix(zoom_x, zoom_y)``. The extractor only ever sets a uniform zoom."""

    def __init__(self, a: float, d: float):
        self.a = float(a)
        self.d = float(d)


class Pixmap:
    """What ``page.get_pixmap(...)`` returns: a rendered page the caller turns into PNG bytes."""

    def __init__(self, png: bytes, width: int, height: int):
        self._png = png
        self.width = width
        self.height = height

    def tobytes(self, output: str = "png") -> bytes:
        return self._png


class _Page:
    def __init__(self, doc: "Document", number: int):
        self._doc = doc
        self.number = number  # 0-indexed, as fitz reports it

    def get_pixmap(self, matrix: Matrix | None = None, alpha: bool = False) -> Pixmap:
        zoom = matrix.a if matrix is not None else 1.0
        with PDFIUM_LOCK:  # open, render and close the page while holding the lock (pypdfium2 is
            page = self._doc._pdf[self.number]  # not thread-safe; a finalizer must not close off-lock)
            try:
                width_pt, height_pt = page.get_size()
                zoom = _clamp_zoom(zoom, width_pt, height_pt, self.number)
                bitmap = page.render(scale=zoom)
                try:
                    pil = bitmap.to_pil()
                finally:
                    bitmap.close()
            finally:
                page.close()
        if pil.mode != "RGB":  # alpha is dropped: the extractor always renders alpha=False
            pil = pil.convert("RGB")
        buf = io.BytesIO()
        pil.save(buf, format="PNG")
        return Pixmap(buf.getvalue(), pil.width, pil.height)

    def get_text(self, kind: str = "text"):
        text = self._doc._page_text(self.number)
        if kind == "blocks":
            # fitz block tuple: (x0, y0, x1, y1, text, block_no, block_type); block_type 0 = text.
            # The page's text comes back as one block, not fitz's per-block boxes. pdf.py only reads
            # block[4] (text) and block[6] == 0, so this is faithful to what it uses; the geometry it
            # ignores is zeroed.
            return [(0.0, 0.0, 0.0, 0.0, text, 0, 0)] if text else []
        return text


class Document:
    """What ``fitz.open(...)`` returns. Opened from bytes for reading, or empty for building a
    page-range sub-PDF via ``insert_pdf`` + ``tobytes``/``save``."""

    def __init__(self, data: bytes | None = None):
        with PDFIUM_LOCK:
            self._pdf = pdfium.PdfDocument(data) if data is not None else pdfium.PdfDocument.new()
        self._data = data
        self._plumber = None  # lazily opened pdfplumber doc for text; False once it has failed
        self._closed = False

    def __len__(self) -> int:
        with PDFIUM_LOCK:
            return len(self._pdf)

    def __iter__(self):
        for i in range(len(self)):
            yield _Page(self, i)

    # --- page text ---
    # pypdfium2's text layer is primary: on real-software PDFs it returns Arabic in logical order and
    # Bengali with its conjuncts and vowel signs intact, where pdfplumber reverses Arabic and drops
    # Bengali to (cid:N). pdfplumber is only a fallback for a page pypdfium2 yields nothing for.
    def _plumber_doc(self):
        if self._plumber is None and self._data is not None:
            try:
                import pdfplumber

                self._plumber = pdfplumber.open(io.BytesIO(self._data))
            except Exception:
                self._plumber = False  # encrypted/malformed: no fallback available
        return self._plumber or None

    def _page_text(self, number: int) -> str:
        with PDFIUM_LOCK:  # open page + textpage, read, and close both while holding the lock
            page = self._pdf[number]
            try:
                textpage = page.get_textpage()
                try:
                    total = textpage.count_chars()
                    if total <= 0:
                        text = ""
                    else:
                        # Read the whole page in slices and join, so a very dense page is never
                        # silently capped by one get_text_range call.
                        parts = []
                        i = 0
                        while i < total:
                            count = min(_TEXT_CHUNK, total - i)
                            parts.append(textpage.get_text_range(index=i, count=count) or "")
                            i += count
                        text = "".join(parts)
                        if len(text) < total:  # PDFium saw fewer chars than it counted
                            logger.warning(
                                "fitz_shim: page %d returned %d chars but count_chars reported %d",
                                number, len(text), total,
                            )
                finally:
                    textpage.close()
            finally:
                page.close()
        if text.strip():
            return text
        pl = self._plumber_doc()  # only when pypdfium2 found no text on this page
        if pl is not None:
            try:
                return pl.pages[number].extract_text() or ""
            except Exception:
                pass
        return text

    # --- building a sub-PDF ---
    def insert_pdf(self, src: "Document", from_page: int = 0, to_page: int | None = None) -> None:
        with PDFIUM_LOCK:
            last = (len(src._pdf) - 1) if to_page is None else to_page
            self._pdf.import_pages(src._pdf, pages=list(range(from_page, last + 1)))

    def tobytes(self) -> bytes:
        buf = io.BytesIO()
        with PDFIUM_LOCK:
            self._pdf.save(buf)
        return buf.getvalue()

    def save(self, path) -> None:
        data = self.tobytes()
        with builtins.open(path, "wb") as fh:  # not this module's open()
            fh.write(data)

    def close(self) -> None:
        if self._closed:  # a second close() is harmless
            return
        self._closed = True
        if self._plumber:
            try:
                self._plumber.close()
            except Exception:
                pass
        with PDFIUM_LOCK:
            self._pdf.close()


def open(stream: bytes | None = None, filetype: str | None = None, **kwargs):  # noqa: A001
    """``fitz.open(stream=..., filetype="pdf")`` for reading, or ``fitz.open()`` for building."""
    return Document(stream)


def install() -> None:
    """Register this shim as ``fitz`` and ``pymupdf`` so the vendored extractor uses pypdfium2 +
    pdfplumber in place of PyMuPDF. Idempotent. Call once at start-up, before any extraction runs."""
    module = sys.modules[__name__]
    sys.modules["fitz"] = module
    sys.modules["pymupdf"] = module
