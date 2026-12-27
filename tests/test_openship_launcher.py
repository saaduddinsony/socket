"""OpenShip does not run Docker Compose: it reads a compose file into its own list of
services and starts them itself. deploy/openship/docker-compose.yml is written for that,
and these tests keep it inside what such a platform accepts."""
import json
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
COMPOSE = ROOT / "deploy/openship/docker-compose.yml"
MAIN_COMPOSE = ROOT / "docker-compose.yml"


def _service():
    services = yaml.safe_load(COMPOSE.read_text())["services"]
    assert list(services) == ["socket"], "the platform must start exactly one service"
    return services["socket"]


def test_manifest_selects_the_launcher_file():
    manifest = json.loads((ROOT / "openship.json").read_text())
    assert (ROOT / manifest["composePath"]).resolve() == COMPOSE


def test_image_is_pinned():
    image = _service()["image"]
    assert not image.endswith(":latest") and ":" in image.rsplit("/", 1)[-1], image


def test_only_the_docker_socket_is_mounted():
    # A path relative to the repository is not mounted by the platform at all
    assert _service()["volumes"] == ["/var/run/docker.sock:/var/run/docker.sock"]


def test_no_values_the_platform_would_freeze():
    # The platform saves interpolated values at import time, and they then win over a
    # variable set later. So nothing here may be read from a variable.
    svc = _service()
    assert "environment" not in svc
    text = COMPOSE.read_text()
    code = "\n".join(line for line in text.splitlines() if not line.lstrip().startswith("#"))
    assert not re.search(r"(?<!\$)\$\{", code), "use $${VAR} so the shell reads it, not the platform"


def test_nothing_the_platform_ignores():
    # Keys a platform of this kind drops without saying so
    ignored = {"container_name", "user", "networks", "network_mode", "cap_drop", "read_only", "depends_on"}
    assert not ignored & set(_service())


def test_port_is_the_gateway_port_without_a_host_port():
    assert _service()["ports"] == ["8000"]


def test_script_starts_the_launcher_of_the_studio_image():
    script = _service()["command"][-1]
    studio = yaml.safe_load(MAIN_COMPOSE.read_text())["services"]["studio"]["image"]
    assert studio.split(":")[0] + ":" in script
    assert "apps/studio/provisioner/launch.mjs" in script
    assert (ROOT / "frontend/apps/studio/provisioner/launch.mjs").is_file()
    # Root, for the Docker socket, and the install folder at the same path on both sides
    assert "--user 0" in script and '-v "$$dir:$$dir"' in script
    # The helper container must never outlive a redeploy as a stale copy
    assert "docker container rm --force socket-launcher" in script


def test_install_writes_what_the_full_stack_needs():
    """Every variable the full compose file needs without a default is either a secret the
    launcher makes or a setting of .env.example."""
    lib = (ROOT / "frontend/apps/studio/provisioner/launch-lib.mjs").read_text()
    secrets = set(re.findall(r"'([A-Z_]+)'", lib.split("SECRET_KEYS = [")[1].split("]")[0]))
    example = {
        line.split("=", 1)[0]
        for line in (ROOT / ".env.example").read_text().splitlines()
        if re.match(r"^[A-Z_]+=", line)
    }
    bare = set(re.findall(r"\$\{([A-Z_]+)\}", MAIN_COMPOSE.read_text()))
    missing = bare - secrets - example
    assert not missing, f"a new install would start without: {sorted(missing)}"


def test_readme_says_what_the_host_mount_setting_allows():
    """The setting opens the whole OpenShip server, so the README must say so where it is set."""
    readme = (ROOT / "README.md").read_text()
    section = readme[readme.index("Option D: Deploy on OpenShip") : readme.index("## Backups")]
    assert "OPENSHIP_ALLOW_HOST_BIND_MOUNTS=true" in section
    assert "every project on it" in section
    assert "controls the server" in section


def test_launcher_shows_the_helper_the_secret_the_helper_expects():
    """The helper checks its own secret file when the compose file gives it one (0.10.0 on)."""
    compose = yaml.safe_load((ROOT / "docker-compose.yml").read_text())
    helper_env = compose["services"]["provisioner"]["environment"]
    launcher = (ROOT / "frontend/apps/studio/provisioner/launch.mjs").read_text()
    if "SOCKET_PROVISIONER_TOKEN_FILE" in helper_env:
        assert "helperTokenFile(" in launcher
        assert "execIn(`${PREFIX}provisioner`" in launcher
