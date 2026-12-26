"""install.sh must leave a complete .env behind and never change one that exists."""
import os
import pathlib
import shutil
import subprocess

import jwt
import pytest

ROOT = pathlib.Path(__file__).resolve().parents[1]
KEYS = [
    "POSTGRES_PASSWORD", "JWT_SECRET", "ANON_KEY", "SERVICE_ROLE_KEY",
    "DASHBOARD_USERNAME", "DASHBOARD_PASSWORD", "PG_META_CRYPTO_KEY",
    "SECRET_KEY_BASE", "API_KEY_ENCRYPTION_KEY",
]


def _env(path):
    lines = [ln for ln in path.read_text().splitlines() if "=" in ln and not ln.startswith("#")]
    return dict(ln.split("=", 1) for ln in lines)


@pytest.mark.parametrize("has_pyjwt", [False, True])
def test_installer_writes_all_secrets_once(tmp_path, has_pyjwt):
    work, stubs = tmp_path / "work", tmp_path / "bin"
    work.mkdir()
    stubs.mkdir()
    for name in ["docker-compose.yml", ".env.example", "install.sh", "gen-keys.py"]:
        shutil.copy(ROOT / name, work / name)
    # Nothing may be pulled, started or fetched by this test.
    commands = {"docker": "exit 0", "curl": "echo localhost"}
    if not has_pyjwt:
        commands["python3"] = "exit 1"
    for name, body in commands.items():
        (stubs / name).write_text(f"#!/bin/sh\n{body}\n")
        (stubs / name).chmod(0o755)
    run_env = {**os.environ, "PATH": f"{stubs}:{os.environ['PATH']}"}

    subprocess.run(["bash", "install.sh"], cwd=work, env=run_env, check=True)
    first = _env(work / ".env")
    assert [k for k in KEYS if not first.get(k)] == []
    for key, role in [("ANON_KEY", "anon"), ("SERVICE_ROLE_KEY", "service_role")]:
        assert jwt.decode(first[key], first["JWT_SECRET"], algorithms=["HS256"])["role"] == role

    subprocess.run(["bash", "install.sh"], cwd=work, env=run_env, check=True)
    assert _env(work / ".env") == first
