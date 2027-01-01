# Socket's AI service.
#
# The base is powabase-ai 0.15.0, the last release under Apache 2.0. Later releases are
# PolyForm Noncommercial and are never used here, not as an image and not as source.
# Socket's own features are added on top of 0.15.0 as:
#   patches/   changes to files of the base, one `git diff` per feature group
#   overlay/   new files, copied into the service's Python packages
# See README.md in this folder.

# The digest names the multi-architecture index of the 0.15.0 tag (x86 and ARM).
ARG BASE_IMAGE=ghcr.io/powabase-ai/powabase-ai:0.15.0@sha256:43f7eb6520ada8b1de597f3f0fb358f08ecb4847fd27a178e6bbe9b560474a15
FROM ${BASE_IMAGE}

ARG SOCKET_AI_VERSION=0.15.0-socket.1
ARG SITE_PACKAGES=/opt/venv/lib/python3.13/site-packages

COPY patches/ /tmp/socket-ai/patches/
# `git apply` stops at the first hunk that does not fit, so a base that is not exactly
# 0.15.0 fails the build instead of producing a half-changed service.
RUN set -eu; \
    cd "${SITE_PACKAGES}"; \
    for patch in /tmp/socket-ai/patches/*.patch; do \
        echo "applying $(basename "$patch")"; \
        git apply --whitespace=nowarn "$patch"; \
    done; \
    rm -rf /tmp/socket-ai

COPY overlay/ ${SITE_PACKAGES}/

RUN python -m compileall -q \
        "${SITE_PACKAGES}/agentic_project_service" \
        "${SITE_PACKAGES}/agentic" \
    && python -c "import agentic_project_service.routes.agents, agentic_project_service.routes.orchestrations" \
    && echo "${SOCKET_AI_VERSION}" > /app/SOCKET_AI_VERSION

ENV SOCKET_AI_VERSION=${SOCKET_AI_VERSION}

LABEL org.opencontainers.image.title="Socket AI service" \
      org.opencontainers.image.source="https://github.com/saaduddinsony/socket" \
      org.opencontainers.image.licenses="Apache-2.0" \
      org.opencontainers.image.version="${SOCKET_AI_VERSION}" \
      dev.trysocket.ai.base="powabase-ai 0.15.0"
