"""When a page has to be seen, not read. Part of Socket.

A knowledge base can hand the model page text (``text``), page images
(``image``) or, with ``auto``, text for most pages and an image where the text
does not carry the page: scans, charts, drawings, tables and formulas. An image
costs about a thousand tokens, so ``auto`` spends them only where they help.
"""

from __future__ import annotations

import re

CONTEXT_MODES = ("text", "image", "auto")

# Below this many letters and digits a page is a scan, a cover or a figure.
SPARSE_TEXT_CHARS = 120

_FIGURE_MARKS = re.compile(
    r"!\[[^\]]*\]\(|<(?:img|table|figure|svg)\b|\\begin\{(?:table|tabular|figure|equation|align)|\$\$",
    re.IGNORECASE,
)
_CAPTION = re.compile(
    r"^\W*(?:figure|fig\.|chart|diagram|table|exhibit|graph|map)\s+[A-Z]?\d+",
    re.IGNORECASE | re.MULTILINE,
)
_TABLE_ROW = re.compile(r"^\s*\|.*\|.*\|\s*$", re.MULTILINE)


def text_needs_image(text: str | None) -> bool:
    """Whether the text of a page leaves out what the page shows."""
    text = text or ""
    if sum(1 for c in text if c.isalnum()) < SPARSE_TEXT_CHARS:
        return True
    # Broken fonts come out as replacement or private-use characters.
    broken = sum(1 for c in text if c == "\ufffd" or "\ue000" <= c <= "\uf8ff")
    if broken > len(text) * 0.02:
        return True
    return bool(
        _FIGURE_MARKS.search(text) or _CAPTION.search(text) or len(_TABLE_ROW.findall(text)) >= 2
    )
