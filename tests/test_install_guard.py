"""The install-guard service of docker-compose.yml, run against folders that
stand in for the Docker volumes. It must carry an older app's database over to
an app that was set up again under a new name, and never change the old one."""
import json
import pathlib
import re
import subprocess
import sys

import pytest

OSS = pathlib.Path(__file__).resolve().parent.parent
VOLUMES = ["db-data", "db-config", "db-backups", "auth-config", "studio-snippets", "sparse-indexes"]


def _script() -> str:
    compose = (OSS / "docker-compose.yml").read_text()
    block = re.search(r"^  install-guard:\n(.*?)(?=^  [a-z][\w-]*:\n)", compose, re.M | re.S).group(1)
    body = block.split("      - |\n", 1)[1]
    return "\n".join(line[8:] if line.startswith("        ") else line for line in body.splitlines())


class Server:
    def __init__(self, root: pathlib.Path):
        self.root = root
        self.host, self.new, self.uploads = root / "host", root / "new", root / "uploads"
        self.uploads.mkdir(parents=True)
        self.host.mkdir()
        for volume in VOLUMES:
            (self.new / volume).mkdir(parents=True)

    def old_app(self, name: str, row: str = "row"):
        data = self.host / f"{name}_default_db-data" / "_data"
        (data / "base" / "1").mkdir(parents=True)
        (data / "PG_VERSION").write_text("15\n")
        (data / "base" / "1" / "table").write_text(row)
        config = self.host / f"{name}_default_db-config" / "_data"
        config.mkdir(parents=True)
        (config / "pgsodium_root.key").write_text(f"key-of-{name}")
        return data

    def run(self, project: str, **env):
        script = (
            _script()
            .replace("'/host-volumes'", repr(str(self.host)))
            .replace("'/uploads/", f"'{self.uploads}/")
            .replace("'/new/", f"'{self.new}/")
        )
        return subprocess.run(
            [sys.executable, "-c", script],
            env={"SOCKET_PROJECT_NAME": project, "PATH": "/usr/bin:/bin", **env},
            capture_output=True,
            text=True,
        )

    def snapshot(self):
        return {
            str(p.relative_to(self.host)): p.read_bytes() for p in sorted(self.host.rglob("*")) if p.is_file()
        }


@pytest.fixture
def server(tmp_path):
    return Server(tmp_path)


def test_script_has_no_dollar_sign_and_never_writes_to_the_old_volumes():
    script = _script()
    assert "$" not in script
    compose = (OSS / "docker-compose.yml").read_text()
    assert "- ${SOCKET_DOCKER_VOLUMES_DIR:-/var/lib/docker/volumes}:/host-volumes:ro" in compose


def test_fresh_install_starts(server):
    result = server.run("app")
    assert result.returncode == 0, result.stdout + result.stderr
    assert json.loads((server.uploads / ".socket-install.json").read_text())["project"] == "app"
    assert not (server.new / "db-data" / "PG_VERSION").exists()


def test_app_with_its_own_database_is_left_alone(server):
    server.old_app("other")
    (server.new / "db-data" / "PG_VERSION").write_text("15\n")
    (server.new / "db-data" / "mine").write_text("mine")
    result = server.run("app")
    assert result.returncode == 0
    assert (server.new / "db-data" / "mine").read_text() == "mine"
    assert not (server.new / "db-data" / "base").exists()


def test_app_set_up_again_gets_the_older_database(server):
    server.old_app("old", row="precious")
    # Docker fills a new volume from the image before the guard runs
    (server.new / "db-config" / "supautils.conf").write_text("from the image")
    before = server.snapshot()

    result = server.run("new")

    assert result.returncode == 0, result.stdout + result.stderr
    assert (server.new / "db-data" / "PG_VERSION").read_text() == "15\n"
    assert (server.new / "db-data" / "base" / "1" / "table").read_text() == "precious"
    assert (server.new / "db-config" / "pgsodium_root.key").read_text() == "key-of-old"
    assert (server.new / "db-config" / "supautils.conf").read_text() == "from the image"
    assert not list((server.new / "db-data").glob(".socket-adopting*"))
    assert server.snapshot() == before, "the older app's volumes were changed"
    assert json.loads((server.uploads / ".socket-install.json").read_text()) == {
        "project": "new",
        "adopted_from": "old",
    }
    # A second start changes nothing
    assert server.run("new").returncode == 0
    assert server.snapshot() == before


def test_copy_that_was_cut_off_is_done_again(server):
    server.old_app("old", row="precious")
    stage = server.new / "db-data" / ".socket-adopting"
    (stage / "base").mkdir(parents=True)
    (stage / "PG_VERSION").write_text("15\n")  # half a copy: no .copied mark, table missing

    result = server.run("new")

    assert result.returncode == 0, result.stdout + result.stderr
    assert (server.new / "db-data" / "base" / "1" / "table").read_text() == "precious"


def test_more_than_one_older_database_stops_the_start(server):
    server.old_app("one")
    server.old_app("two")
    result = server.run("new")
    assert result.returncode == 1
    assert "SOCKET_ADOPT_FROM" in result.stdout
    assert not (server.new / "db-data" / "PG_VERSION").exists()

    chosen = server.run("new", SOCKET_ADOPT_FROM="two")
    assert chosen.returncode == 0, chosen.stdout + chosen.stderr
    assert (server.new / "db-config" / "pgsodium_root.key").read_text() == "key-of-two"


def test_older_database_that_cannot_be_read_stops_the_start(server):
    (server.uploads / ".socket-install.json").write_text(json.dumps({"project": "old"}))
    result = server.run("new")
    assert result.returncode == 1
    assert "docker compose -p old" in result.stdout


def test_empty_database_on_purpose(server):
    server.old_app("old")
    result = server.run("new", SOCKET_NEW_DATABASE="yes")
    assert result.returncode == 0
    assert not (server.new / "db-data" / "PG_VERSION").exists()


def test_unknown_project_name_never_blocks(server):
    server.old_app("old")
    result = server.run("")
    assert result.returncode == 0
    assert not (server.new / "db-data" / "PG_VERSION").exists()


def test_database_waits_for_the_guard():
    compose = (OSS / "docker-compose.yml").read_text()
    db = re.search(r"^  db:\n(.*?)(?=^  [a-z][\w-]*:\n|^volumes:)", compose, re.M | re.S).group(1)
    assert "install-guard:\n        condition: service_completed_successfully" in db
