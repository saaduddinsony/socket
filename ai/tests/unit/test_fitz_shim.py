"""The PyMuPDF-replacement shim (services.fitz_shim) over pypdfium2 + pdfplumber.

No dependency on real PyMuPDF: the fixture is a static 3-page PDF (pages read "page N
unique-token-N"), so these stay green after PyMuPDF is uninstalled.
"""

from __future__ import annotations

import base64

from agentic_project_service.services import fitz_shim as fz

# A 3-page PDF; page i reads "page i unique-token-i". Authored once, embedded so the test needs no
# PDF author at run time.
_PDF_B64 = (
    "JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjcuMgoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAw"
    "IFIvSW5mbzw8L1Byb2R1Y2VyKE11UERGIDEuMjcuMik+Pj4+CmVuZG9iagoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0NvdW50IDMv"
    "S2lkc1s0IDAgUiA4IDAgUiAxMSAwIFJdPj4KZW5kb2JqCgozIDAgb2JqCjw8L0ZvbnQ8PC9oZWx2IDUgMCBSPj4+PgplbmRvYmoK"
    "CjQgMCBvYmoKPDwvVHlwZS9QYWdlL01lZGlhQm94WzAgMCA2MTIgNzkyXS9Sb3RhdGUgMC9SZXNvdXJjZXMgMyAwIFIvUGFyZW50"
    "IDIgMCBSL0NvbnRlbnRzWzYgMCBSXT4+CmVuZG9iagoKNSAwIG9iago8PC9UeXBlL0ZvbnQvU3VidHlwZS9UeXBlMS9CYXNlRm9u"
    "dC9IZWx2ZXRpY2EvRW5jb2RpbmcvV2luQW5zaUVuY29kaW5nPj4KZW5kb2JqCgo2IDAgb2JqCjw8L0xlbmd0aCA5MD4+CnN0cmVh"
    "bQoKcQpCVAoxIDAgMCAxIDcyIDY0OCBUbQovaGVsdiAxMiBUZiBbPDcwNjE2NzY1MjAzMTIwNzU2ZTY5NzE3NTY1MmQ3NDZmNmI2"
    "NTZlMmQzMT5dVEoKRVQKUQoKZW5kc3RyZWFtCmVuZG9iagoKNyAwIG9iago8PC9Gb250PDwvaGVsdiA1IDAgUj4+Pj4KZW5kb2Jq"
    "Cgo4IDAgb2JqCjw8L1R5cGUvUGFnZS9NZWRpYUJveFswIDAgNjEyIDc5Ml0vUm90YXRlIDAvUmVzb3VyY2VzIDcgMCBSL1BhcmVu"
    "dCAyIDAgUi9Db250ZW50c1s5IDAgUl0+PgplbmRvYmoKCjkgMCBvYmoKPDwvTGVuZ3RoIDkwPj4Kc3RyZWFtCgpxCkJUCjEgMCAw"
    "IDEgNzIgNjQ4IFRtCi9oZWx2IDEyIFRmIFs8NzA2MTY3NjUyMDMyMjA3NTZlNjk3MTc1NjUyZDc0NmY2YjY1NmUyZDMyPl1USgpF"
    "VApRCgplbmRzdHJlYW0KZW5kb2JqCgoxMCAwIG9iago8PC9Gb250PDwvaGVsdiA1IDAgUj4+Pj4KZW5kb2JqCgoxMSAwIG9iago8"
    "PC9UeXBlL1BhZ2UvTWVkaWFCb3hbMCAwIDYxMiA3OTJdL1JvdGF0ZSAwL1Jlc291cmNlcyAxMCAwIFIvUGFyZW50IDIgMCBSL0Nv"
    "bnRlbnRzWzEyIDAgUl0+PgplbmRvYmoKCjEyIDAgb2JqCjw8L0xlbmd0aCA5MD4+CnN0cmVhbQoKcQpCVAoxIDAgMCAxIDcyIDY0"
    "OCBUbQovaGVsdiAxMiBUZiBbPDcwNjE2NzY1MjAzMzIwNzU2ZTY5NzE3NTY1MmQ3NDZmNmI2NTZlMmQzMz5dVEoKRVQKUQoKZW5k"
    "c3RyZWFtCmVuZG9iagoKeHJlZgowIDEzCjAwMDAwMDAwMDAgNjU1MzUgZiAKMDAwMDAwMDA0MiAwMDAwMCBuIAowMDAwMDAwMTIw"
    "IDAwMDAwIG4gCjAwMDAwMDAxODUgMDAwMDAgbiAKMDAwMDAwMDIyNiAwMDAwMCBuIAowMDAwMDAwMzMzIDAwMDAwIG4gCjAwMDAw"
    "MDA0MjIgMDAwMDAgbiAKMDAwMDAwMDU2MSAwMDAwMCBuIAowMDAwMDAwNjAyIDAwMDAwIG4gCjAwMDAwMDA3MDkgMDAwMDAgbiAK"
    "MDAwMDAwMDg0OCAwMDAwMCBuIAowMDAwMDAwODkwIDAwMDAwIG4gCjAwMDAwMDEwMDAgMDAwMDAgbiAKCnRyYWlsZXIKPDwvU2l6"
    "ZSAxMy9Sb290IDEgMCBSL0lEWzwwQzA2QzM5ODQ3NEVDMjk4MTdDMzg0MThDMkJBQzM5Nj48QTE0NzE2NEI1MERGNTcxMzE4MDM2"
    "OENBMjEwRjc5NzQ+XT4+CnN0YXJ0eHJlZgoxMTQwCiUlRU9GCg=="
)
PDF = base64.b64decode(_PDF_B64)


def test_open_and_count():
    doc = fz.open(stream=PDF, filetype="pdf")
    try:
        assert len(doc) == 3
        assert [p.number for p in doc] == [0, 1, 2]
    finally:
        doc.close()


def test_page_text_recovers_tokens():
    doc = fz.open(stream=PDF)
    try:
        for i, page in enumerate(doc):
            assert f"unique-token-{i + 1}" in page.get_text("text")
    finally:
        doc.close()


def test_get_text_blocks_shape():
    doc = fz.open(stream=PDF)
    try:
        blocks = list(doc)[0].get_text("blocks")
        assert blocks and len(blocks[0]) >= 7
        assert blocks[0][6] == 0  # text block
        assert "unique-token-1" in blocks[0][4]
    finally:
        doc.close()


def test_get_pixmap_is_png():
    doc = fz.open(stream=PDF)
    try:
        pix = list(doc)[0].get_pixmap(matrix=fz.Matrix(150 / 72, 150 / 72), alpha=False)
        png = pix.tobytes("png")
        assert png[:8] == b"\x89PNG\r\n\x1a\n"
        assert pix.width > 0 and pix.height > 0
    finally:
        doc.close()


def test_an_a0_page_renders_in_full_at_150_dpi():
    # A0 (2384 x 3370 pt) at 150 dpi is ~35 MP — under the cap, so it renders at full resolution.
    from tests.support.pdfgen import make_sized_pdf

    doc = fz.open(stream=make_sized_pdf(2384, 3370))
    try:
        pix = list(doc)[0].get_pixmap(matrix=fz.Matrix(150 / 72, 150 / 72), alpha=False)
        assert pix.width * pix.height > 30_000_000  # rendered in full, not clamped
        assert pix.width * pix.height <= fz.MAX_RENDER_PIXELS
    finally:
        doc.close()


def test_a_huge_page_is_clamped_not_rendered_whole(caplog):
    # A 200-inch (14,400 pt) page would be ~900 MP (gigabytes) at 150 dpi; it must be scaled down to
    # stay under the cap instead of taking the worker down.
    import logging

    from tests.support.pdfgen import make_sized_pdf

    doc = fz.open(stream=make_sized_pdf(14400, 14400))
    try:
        with caplog.at_level(logging.WARNING, logger="agentic_project_service.services.fitz_shim"):
            pix = list(doc)[0].get_pixmap(matrix=fz.Matrix(150 / 72, 150 / 72), alpha=False)
        # Well under the 900 MP it would have been, and under the cap (a pixel of rounding slack).
        assert pix.width < 7000 and pix.height < 7000
        assert pix.width * pix.height <= fz.MAX_RENDER_PIXELS * 1.01
        assert any("clamping render zoom" in r.message for r in caplog.records)
    finally:
        doc.close()


def test_insert_pdf_builds_subrange():
    src = fz.open(stream=PDF)
    builder = fz.open()
    try:
        builder.insert_pdf(src, from_page=1, to_page=2)
        sub = builder.tobytes()
    finally:
        builder.close()
        src.close()
    sdoc = fz.open(stream=sub)
    try:
        assert len(sdoc) == 2
        text = "\n".join(p.get_text("text") for p in sdoc)
        assert "unique-token-2" in text and "unique-token-3" in text
        assert "unique-token-1" not in text
    finally:
        sdoc.close()


def test_save_writes_reopenable_file(tmp_path):
    src = fz.open(stream=PDF)
    builder = fz.open()
    try:
        builder.insert_pdf(src)  # all pages
        out = tmp_path / "copy.pdf"
        builder.save(str(out))
    finally:
        builder.close()
        src.close()
    assert out.exists()
    reopened = fz.open(stream=out.read_bytes())
    try:
        assert len(reopened) == 3
    finally:
        reopened.close()


def test_dense_page_above_the_slice_is_read_whole():
    """A page with more characters than one get_text_range slice must come back whole — the text is
    read in slices keyed on count_chars and joined, so nothing is silently capped."""
    from tests.support.pdfgen import make_lines_page_pdf

    lines = [f"line {i} the quick brown fox jumps over the lazy dog 0123456789" for i in range(1200)]
    pdf = make_lines_page_pdf(lines)
    doc = fz.open(stream=pdf)
    try:
        text = list(doc)[0].get_text("text")
    finally:
        doc.close()
    assert len(text) > 40000  # well past a single 8000-char slice and past PDFium's 32767 ceiling
    assert "line 0 " in text and "line 1199 " in text  # first and last runs both present


def test_recovers_arabic_and_bengali_from_a_real_pdf():
    """A PDF made by real software (LibreOffice) from real Arabic and Bengali text. pypdfium2 (the
    shim's primary text backend) returns Arabic in logical order and Bengali with its conjuncts and
    vowel signs intact; pdfplumber reversed the Arabic and dropped the Bengali to (cid:N), which is
    why the shim reads text with pypdfium2 first. Our users are in Bangladesh, so this is load-bearing.
    """
    import pathlib
    import unicodedata

    pdf = (pathlib.Path(__file__).parent.parent / "support" / "fixtures" / "scripts_real.pdf").read_bytes()
    doc = fz.open(stream=pdf)
    try:
        text = unicodedata.normalize("NFC", " ".join(" ".join(p.get_text("text") for p in doc).split()))
    finally:
        doc.close()
    for source in (
        "الفاتورة رقم 2027 بقيمة 150 USD",  # Arabic + Latin + digits, logical order
        "আমি বাংলায় কথা বলি",  # Bengali with vowel signs
        "স্ট্যাটাস ঠিক আছে",  # Bengali conjuncts
    ):
        assert unicodedata.normalize("NFC", source) in text, f"missing: {source!r}"


def test_vendored_fitz_method_still_works_via_shim():
    """A source whose saved extraction method is 'fitz' must keep extracting — now over the shim
    (pdfplumber text + pypdfium2 images) instead of PyMuPDF."""
    import sys

    from agentic.ingest.models import RawContent

    saved = {k: sys.modules.get(k) for k in ("fitz", "pymupdf")}
    try:
        fz.install()
        from agentic.ingest.extractor.pdf import PDFExtractor

        raw = RawContent(content=PDF, mime_type="application/pdf", source_uri="upload://d.pdf")
        result = PDFExtractor()._extract_fitz(raw)  # synchronous
        assert result.extraction_method == "fitz"
        text = next(d for d in result.derivatives if d.type == "text").get_text()
        assert "unique-token-1" in text and "unique-token-3" in text
        assert result.auto_metadata["page_count"] == 3
    finally:
        for k, v in saved.items():
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v


def test_install_registers_as_fitz():
    import sys

    saved = {k: sys.modules.get(k) for k in ("fitz", "pymupdf")}
    try:
        fz.install()
        assert sys.modules.get("fitz") is fz
        assert sys.modules.get("pymupdf") is fz
    finally:
        for k, v in saved.items():  # don't pollute the session for other tests
            if v is None:
                sys.modules.pop(k, None)
            else:
                sys.modules[k] = v


def test_worker_process_init_builds_the_app(monkeypatch):
    """Every Celery worker process must get the shim before it runs a task — the worker_process_init
    handler builds the Flask app (which runs install()), so a cold process never hits a missing fitz
    and the silent regex page-count fallback. Here we only assert the handler calls get_flask_app;
    a cold-process check that sys.modules['fitz'] becomes the shim is run separately."""
    from celery.signals import worker_process_init

    from agentic_project_service import celery as celery_mod

    called = []
    monkeypatch.setattr(celery_mod, "get_flask_app", lambda: called.append(True))
    worker_process_init.send(sender=None)
    assert called, "worker_process_init did not build the Flask app"
