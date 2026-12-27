"""The helper that runs one stack per project: how docker-compose.yml wires it."""
import pathlib
import re

from test_studio_self_host_wiring import _compose_text, _service_block

OSS = pathlib.Path(__file__).resolve().parents[1]


def test_helper_runs_from_the_studio_image():
    """The helper ships inside the Studio image, so both are always the same version."""
    helper = _service_block(_compose_text(), "provisioner")
    studio = _service_block(_compose_text(), "studio")
    image = re.search(r"^\s+image:\s*(\S+)", helper, re.M).group(1)
    assert image == re.search(r"^\s+image:\s*(\S+)", studio, re.M).group(1)
    assert "apps/studio/provisioner/server.mjs" in helper
    assert (OSS / "frontend/apps/studio/provisioner/server.mjs").is_file()
    dockerfile = (OSS / "frontend/apps/studio/Dockerfile").read_text()
    assert "apps/studio/provisioner" in dockerfile


def test_helper_is_reachable_only_from_inside_the_stack():
    """It holds the Docker socket, so it must never be published on the host or in Kong."""
    helper = _service_block(_compose_text(), "provisioner")
    assert "/var/run/docker.sock:/var/run/docker.sock" in helper
    assert not re.search(r"^\s+ports:", helper, re.M)
    assert "JWT_SECRET: ${JWT_SECRET}" in helper
    kong = (OSS / "volumes/api/kong.yml").read_text()
    assert "provisioner" not in kong


def test_studio_knows_where_the_helper_is():
    studio = _service_block(_compose_text(), "studio")
    assert "SOCKET_PROVISIONER_URL: http://default-provisioner:3002" in studio
    assert "container_name: default-provisioner" in _service_block(_compose_text(), "provisioner")


def test_helper_gets_nothing_beyond_the_docker_socket():
    helper = _service_block(_compose_text(), "provisioner")
    assert re.search(r"cap_drop:\s*\n\s+- ALL", helper)
    assert "no-new-privileges:true" in helper
    assert re.search(r"^\s+read_only: true", helper, re.M)
    assert "privileged" not in helper
    # The socket and the volume that holds its own secret are its only mounts
    mounts = re.findall(r"^\s+- (\S+:\S+)", helper.split("volumes:")[1], re.M)
    assert mounts == [
        "/var/run/docker.sock:/var/run/docker.sock",
        "default_helper-secret:/run/socket-helper",
    ]


def test_operator_can_set_the_project_limit():
    helper = _service_block(_compose_text(), "provisioner")
    assert "SOCKET_MAX_PROJECTS: ${SOCKET_MAX_PROJECTS:-5}" in helper
    assert "SOCKET_MAX_PROJECTS=5" in (OSS / ".env.example").read_text()


def test_a_project_can_be_restored_by_its_id_only():
    """restore-backup.sh builds container names from --project, so it must check the ID first."""
    script = (OSS / "restore-backup.sh").read_text()
    check = script.index("[[ $project =~ ^[a-z][a-z0-9]{3,39}$ ]]")
    assert check < script.index("DB=socket-$project-db")
    assert "BACKUP_DIR=/app/backups/projects/$project" in script
    # Only that project's services are stopped
    assert 'services_pattern="^socket-$project-(auth|rest|storage|ai-api|ai-worker)\\$"' in script


def test_scheduler_backs_up_projects_with_their_own_stack():
    studio = OSS / "frontend/apps/studio/lib/api/self-hosted"
    assert "runProjectBackupsIfDue()" in (studio / "scheduler.ts").read_text()
    assert "removeProjectBackups(ref)" in (studio / "metadata.ts").read_text()


def test_restore_reads_the_backup_with_studios_tools():
    """The database containers cannot read a dump written by Studio's newer pg_dump."""
    script = (OSS / "restore-backup.sh").read_text()
    assert "node provisioner/backup/restore-sql.mjs" in script
    assert 'docker exec "$DB" pg_restore' not in script
    # The same rules as a restore from the dashboard, not a second version of them
    reader = (OSS / "frontend/apps/studio/provisioner/backup/restore-sql.mjs").read_text()
    for shared in ("filterToc", "tailSql", "whyNotHere", "UNKNOWN_TO_OLDER_SERVERS"):
        assert shared in reader, shared
    # A step that fails has to reach undo: set -e does not apply before ||
    assert "restore_database || undo" in script
    assert script.count("|| return 1") >= 5
