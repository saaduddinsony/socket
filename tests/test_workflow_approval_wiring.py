"""The key for the answers to workflow approvals: made once, and only where it is needed."""

import os
import stat
import subprocess
import sys
from pathlib import Path

import yaml

OSS = Path(__file__).resolve().parent.parent
COMPOSE = yaml.safe_load((OSS / "docker-compose.yml").read_text())
SERVICES = COMPOSE["services"]
VOLUME = "default_approval-key"


def _run(tmp_path):
    keys, approval = tmp_path / "keys", tmp_path / "approval"
    keys.mkdir(exist_ok=True)
    approval.mkdir(exist_ok=True)
    script = SERVICES["keys-init"]["command"][0]
    script = script.replace("/approval/", f"{approval}/").replace("/keys/", f"{keys}/")
    script = script.replace("'/keys'", f"'{keys}'")
    # Only root may give a file away
    script = "import os; os.chown = lambda *_: None\n" + script
    subprocess.run([sys.executable, "-c", script], check=True, env={**os.environ, "JWT_SECRET": "x"})
    return approval / "key"


def test_the_key_is_made_once_and_stays(tmp_path):
    key = _run(tmp_path)
    first = key.read_text()
    assert len(first) >= 48 and first.strip() == first
    assert stat.S_IMODE(key.stat().st_mode) == 0o644  # the services run as other users
    assert _run(tmp_path).read_text() == first


def test_only_the_dashboard_and_the_ai_service_read_it():
    readers = {
        name: [mount for mount in service.get("volumes", []) if str(mount).startswith(VOLUME)]
        for name, service in SERVICES.items()
    }
    readers = {name: mounts for name, mounts in readers.items() if mounts}
    assert set(readers) == {"keys-init", "studio", "project-api", "project-worker"}
    for name in ("studio", "project-api", "project-worker"):
        assert readers[name] == [f"{VOLUME}:/etc/socket-approval:ro"]
        environment = SERVICES[name]["environment"]
        assert environment["APPROVAL_SIGNING_KEY_FILE"] == "/etc/socket-approval/key"
        # One from .env comes first, and a server without the line starts too
        assert environment["APPROVAL_SIGNING_KEY"] == "${APPROVAL_SIGNING_KEY:-}"
