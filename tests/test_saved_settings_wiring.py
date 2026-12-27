"""Settings saved in Studio must win over docker-compose.yml and .env after every redeploy.

Studio writes them into the service-config volume, and a service reads its file there on
every start, after the values the compose file gives it."""
import pathlib
import re
import subprocess

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
COMPOSE = yaml.safe_load((OSS / "docker-compose.yml").read_text())
SERVICES = COMPOSE["services"]
KONG = yaml.safe_load((OSS / "volumes/api/kong.yml").read_text())
VOLUME = "default_service-config"


def _script(service):
    """The start script as the container gets it: compose turns $$ into $."""
    entrypoint = SERVICES[service]["entrypoint"]
    assert entrypoint[:2] == ["sh", "-c"]
    return entrypoint[2].replace("$$", "$")


def test_studio_writes_the_folder_the_services_read():
    studio = SERVICES["studio"]
    folder = studio["environment"]["SOCKET_SERVICE_CONFIG_DIR"]
    assert f"{VOLUME}:{folder}" in studio["volumes"]
    assert VOLUME in COMPOSE["volumes"]
    dockerfile = (OSS / "frontend/apps/studio/Dockerfile").read_text()
    # A new volume takes its owner from this folder in the image, or Studio cannot write it
    assert re.search(rf"mkdir -p .*{re.escape(folder)}", dockerfile)


def test_storage_reads_its_saved_settings_on_every_start():
    storage = SERVICES["storage"]
    mount = next(v for v in storage["volumes"] if isinstance(v, dict) and v["source"] == VOLUME)
    assert mount["target"] == "/etc/socket-config"
    assert mount["read_only"] is True
    # Storage must not fill the new volume first: Studio could not write it afterwards
    assert mount["volume"]["nocopy"] is True
    script = _script("storage")
    assert "for f in /etc/socket-config/storage.env /etc/socket-config/storage-place.env; do" in script
    # The image's own start, with the image's own command, after the catalog of analytics buckets
    assert script.rstrip().endswith('exec docker-entrypoint.sh "$@"')
    assert storage["command"][0] == "node"
    assert storage["command"][-1] == "dist/start/server.js"


def test_the_start_script_runs_with_and_without_a_saved_file(tmp_path):
    script = _script("storage")
    saved = tmp_path / "storage.env"
    stub = tmp_path / "docker-entrypoint.sh"
    stub.write_text('#!/bin/sh\necho "limit=$FILE_SIZE_LIMIT args=$*"\n')
    stub.chmod(0o755)
    script = script.replace("/etc/socket-config", str(tmp_path))
    env = {"PATH": f"{tmp_path}:/usr/bin:/bin", "FILE_SIZE_LIMIT": "52428800"}

    def run():
        return subprocess.run(
            ["sh", "-c", script, "socket-start", "node", "dist/start/server.js"],
            env=env, capture_output=True, text=True, check=True,
        ).stdout.strip()

    assert run() == "limit=52428800 args=node dist/start/server.js"
    saved.write_text("FILE_SIZE_LIMIT='1048576'\n")
    assert run() == "limit=1048576 args=node dist/start/server.js"


def test_studio_shows_the_values_the_services_start_with():
    studio = SERVICES["studio"]["environment"]
    assert studio["PGRST_DB_SCHEMAS"] == SERVICES["rest"]["environment"]["PGRST_DB_SCHEMAS"]
    assert str(studio["SOCKET_STORAGE_FILE_SIZE_LIMIT"]) == str(
        SERVICES["storage"]["environment"]["FILE_SIZE_LIMIT"]
    )


def test_the_data_api_may_read_its_settings_from_the_database():
    """Studio saves the exposed schemas on the database role. PostgREST reads them there
    unless this is turned off."""
    rest = SERVICES["rest"]["environment"]
    assert str(rest.get("PGRST_DB_CONFIG", "true")).lower() == "true"
    assert rest.get("PGRST_DB_CHANNEL_ENABLED", "true") in ("true", True)


def test_graphql_has_an_address_with_the_same_key_check_as_the_data_api():
    services = {s["name"]: s for s in KONG["services"]}
    graphql = services["graphql-v1"]
    assert graphql["url"] == "http://rest:3000/rpc/graphql"
    assert graphql["routes"][0]["paths"] == ["/graphql/v1"]
    plugins = {p["name"]: p.get("config", {}) for p in graphql["plugins"]}
    assert plugins["request-transformer"]["add"]["headers"] == ["Content-Profile: graphql_public"]
    assert plugins["key-auth"]["hide_credentials"] is True
    rest = {p["name"]: p.get("config", {}) for p in services["rest-v1"]["plugins"]}
    assert plugins["acl"]["allow"] == rest["acl"]["allow"]
    assert "request-transformer" in SERVICES["kong"]["environment"]["KONG_PLUGINS"].split(",")
