# Runs the programs that agents write. See README.md for what keeps them in.
#   docker build -t ghcr.io/saaduddinsony/socket-code-runner:$(cat VERSION) .
FROM denoland/deno:bin-2.9.10 AS deno

FROM python:3.13-slim AS files
COPY --from=deno /deno /usr/local/bin/deno
# Pyodide: Python and its packages as WebAssembly, the same files on every processor
ADD --checksum=sha256:ce4ac9b450c22b1cee278ddda7c12ee5b83acb1f967d0675fff189be6739e574 \
  https://github.com/pyodide/pyodide/releases/download/314.0.8/pyodide-314.0.8.tar.bz2 /tmp/pyodide.tar.bz2
# For .xlsx files. Not part of Pyodide.
COPY requirements.txt packages.js /tmp/
RUN pip download --no-cache-dir --no-deps --require-hashes --only-binary=:all: -r /tmp/requirements.txt -d /tmp/wheels \
  && python -c "import tarfile; tarfile.open('/tmp/pyodide.tar.bz2').extractall('/tmp/source', filter='data')" \
  && deno run --no-config --no-remote --allow-read=/tmp --allow-write=/tmp \
    /tmp/packages.js /tmp/source/pyodide /tmp/wheels /tmp/pyodide

FROM debian:trixie-slim
COPY --from=deno /deno /usr/local/bin/deno
COPY --from=files /tmp/pyodide /opt/runner/pyodide
COPY src /opt/runner/src
COPY VERSION LICENSES.md /opt/runner/
# Nothing in this image needs more rights than its user has, so no program may give them
RUN find / -xdev -perm /6000 -type f -exec chmod a-s {} + \
  && chmod -R a+rX /opt/runner && mkdir -p /opt/runner/deno-dir /run/code-runner \
  && ls /usr/bin/choom /usr/bin/prlimit /usr/bin/setpriv
ENV DENO_DIR=/opt/runner/deno-dir DENO_NO_UPDATE_CHECK=1 NO_COLOR=1
LABEL org.opencontainers.image.title="Socket code runner" \
      org.opencontainers.image.source="https://github.com/saaduddinsony/socket" \
      org.opencontainers.image.licenses="Apache-2.0"
HEALTHCHECK --interval=30s --timeout=5s --retries=3 --start-period=10s \
  CMD test -S /run/code-runner/runner.sock
ENTRYPOINT ["deno", "run", "--no-prompt", "--no-config", "--no-lock", "--no-remote", "--no-npm", \
  "--quiet", "--unstable-no-legacy-abort", \
  "--allow-read=/opt/runner,/run/code-runner", "--allow-write=/run/code-runner", \
  "--allow-run=/usr/bin/choom,/usr/bin/setpriv", "--allow-net=unix:/run/code-runner/runner.sock", \
  "--allow-env=CODE_RUNNER_SOCKET,CODE_RUNNER_AT_ONCE,CODE_RUNNER_PER_HOUR,CODE_RUNNER_SECONDS,CODE_RUNNER_MEMORY_MB", \
  "/opt/runner/src/supervisor.js"]
