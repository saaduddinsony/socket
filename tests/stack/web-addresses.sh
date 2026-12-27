#!/usr/bin/env bash
# Asks real addresses on the internet with the agents' web request tool, inside the running AI
# service: a page over https, a page that sends on to https, and names that lead to a private
# address. It needs a way to the internet and is not run where there is none.
set -euo pipefail

for service in project-api project-worker; do
  echo "== $service, $(uname -m)"
  docker compose exec -T "$service" python - <<'PY'
import json
import sys
import time

from agentic_project_service.services import outbound
from agentic_project_service.tools.builtin import http_request_handler

wrong = 0


def check(what, right, seen=""):
    global wrong
    wrong += not right
    print("ok  " if right else "WRONG", what, "" if right else seen)


def one_of(what, urls, right):
    """A site can be down for a moment, so there are a few of them."""
    seen = []
    for url in urls * 2:
        try:
            answer = outbound.get(url, timeout=15)
            if right(answer):
                return check(f"{what}: {url} -> {answer.url} {answer.status_code}", True)
            seen.append(f"{url} {answer.status_code} {answer.url}")
        except Exception as e:
            seen.append(f"{url} {type(e).__name__} {e}")
        time.sleep(2)
    check(what, False, seen)


one_of(
    "a page over https",
    ["https://example.com/", "https://www.debian.org/"],
    lambda a: a.status_code == 200 and b"<html" in a.content.lower(),
)
one_of(
    "http that sends on to https",
    ["http://github.com/", "http://www.wikipedia.org/"],
    lambda a: a.status_code == 200 and a.history and a.url.startswith("https://"),
)
said = http_request_handler({"url": "https://api.github.com/zen"}, None)
if "error" in said[:20]:
    said = http_request_handler({"url": "https://example.com/"}, None)
check("the web request tool of an agent", '"error"' not in said[:20] and len(said) > 5, said[:200])

# Names that are public and lead to the address written in them
for address in ("127.0.0.1", "10.0.0.1", "192.168.1.1"):
    seen = []
    for name in (f"{address}.nip.io", f"{address.replace('.', '-')}.sslip.io"):
        said = json.loads(http_request_handler({"url": f"http://{name}:5000/health"}, None))
        seen.append(said.get("error", "answered"))
    check(
        f"a public name that leads to {address} is refused",
        any("is not allowed" in s for s in seen)
        and all("is not allowed" in s or "could not be found" in s for s in seen),
        seen,
    )
sys.exit(1 if wrong else 0)
PY
done
