# Socket's AI service: powabase-ai 0.15.0 (Apache License 2.0) with Socket's
# changes, listed in CHANGES.md. Installs the powabase-agentic library from PyPI
# (the import module is `agentic`).
#   docker build -t ghcr.io/saaduddinsony/socket-ai:$(cat VERSION) .
FROM python:3.13-slim AS builder
WORKDIR /app

# Pinned: every uv behaviour relied on below was verified against this version.
RUN pip install --no-cache-dir uv==0.8.19

# uv IGNORES VIRTUAL_ENV for project environments — it warns and creates
# ./.venv instead:
#   warning: `VIRTUAL_ENV=/opt/venv` does not match the project environment
#            path `.venv` and will be ignored; use `--active` ...
# The runtime stage copies /opt/venv, so with VIRTUAL_ENV it would copy nothing.
# UV_PROJECT_ENVIRONMENT is the variable that works.
ENV UV_PROJECT_ENVIRONMENT=/opt/venv PATH="/opt/venv/bin:$PATH"

COPY pyproject.toml uv.lock README.md ./
COPY src/ src/
# --locked: fail the build if uv.lock does not match pyproject.toml, so the
#   lock can never disagree with the image. (--frozen does NOT do this — it
#   installs the lock as-is without validating it against pyproject, which
#   would let a stale lock silently ship the wrong dependency versions.)
# --no-editable: uv installs the root project EDITABLE by default (uv.lock
#   records `source = { editable = "." }`). Editable would leave a path
#   reference in the venv rather than the package, making the runtime stage's
#   `COPY src/ src/` load-bearing. Non-editable matches the previous
#   `pip install .` behaviour and lets that COPY be deleted.
# NO `--extra` flag: the extra is on a DEPENDENCY (see pyproject.toml), which
#   is a different namespace from this project's optional-dependencies.
RUN uv sync --locked --no-editable

FROM python:3.13-slim
WORKDIR /app
ENV VIRTUAL_ENV=/opt/venv PATH="/opt/venv/bin:$PATH" \
    FLASK_APP=agentic_project_service.main:create_app
# Two glibc malloc arenas per process instead of up to eight per CPU. The
# Celery worker runs a threads pool, and every thread that allocates gets its
# own arena by default; the large buffers of one extraction are freed into
# whichever arena held them and stay mapped there. Extracting large files one
# after another then ratchets a long-lived worker's memory up by hundreds of
# MiB per file until it hits its limit, although each file fits on its own.
# With two arenas that memory is reused and the worker levels off. Set here so
# every deployment of the image gets it; see env.example for other setups.
ENV MALLOC_ARENA_MAX=2
# Two arenas alone still stepped up by a few hundred MiB across long runs of
# 1,500-page files. A fixed 1 MiB mmap threshold serves every allocation of
# 1 MiB or more (rendered page images, source and OCR buffers) with its own
# mapping that is returned to the OS on free, and glibc no longer raises the
# threshold dynamically. Measured flat across six 1,500-page and fourteen
# 400-page files in sequence, with no change in time per file. The trailing
# underscore is part of glibc's variable name.
ENV MALLOC_MMAP_THRESHOLD_=1048576
# git: the docs-KB refresh (tasks/docs_refresh.py) shallow-clones its two
# GitHub sources at runtime — without the binary those legs fail on every
# cycle ("[Errno 2] No such file or directory: 'git'") and the KB serves
# stale provisioning-day content forever, while the task still reports
# "complete" (found live: sources_ok=1/3, only llms-full.txt refreshing).
RUN apt-get update && apt-get install -y --no-install-recommends curl git \
    && rm -rf /var/lib/apt/lists/*
COPY --from=builder /opt/venv /opt/venv
# The tokenizer files that litellm ships. Without this, the first document a
# server indexes downloads them, and a server that cannot reach that address
# cannot index anything.
ENV TIKTOKEN_CACHE_DIR=/opt/venv/lib/python3.13/site-packages/litellm/litellm_core_utils/tokenizers
RUN python -c "import tiktoken; tiktoken.get_encoding('cl100k_base'); tiktoken.get_encoding('o200k_base')"
# No `COPY src/ src/` here: `--no-editable` installs the package INTO /opt/venv,
# which the line above already carries. `migrations/` stays — alembic.ini lives
# there and is read at runtime.
COPY migrations/ migrations/
COPY LICENSE CHANGES.md VERSION ./
# A user of its own (a fixed uid shared with the code runner, which gives it the request socket).
# The container still starts as root so the entrypoint can put the mounted volumes right; it then
# drops to this user for good. No USER line, on purpose: that drop is the entrypoint's job.
RUN groupadd -g 10001 socket && useradd -u 10001 -g 10001 -m -d /home/socket -s /usr/sbin/nologin socket
# Everything it writes between calls goes under HOME, which this user owns, so nothing needs the
# root-owned /app or /opt/venv to be writable. The tokenizer cache stays baked and read-only above.
ENV HOME=/home/socket \
    XDG_CACHE_HOME=/home/socket/.cache \
    HF_HOME=/home/socket/.cache/huggingface
COPY docker-entrypoint.sh /usr/local/bin/socket-entrypoint
RUN chmod 0755 /usr/local/bin/socket-entrypoint
ENTRYPOINT ["/usr/local/bin/socket-entrypoint"]
LABEL org.opencontainers.image.title="Socket AI service" \
      org.opencontainers.image.source="https://github.com/saaduddinsony/socket" \
      org.opencontainers.image.licenses="Apache-2.0"
EXPOSE 5000
HEALTHCHECK --interval=10s --timeout=5s --retries=5 \
  CMD curl -f http://localhost:5000/health || exit 1
CMD ["gunicorn", "--bind", "0.0.0.0:5000", "--workers", "2", "--threads", "4", \
     "--worker-class", "gthread", "--timeout", "120", \
     "agentic_project_service.main:create_app()"]
