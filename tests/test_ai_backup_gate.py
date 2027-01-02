"""The AI tables are saved before a newer AI service changes them, on any kind of start."""
import pathlib

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
AI = ("project-api", "project-worker")


def _services():
    return yaml.safe_load((OSS / "docker-compose.yml").read_text())["services"]


def test_the_backup_service_runs_once_and_never_restarts():
    backup = _services()["ai-backup"]
    assert backup["restart"] == "no"
    assert backup["healthcheck"] == {"disable": True}
    # Studio's tools read a database of Postgres 15 and of 17. Those of the database image
    # could not, once the default project moved to 17 and the image stayed at 15.
    assert backup["image"] == _services()["studio"]["image"]
    assert "default_db-backups:/backups" in backup["volumes"]
    assert "default_ai-gate:/gate" in backup["volumes"]
    script = backup["command"][0]
    assert "set -eu" in script
    assert "pg_dump -n ai -Fc" in script
    # The note is written only after the dump was read back
    assert script.index("pg_restore --list") < script.index("/gate/from-")


def test_both_ai_services_wait_for_the_backup_themselves():
    """Some hosts ignore depends_on, so the wait is in the services' own start command."""
    services = _services()
    for name in AI:
        service = services[name]
        gate = service["entrypoint"][-1]
        assert service["entrypoint"][:2] == ["python", "-c"], name
        assert "/gate/from-" in gate and "ai.alembic_version" in gate, name
        # Then the image's own start, which leaves root before it runs the command
        start = "'/usr/local/bin/socket-entrypoint'"
        assert gate.rstrip().endswith(f"os.execvp({start}, [{start}, *sys.argv[1:]])"), name
        assert "default_ai-gate:/gate:ro" in service["volumes"], name
        assert service["command"][0] in ("gunicorn", "celery"), name
        # A backup that cannot be made must not stop the rest of the deployment
        assert "ai-backup" not in service.get("depends_on", {}), name


def test_the_table_version_is_the_same_everywhere():
    services = _services()
    heads = {name: services[name]["environment"]["AI_SCHEMA_HEAD"] for name in (*AI, "ai-backup")}
    assert len(set(heads.values())) == 1, heads
    assert all(isinstance(head, str) and head.isdigit() and len(head) == 4 for head in heads.values())


def test_the_wait_can_be_turned_off_and_is_off_by_default_nowhere():
    services = _services()
    for name in AI:
        assert services[name]["environment"]["SOCKET_AI_SKIP_BACKUP"] == "${SOCKET_AI_SKIP_BACKUP:-}"
    assert "\nSOCKET_AI_SKIP_BACKUP=\n" in (OSS / ".env.example").read_text()


def test_ai_service_stays_on_an_apache_licensed_version():
    """It started from powabase-ai 0.15.0, the last Apache 2.0 version, and must stay on it."""
    image = _services()["project-api"]["image"]
    assert image.startswith("ghcr.io/saaduddinsony/socket-ai:0.15.0-socket."), image
    assert _services()["project-worker"]["image"] == image
    assert "Apache License" in (OSS / "ai/LICENSE").read_text()
    assert 'version = "0.15.0"' in (OSS / "ai/pyproject.toml").read_text()


def test_the_table_version_is_the_newest_migration():
    newest = max(path.name[:4] for path in (OSS / "ai/migrations/versions").glob("[0-9]*.py"))
    assert _services()["project-api"]["environment"]["AI_SCHEMA_HEAD"] == newest
