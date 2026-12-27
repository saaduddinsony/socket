"""Backups: the worker, what a request may ask of it, and what the compose file promises."""
import pathlib
import re

from test_studio_self_host_wiring import _compose_text, _service_block

OSS = pathlib.Path(__file__).resolve().parents[1]
STUDIO = OSS / "frontend/apps/studio"
BACKUP = STUDIO / "provisioner/backup"


def test_image_carries_the_backup_worker():
    for name in ("job.mjs", "spec.mjs", "lib.mjs", "s3.mjs", "crypto.mjs"):
        assert (BACKUP / name).is_file()
    # The worker is plain Node from the provisioner folder, which the image copies whole
    dockerfile = (STUDIO / "Dockerfile").read_text()
    assert re.search(r"COPY .*apps/studio/provisioner", dockerfile)


def test_a_request_names_a_job_type_and_a_backup_and_nothing_else():
    """The helper holds the Docker socket, so a request may not carry an image, a path or a command."""
    spec = (BACKUP / "spec.mjs").read_text()
    check = spec[spec.index("export function checkBackupJobRequest") : spec.index("export function buildBackupJob")]
    for word in ("Image", "Cmd", "Binds", "command", "path"):
        assert f"body.{word}" not in check
    assert "assertBackupName" in check and "assertRef" in check
    build = spec[spec.index("export function buildBackupJob") :]
    assert "Image: self.Image" in build
    assert "Cmd: ['apps/studio/provisioner/backup/job.mjs']" in build


def test_worker_has_few_rights_and_the_docker_socket_only_to_restore():
    spec = (BACKUP / "spec.mjs").read_text()
    assert "CapDrop: ['ALL']" in spec
    assert "ReadonlyRootfs: true" in spec
    assert "usesDocker: type === 'restore' || type === 'undo'" in spec
    socket = spec.index("/var/run/docker.sock")
    assert "if (job.usesDocker)" in spec[socket - 400 : socket]


def test_the_helper_checks_the_caller_before_a_backup_job():
    server = (STUDIO / "provisioner/server.mjs").read_text()
    route = server[server.index("async function route(request)") :]
    assert "parts[0] === 'backup-jobs'" in route
    # route() is only ever reached after the token check
    assert server.count("await route(request)") == 1
    call = server.index("await route(request)")
    assert "if (!authorized(request, token)) return send(401" in server[call - 300 : call]


def test_restore_asks_for_the_project_id_and_undo_exists():
    route = (STUDIO / "pages/api/platform/database/[ref]/backups/restore.ts").read_text()
    assert route.count("body.confirm !== ref") == 2  # restore in place, remove the kept data
    assert "undoRestore" in route


def test_compose_gives_the_new_settings_a_default():
    """An update does not add lines to a server's .env."""
    studio = _service_block(_compose_text(), "studio")
    assert "SOCKET_BACKUP_OFFSITE_RETENTION_DAYS: ${SOCKET_BACKUP_OFFSITE_RETENTION_DAYS:-30}" in studio
    assert "SOCKET_RESTORE_UNDO_DAYS: ${SOCKET_RESTORE_UNDO_DAYS:-3}" in studio
    example = (OSS / ".env.example").read_text()
    assert "SOCKET_BACKUP_OFFSITE_RETENTION_DAYS=30" in example
    assert "SOCKET_RESTORE_UNDO_DAYS=3" in example


def test_readme_says_what_a_backup_holds_and_how_to_undo():
    readme = (OSS / "README.md").read_text()
    section = readme[readme.index("## Backups") :][:4000]
    for phrase in ("uploaded files", "Undo restore", "S3-compatible", "backup key"):
        assert phrase in section
