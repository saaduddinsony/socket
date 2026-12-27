"""The project helper runs from source, so a file that does not parse stops it at the start."""

import shutil
import subprocess
from pathlib import Path

import pytest

PROVISIONER = Path(__file__).parent.parent / "frontend/apps/studio/provisioner"


@pytest.mark.skipif(not shutil.which("node"), reason="node is not installed")
def test_every_file_of_the_helper_parses():
    files = sorted(PROVISIONER.rglob("*.mjs"))
    assert files
    for file in files:
        done = subprocess.run(["node", "--check", str(file)], capture_output=True, text=True)
        assert done.returncode == 0, f"{file.name}: {done.stderr}"
