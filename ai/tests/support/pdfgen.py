"""A tiny pure-Python PDF writer for tests, so fixtures need no PyMuPDF (which Socket no longer ships).

Produces a minimal, valid PDF: one Helvetica text line per page. Enough for tests that need a
multi-page PDF with known page count and recoverable text; the extractor renders it with pypdfium2.
"""

from __future__ import annotations


def _esc(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def make_text_pdf(pages: list[str]) -> bytes:
    """A PDF with one page per string in *pages*, each showing that text (ASCII)."""
    objects: list[bytes] = []

    def add(body: bytes) -> int:
        objects.append(body)
        return len(objects)  # 1-indexed object number

    catalog_n = add(b"")  # 1: filled in after Pages is known
    pages_n = add(b"")  # 2: filled in after page objects exist
    font_n = add(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")

    kids: list[int] = []
    for text in pages:
        stream = f"BT /F0 12 Tf 72 700 Td ({_esc(text)}) Tj ET".encode("latin-1")
        content_n = add(b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream))
        page_n = add(
            b"<< /Type /Page /Parent %d 0 R /MediaBox [0 0 612 792] "
            b"/Resources << /Font << /F0 %d 0 R >> >> /Contents %d 0 R >>"
            % (pages_n, font_n, content_n)
        )
        kids.append(page_n)

    objects[catalog_n - 1] = b"<< /Type /Catalog /Pages %d 0 R >>" % pages_n
    kids_ref = b" ".join(b"%d 0 R" % n for n in kids)
    objects[pages_n - 1] = b"<< /Type /Pages /Kids [%s] /Count %d >>" % (kids_ref, len(kids))

    out = bytearray(b"%PDF-1.7\n%\xc2\xb5\xc2\xb6\n")
    offsets = [0]
    for i, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (i, body)
    xref_pos = len(out)
    out += b"xref\n0 %d\n" % (len(objects) + 1)
    out += b"0000000000 65535 f \n"
    for off in offsets[1:]:
        out += b"%010d 00000 n \n" % off
    out += b"trailer\n<< /Size %d /Root %d 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objects) + 1,
        catalog_n,
        xref_pos,
    )
    return bytes(out)


def make_pdf(n: int) -> bytes:
    """An *n*-page PDF; page i reads ``page i``."""
    return make_text_pdf([f"page {i + 1}" for i in range(n)])


def make_sized_pdf(width_pt: float, height_pt: float) -> bytes:
    """A one-page PDF with a MediaBox of the given point size (for render-size tests)."""
    stream = b"BT /F0 12 Tf 20 20 Td (x) Tj ET"
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 %d %d] "
        b"/Resources << /Font << /F0 5 0 R >> >> /Contents 4 0 R >>"
        % (int(width_pt), int(height_pt)),
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(stream), stream),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.7\n%\xc2\xb5\xc2\xb6\n")
    offsets = [0]
    for i, body in enumerate(objs, start=1):
        offsets.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (i, body)
    xref_pos = len(out)
    out += b"xref\n0 %d\n" % (len(objs) + 1)
    out += b"0000000000 65535 f \n"
    for off in offsets[1:]:
        out += b"%010d 00000 n \n" % off
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (
        len(objs) + 1,
        xref_pos,
    )
    return bytes(out)


def make_lines_page_pdf(lines: list[str]) -> bytes:
    """A one-page PDF whose text is *lines*, each a separate text run (like real software emits),
    stacked down the page. Used to exercise a dense page whose character count exceeds a single
    text-extraction slice."""
    y = 788.0
    runs = []
    for line in lines:
        runs.append(f"BT /F0 6 Tf 20 {y:.1f} Td ({_esc(line)}) Tj ET")
        y = y - 0.6 if y > 6 else 788.0
    content = "\n".join(runs).encode("latin-1")
    objs = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F0 5 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length %d >>\nstream\n%s\nendstream" % (len(content), content),
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    ]
    out = bytearray(b"%PDF-1.7\n")
    offs = [0]
    for i, o in enumerate(objs, 1):
        offs.append(len(out))
        out += b"%d 0 obj\n%s\nendobj\n" % (i, o)
    xref_pos = len(out)
    out += b"xref\n0 %d\n0000000000 65535 f \n" % (len(objs) + 1)
    for o in offs[1:]:
        out += b"%010d 00000 n \n" % o
    out += b"trailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n" % (len(objs) + 1, xref_pos)
    return bytes(out)
