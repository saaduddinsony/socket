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
    assert "usesDocker: WITH_DOCKER.includes(type)" in spec
    with_docker = re.search(r"const WITH_DOCKER = \[([^\]]+)\]", spec).group(1)
    assert "'backup'" not in with_docker and "'delete'" not in with_docker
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
    assert route.count("await confirms(body.confirm, ref)") == 2  # restore in place, remove the kept data
    assert "undoRestore" in route


def test_compose_gives_the_new_settings_a_default():
    """An update does not add lines to a server's .env."""
    studio = _service_block(_compose_text(), "studio")
    assert "SOCKET_BACKUP_OFFSITE_RETENTION_DAYS: ${SOCKET_BACKUP_OFFSITE_RETENTION_DAYS:-30}" in studio
    assert "SOCKET_RESTORE_UNDO_DAYS: ${SOCKET_RESTORE_UNDO_DAYS:-3}" in studio
    assert "SOCKET_PITR_DAYS: ${SOCKET_PITR_DAYS:-7}" in studio
    assert "SOCKET_PITR_MAX_GB: ${SOCKET_PITR_MAX_GB:-10}" in studio
    example = (OSS / ".env.example").read_text()
    assert "SOCKET_BACKUP_OFFSITE_RETENTION_DAYS=30" in example
    assert "SOCKET_RESTORE_UNDO_DAYS=3" in example


def test_readme_says_what_a_backup_holds_and_how_to_undo():
    readme = (OSS / "README.md").read_text()
    section = readme[readme.index("## Backups") :][:4000]
    for phrase in ("uploaded files", "Undo restore", "S3-compatible", "backup key", "any minute"):
        assert phrase in section


def test_saved_changes_can_never_fill_the_disk():
    """PostgreSQL keeps every WAL segment its archive command fails on, so the command must not fail for lack of space."""
    lib = (BACKUP / "lib.mjs").read_text()
    script = lib[lib.index("export function archiveScript") : lib.index("export function parseFullCopies")]
    limit = script[script.index('if [ "\\${used') : script.index("fi\n")]
    assert "MAX_KB" in limit and "MIN_FREE_KB" in limit
    assert "exit 0" in limit and "exit 1" not in script
    job = (BACKUP / "job.mjs").read_text()
    assert "SOCKET_PITR_MAX_GB" in job and "SOCKET_PITR_DAYS" in job


def test_a_moment_is_rebuilt_beside_the_running_database_never_over_it():
    job = (BACKUP / "job.mjs").read_text()
    build = job[job.index("async function buildMoment") : job.index("async function main")]
    assert ":/live-config:ro" in build, "the saved changes are only read"
    assert "archive_mode = off" in build, "the copy must not write into the archive it reads"
    assert "pg_cron" in build and "pg_net" in build
    assert "containers/${temp}?force=true&v=true" in build, "the copy is removed afterwards"


def test_both_database_versions_have_the_tool_that_saves_changes():
    """Postgres 15's image brings WAL-G. That of 17 does not, so Studio's image hands it over."""
    db = _service_block(_compose_text(), "db")
    tag = re.search(r"image: supabase/postgres:\$\{SOCKET_POSTGRES:-(15\.[\d.]+)\}", db).group(1)
    dockerfile = (OSS / "frontend/apps/studio/Dockerfile").read_text()
    assert f"FROM supabase/postgres:{tag} AS wal-g" in dockerfile
    job = (BACKUP / "job.mjs").read_text()
    assert "'--version']" in job, "turning it on checks that the tool is there"
