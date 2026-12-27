"""The service that controls Docker takes a secret of its own, not one made from the JWT secret.

The JWT secret can be read by anyone who may run SQL on the default database, and the
database can send web requests (pg_net). A token made from it reached the helper."""
import pathlib

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
COMPOSE = yaml.safe_load((OSS / "docker-compose.yml").read_text())
SERVICES = COMPOSE["services"]
FILE = "/run/socket-helper/token"
VOLUME = "default_helper-secret"


def test_helper_and_studio_are_told_the_same_file():
    assert SERVICES["provisioner"]["environment"]["SOCKET_PROVISIONER_TOKEN_FILE"] == FILE
    assert SERVICES["studio"]["environment"]["SOCKET_PROVISIONER_TOKEN_FILE"] == FILE


def test_the_helper_writes_the_volume_and_studio_only_reads_it():
    assert f"{VOLUME}:/run/socket-helper" in SERVICES["provisioner"]["volumes"]
    assert f"{VOLUME}:/run/socket-helper:ro" in SERVICES["studio"]["volumes"]
    assert VOLUME in COMPOSE["volumes"]


def test_no_other_service_mounts_the_secret():
    others = {
        name
        for name, service in SERVICES.items()
        if name not in ("studio", "provisioner")
        and any(VOLUME in str(mount) for mount in service.get("volumes", []))
    }
    assert not others


def test_the_helper_uses_its_own_secret_when_it_has_the_file():
    server = (OSS / "frontend/apps/studio/provisioner/server.mjs").read_text()
    assert "tokenFile ? ownSecret(tokenFile) : provisionerToken(jwtSecret)" in server
    studio = (OSS / "frontend/apps/studio/lib/api/self-hosted/project-stack.ts").read_text()
    assert "SOCKET_PROVISIONER_TOKEN_FILE" in studio
