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
    # The socket is its only mount
    assert len(re.findall(r"^\s+- \S+:\S+", helper.split("volumes:")[1], re.M)) == 1


def test_operator_can_set_the_project_limit():
    helper = _service_block(_compose_text(), "provisioner")
    assert "SOCKET_MAX_PROJECTS: ${SOCKET_MAX_PROJECTS:-5}" in helper
    assert "SOCKET_MAX_PROJECTS=5" in (OSS / ".env.example").read_text()
