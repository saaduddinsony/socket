"""Vector buckets and analytics buckets: how docker-compose.yml and the project helper set them up."""
import pathlib
import re

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
STUDIO = OSS / "frontend/apps/studio"
SERVICES = yaml.safe_load((OSS / "docker-compose.yml").read_text())["services"]
STORAGE = SERVICES["storage"]


def _helper_statements():
    spec = (STUDIO / "provisioner/spec.mjs").read_text()
    block = spec[spec.index("export const STORAGE_PREPARE_SQL = [") :]
    return re.findall(r"^  '(.+)',$", block[: block.index("\n]")], re.M)


def test_default_project_and_own_stacks_prepare_the_same():
    """One list is in the compose file and one in the helper. A project of either kind needs all."""
    script = SERVICES["storage-prepare"]["command"][0]
    statements = re.findall(r"-c '([^']+)'", script)
    assert statements and statements == _helper_statements()


def test_restoring_an_older_backup_prepares_too():
    """A backup from before these buckets brings back a database without their schemas."""
    script = (OSS / "restore-backup.sh").read_text()
    start = script.index("for statement in")
    loop = script[start : script.index("\ndone\n", start)]
    assert re.findall(r"^  '([^']+)'(?: \\|; do)$", loop, re.M) == _helper_statements()


def test_every_way_a_project_gets_a_new_storage_prepares_first():
    """updateStack brings a project's containers to an installed release. It is not in every
    branch yet; where it is, Storage would start with buckets on and nowhere to put them."""
    server = (STUDIO / "provisioner/server.mjs").read_text()
    ways = re.findall(r"^async function (createProject|upgradeStorage|updateStack)\(", server, re.M)
    assert {"createProject", "upgradeStorage"} <= set(ways)
    for way in ways:
        body = server[server.index(f"async function {way}(") :]
        assert "prepareForStorage(" in body[: body.index("\n}\n")], way


def test_preparing_can_never_keep_storage_from_starting():
    service = SERVICES["storage-prepare"]
    script = service["command"][0].strip().splitlines()
    assert script[-1] == "exit 0"
    assert all("||" in line for line in script[:-1])
    assert "$" not in service["command"][0], "compose reads a dollar sign as a variable"
    assert service["restart"] == "no"
    assert service["image"] == SERVICES["db"]["image"], "a second image would have to be downloaded"
    for name in ("storage-prepare", "storage-catalog"):
        assert STORAGE["depends_on"][name] == {"condition": "service_completed_successfully"}


def test_the_catalog_file_comes_from_the_studio_image():
    """The updater of installed servers accepts a fixed list of files in a release, and this is
    not one of them. In the image it always arrives with the release it belongs to."""
    service = SERVICES["storage-catalog"]
    assert service["image"] == SERVICES["studio"]["image"]
    assert service["command"][0].strip().splitlines()[-1] == "exit 0"
    assert "provisioner/iceberg-catalog.mjs" in service["command"][0]
    assert (STUDIO / "provisioner/iceberg-catalog.mjs").is_file()
    assert service["network_mode"] == "none"
    assert "default_storage-catalog:/opt/socket:ro" in STORAGE["volumes"]


def test_a_new_release_restarts_storage_with_its_catalog():
    release = STORAGE["environment"]["SOCKET_CATALOG_RELEASE"]
    assert release == SERVICES["studio"]["image"].split(":", 1)[1]


def test_storage_starts_when_the_catalog_cannot():
    command = STORAGE["command"]
    assert command[:2] == ["node", "--import"] and command[-1] == "dist/start/server.js"
    assert ".catch(" in command[2] and "ICEBERG_ENABLED='false'" in command[2]


def test_the_catalog_answers_inside_its_own_container_only():
    """A project's SQL can send web requests, so nothing on the shared network may answer them."""
    source = (STUDIO / "provisioner/iceberg-catalog.mjs").read_text()
    assert re.findall(r"\.listen\(([^)]*)\)", source) == ["0, '127.0.0.1', resolve"]
    assert "crypto.randomBytes(32)" in source
    compose = (OSS / "docker-compose.yml").read_text()
    assert "ICEBERG_CATALOG_URL" not in compose and "ICEBERG_CATALOG_AUTH_TOKEN" not in compose


def test_vectors_are_kept_in_the_projects_own_database():
    env = STORAGE["environment"]
    assert env["VECTOR_BUCKET_PROVIDER"] == "pgvector"
    assert env["VECTOR_DATABASE_URL"].startswith(env["DATABASE_URL"] + "?options=")
    # Storage would otherwise make a second database, or stop when it may not make the schema
    assert env["VECTOR_DATABASE_CREATE"] == "false"
    assert env["VECTOR_STORE_MIGRATIONS_ENABLED"] == "false"


def test_the_new_schemas_are_not_offered_by_the_data_api():
    example = (OSS / ".env.example").read_text()
    exposed = re.search(r"^PGRST_DB_SCHEMAS=(.*)$", example, re.M).group(1)
    assert "storage_vectors" not in exposed and "storage_catalog" not in exposed
