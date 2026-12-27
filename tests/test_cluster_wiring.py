"""Joined servers: the cluster service is wired in the way its security depends on."""
import re
import shutil
import subprocess
from pathlib import Path

import pytest

OSS = Path(__file__).resolve().parent.parent
STUDIO = OSS / "frontend/apps/studio"


def _compose_text() -> str:
    return (OSS / "docker-compose.yml").read_text()


def _service_block(text: str, name: str) -> str:
    match = re.search(rf"^  {re.escape(name)}:\n(.*?)(?=^  [a-z][a-z0-9-]*:\n|^[a-z]+:\n|\Z)", text, re.S | re.M)
    assert match, f"service {name} not found"
    return match.group(1)


def test_cluster_service_runs_from_the_studio_image_with_its_code_in_it():
    block = _service_block(_compose_text(), "cluster")
    assert "apps/studio/cluster/hub.mjs" in block
    assert "container_name: default-cluster" in block
    dockerfile = (STUDIO / "Dockerfile").read_text()
    assert "/app/apps/studio/cluster ./apps/studio/cluster" in dockerfile
    # The volume is written by the image's own user, so its folder must exist in the image
    assert "/app/cluster-data" in dockerfile
    for name in ("hub.mjs", "node.mjs", "link.mjs", "ws.mjs", "state.mjs", "host.mjs", "replace.mjs"):
        assert (STUDIO / "cluster" / name).is_file()


def test_cluster_service_cannot_reach_docker_and_publishes_nothing():
    block = _service_block(_compose_text(), "cluster")
    assert "docker.sock" not in block
    assert "ports:" not in block
    assert "POSTGRES_PASSWORD" not in block
    assert "cap_drop:\n      - ALL" in block
    assert "no-new-privileges:true" in block
    assert "read_only: true" in block


def test_cluster_data_survives_a_redeploy_under_another_name():
    text = _compose_text()
    assert "cluster-data:/app/cluster-data" in _service_block(text, "cluster")
    assert "cluster-data:\n    name: ${SOCKET_CLUSTER_VOLUME:-socket-cluster}" in text
    assert "SOCKET_CLUSTER_VOLUME=socket-cluster" in (OSS / ".env.example").read_text()


def test_gateway_routes_only_the_link_door():
    kong = (OSS / "volumes/api/kong.yml").read_text()
    assert "url: http://cluster:3003/link" in kong
    # The control port is for Studio alone
    assert "3004" not in kong
    # Nor is the byte door to projects on joined servers
    assert "3005" not in kong
    route = kong[kong.index("- name: socket-link") : kong.index("# Studio dashboard - catch-all")]
    assert "/socket-link/v1$" in route
    # One address for everybody behind a proxy: a limit here would shut servers out
    assert "rate-limiting" not in route
    studio = _service_block(_compose_text(), "studio")
    assert "SOCKET_CLUSTER_URL: http://default-cluster:3004" in studio


def test_cluster_token_is_its_own_and_not_from_other_secrets():
    compose = _compose_text()
    cluster = _service_block(compose, "cluster")
    studio = _service_block(compose, "studio")
    # Other services can learn these two, so the cluster service must not depend on them
    assert "JWT_SECRET" not in cluster
    assert "DASHBOARD_PASSWORD" not in cluster
    assert "- cluster-token:/app/cluster-token\n" in cluster
    assert "- cluster-token:/app/cluster-token:ro" in studio
    # Studio never sees the keys of the links
    assert "cluster-data" not in studio
    for block in (cluster, studio):
        assert "SOCKET_CLUSTER_TOKEN_FILE: /app/cluster-token/token" in block


def test_joined_servers_run_the_release_this_compose_file_belongs_to():
    version = (OSS / "version.txt").read_text().strip()
    studio = _service_block(_compose_text(), "studio")
    assert f"SOCKET_NODE_IMAGE: ghcr.io/saaduddinsony/powabase-studio:${{SOCKET_STUDIO_VERSION:-{version}}}" in studio
    cluster = _service_block(_compose_text(), "cluster")
    assert f"powabase-studio:${{SOCKET_STUDIO_VERSION:-{version}}}" in cluster


def test_agent_runs_no_text_it_is_sent():
    for name in ("node.mjs", "replace.mjs", "host.mjs", "link.mjs"):
        source = (STUDIO / "cluster" / name).read_text()
        assert "child_process" not in source, name
        assert "eval(" not in source, name
        assert "new Function" not in source, name


def test_keys_are_not_in_the_database():
    for name in ("hub.mjs", "state.mjs"):
        source = (STUDIO / "cluster" / name).read_text()
        assert "_socket_metadata" not in source
        assert "POSTGRES" not in source
    # The database records only which server a project is on, never a key or a token
    metadata = (STUDIO / "lib/api/self-hosted/metadata.ts").read_text()
    assert "ADD COLUMN IF NOT EXISTS server_id TEXT" in metadata
    for word in ("link_key", "join_key", "relay_token", "cluster_token", "master_secret"):
        assert word not in metadata.lower()
    # The stand-in's token is computed when needed and handed to the helper only
    assert metadata.count("relayToken(") == 1
    assert "callProvisioner('POST', '/relays', { ref, serverId, token: relayToken(" in metadata


@pytest.mark.skipif(shutil.which("node") is None, reason="needs Node.js")
def test_link_between_two_servers_for_real():
    """Join, health over the link, refusals, removal and reconnecting, over local sockets."""
    result = subprocess.run(
        ["node", "--test", "cluster/link.e2e.mjs"],
        cwd=STUDIO,
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert result.returncode == 0, result.stdout[-4000:] + result.stderr[-2000:]
