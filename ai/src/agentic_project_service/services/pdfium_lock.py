"""The one process-wide lock for pypdfium2.

pypdfium2, and the PDFium library under it, is not safe to drive from more than one thread at a time.
Every pypdfium2 call in this process takes this single lock: the OlmOCR page renderer
(``services.olmocr_extract``) and the PyMuPDF-replacement shim (``services.fitz_shim``). Two separate
locks would each guard only their own callers and leave the shared native library racing, so there is
exactly one. It is reentrant, so a guarded call may make another without deadlocking.
"""

from __future__ import annotations

import threading

PDFIUM_LOCK = threading.RLock()
