# Status of this folder (2026-12-27): unfinished

Work stopped before it was complete. Read this before using anything here.

**Superseded.** Since this was written, `main` got its own `ai/` folder with the full source
of the AI service and the same features (provider keys per run, page citations,
orchestration citations), built and tested separately. Do not merge this branch: its `ai/`
folder is a different, patch-based layout and would clash with the one on `main`. It is kept
only so the work is not lost and can be compared.

Done and checked:
- The image builds from `Dockerfile` (base powabase-ai 0.15.0 by digest, x86 only tried here).
- 16 unit tests in `tests/` pass inside the built image.

Not done:
- No run against a real stack has finished. A throwaway stack started with the image and a
  three-page PDF was uploaded and extracted, but indexing and agent or orchestration runs
  were not reached. Page splitting, session carry-over, orchestration citations and per-run
  provider keys are therefore untested end to end.
- `docker-compose.yml` still uses `ghcr.io/powabase-ai/powabase-ai:0.15.0`. Nothing in the
  stack uses this image yet.
- No workflow builds or publishes the image (`.github/workflows/build-ai.yml` is mentioned
  in `README.md` and does not exist), and no ARM build was tried.
- `tests/test_compose_pinned.py` still expects the powabase-ai image name.
- No dashboard change: the Studio does not show page numbers in citations.
- Not built at all: text or image delivery per run, automatic page images, tool entities
  for the coordinator, agent names on orchestration stream events, and agents that run
  code (the sandbox has no design yet and needs a security review first).
- `SOCKET_MEMORY_AND_PLAN.md` and `CHANGELOG.md` say nothing about this folder.
