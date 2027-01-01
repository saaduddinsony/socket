"""Updates from the dashboard: how the compose file, the image and a release fit together."""
import importlib.util
import json
import pathlib
import re
import tarfile

from test_studio_self_host_wiring import _compose_text, _service_block

OSS = pathlib.Path(__file__).resolve().parents[1]
STUDIO = OSS / "frontend/apps/studio"


def _bundle_module():
    path = OSS / ".github/scripts/build-release-bundle.py"
    spec = importlib.util.spec_from_file_location("build_release_bundle", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _is_bundle_path(path):
    """The same rule as isBundlePath() in provisioner/update-lib.mjs."""
    return (
        path in ("docker-compose.yml", "volumes/api/kong.yml", ".env.example")
        or bool(re.fullmatch(r"[a-z0-9][a-z0-9-]*\.sh", path))
        or bool(re.fullmatch(r"volumes/db/[A-Za-z0-9._-]+\.sql", path))
    )


def test_image_carries_the_updater_and_compose():
    dockerfile = (STUDIO / "Dockerfile").read_text()
    assert re.search(r"COPY --from=docker/compose-bin:v[\d.]+ /docker-compose /usr/local/bin/docker-compose", dockerfile)
    assert "ARG SOCKET_VERSION" in dockerfile and "ENV SOCKET_VERSION=$SOCKET_VERSION" in dockerfile
    for name in ("update.mjs", "update-lib.mjs", "restore-schemas.mjs"):
        assert (STUDIO / "provisioner" / name).is_file()


def test_release_source_is_set_on_the_helper_not_chosen_by_a_request():
    """The helper holds the Docker socket, so a request may only ever name a version."""
    helper = _service_block(_compose_text(), "provisioner")
    assert "SOCKET_UPDATE_REPO: ${SOCKET_UPDATE_REPO:-saaduddinsony/socket}" in helper
    assert "SOCKET_UPDATE_MIRROR: ${SOCKET_UPDATE_MIRROR:-}" in helper
    server = (STUDIO / "provisioner/server.mjs").read_text()
    start = server[server.index("async function startUpdate") : server.index("function readBody")]
    assert "process.env.SOCKET_UPDATE_REPO" in start
    assert "body." not in start
    assert "startUpdate(body.version, body.backup)" in server


def test_studio_can_check_and_the_check_can_be_turned_off():
    studio = _service_block(_compose_text(), "studio")
    assert "SOCKET_UPDATE_CHECK: ${SOCKET_UPDATE_CHECK:-true}" in studio
    env = (OSS / ".env.example").read_text()
    for key in ("SOCKET_UPDATE_CHECK=true", "SOCKET_UPDATE_REPO=saaduddinsony/socket", "SOCKET_UPDATE_MIRROR="):
        assert key in env


def test_updater_container_is_outside_the_compose_project():
    """compose up --remove-orphans, which the updater runs, must not remove the updater."""
    server = (STUDIO / "provisioner/server.mjs").read_text()
    create = server[server.index("/containers/create?name=${UPDATER}") :]
    create = create[: create.index("/start`")]
    assert "Labels: { 'socket.updater': version }" in create
    assert "no-new-privileges:true" in create
    assert "Privileged" not in create


def test_new_compose_variables_have_defaults():
    """An update replaces docker-compose.yml but never adds keys to .env, and a hosting panel
    rewrites .env from its own settings anyway. So a variable added after the first release
    with updates must work when it is missing."""
    known = set((OSS / "tests/compose-bare-variables.txt").read_text().split())
    bare = set(re.findall(r"\$\{([A-Z0-9_]+)\}", _compose_text()))
    added = sorted(bare - known)
    assert not added, f"give these a default, as in ${{NAME:-value}}: {added}"


def test_release_bundle_holds_only_what_the_updater_accepts(tmp_path):
    module = _bundle_module()
    manifest = module.build("1.2.3", tmp_path, notes="Notes", url="https://example.com/r")
    archive = tmp_path / "socket-stack-1.2.3.tar.gz"
    with tarfile.open(archive) as tar:
        members = tar.getmembers()
    names = [member.name for member in members]
    assert "docker-compose.yml" in names and "volumes/api/kong.yml" in names
    assert all(member.isfile() for member in members)
    assert all(_is_bundle_path(name) for name in names), names
    assert ".env" not in names and not any(name.startswith("volumes/storage") for name in names)

    written = json.loads((tmp_path / "socket-release.json").read_text())
    assert written == manifest
    assert written["version"] == "1.2.3"
    assert written["bundle"]["name"] == archive.name
    import hashlib

    assert written["bundle"]["sha256"] == hashlib.sha256(archive.read_bytes()).hexdigest()
    assert written["requires"] == {"updater": 2}


def test_the_list_of_what_is_open_only_reads_and_ships():
    script = (OSS / "list-open-to-api.sh").read_text()
    sql = script.split("<<'SQL'\n")[1]
    assert sql.startswith("set default_transaction_read_only = on;")
    assert "$" not in sql.replace("'^$'", "")
    assert sql.count(";\n") == 2, "the setting and one select"


def test_release_bundle_is_the_same_for_the_same_files(tmp_path):
    module = _bundle_module()
    first = module.build("1.2.3", tmp_path / "a")["bundle"]["sha256"]
    second = module.build("1.2.3", tmp_path / "b")["bundle"]["sha256"]
    assert first == second


def test_bundle_rule_matches_the_updater():
    lib = (STUDIO / "provisioner/update-lib.mjs").read_text()
    rule = lib[lib.index("export function isBundlePath") :]
    rule = rule[: rule.index("\n}\n")]
    for literal in ("'docker-compose.yml'", "'volumes/api/kong.yml'", "'.env.example'"):
        assert literal in rule
    assert r"/^[a-z0-9][a-z0-9-]*\.sh$/" in rule
    assert r"/^volumes\/db\/[A-Za-z0-9._-]+\.sql$/" in rule


def test_release_workflow_publishes_the_image_before_the_release():
    workflow = (OSS / ".github/workflows/release.yml").read_text()
    assert workflow.index("imagetools create") < workflow.index("Publish the release")
    assert "SOCKET_VERSION=${{ needs.version.outputs.version }}" in workflow
    # Servers run on x86 and on ARM: a version must never lack one of them
    assert "linux/amd64" in workflow and "linux/arm64" in workflow
    assert "build-release-bundle.py" in workflow


def test_the_release_has_notes_written_for_people():
    """The dashboard shows the first lines of a release's notes after an update, so they
    are written by hand and the Release workflow starts from them."""
    root = pathlib.Path(__file__).resolve().parent.parent
    version = (root / "version.txt").read_text().strip()
    notes = root / "release-notes" / f"{version}.md"
    assert notes.is_file(), f"write release-notes/{version}.md before releasing {version}"
    first = notes.read_text().strip().splitlines()[0]
    assert first and not first.startswith("#"), "start with a plain sentence, not a heading"
    workflow = (root / ".github/workflows/release.yml").read_text()
    assert 'release-notes/${VERSION}.md' in workflow
