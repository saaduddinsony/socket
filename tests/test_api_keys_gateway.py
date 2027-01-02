"""API keys made in the dashboard: what the gateway file and the compose file must keep."""
from pathlib import Path

import yaml

OSS = Path(__file__).resolve().parents[1]
KONG_TEXT = (OSS / "volumes/api/kong.yml").read_text()
COMPOSE = yaml.safe_load((OSS / "docker-compose.yml").read_text())
KONG_SERVICE = COMPOSE["services"]["kong"]


def test_the_key_plugin_is_the_last_section_of_the_gateway_file():
    # The gateway's start command appends one more plugin to the end of the file
    kong = yaml.safe_load(KONG_TEXT)
    assert list(kong)[-1] == "plugins"
    assert [plugin["name"] for plugin in kong["plugins"]] == ["pre-function", "post-function"]
    assert KONG_TEXT.endswith("\n")


def test_the_start_command_adds_to_that_section_and_starts_no_second_one():
    entrypoint = KONG_SERVICE["entrypoint"]
    assert 'printf "  - name: prometheus\\n"' in entrypoint
    assert "plugins:" not in entrypoint
    # Whether the first keys were turned off is known before the first request
    assert ". /etc/socket-config/kong.env" in entrypoint
    assert "post-function" in KONG_SERVICE["environment"]["KONG_PLUGINS"].split(",")


def test_the_helper_finds_where_to_write_the_keys():
    begin = KONG_TEXT.index("-- socket-keys-begin")
    end = KONG_TEXT.index("-- socket-keys-end")
    table = KONG_TEXT[begin:end]
    assert "anon = '${SUPABASE_ANON_KEY}'" in table
    assert "service = '${SUPABASE_SERVICE_KEY}'" in table
    assert "'${SOCKET_LEGACY_API_KEYS}' ~= 'off'" in table


def test_the_key_plugin_survives_the_shell_the_file_goes_through():
    block = KONG_TEXT[KONG_TEXT.index("\nplugins:\n"):]
    code = "\n".join(line for line in block.splitlines() if not line.startswith("#"))
    for variable in ("${SUPABASE_ANON_KEY}", "${SUPABASE_SERVICE_KEY}", "${SOCKET_LEGACY_API_KEYS}", "${SOCKET_DEFAULT_BANS}"):
        code = code.replace(variable, "")
    for forbidden in ('"', "$", "`", "\\"):
        assert forbidden not in code, forbidden


def test_socket_services_use_the_port_that_is_not_published():
    listen = KONG_SERVICE["environment"]["KONG_PROXY_LISTEN"]
    assert "0.0.0.0:8000" in listen and "kong-internal:8002" in listen
    assert not any("8002" in str(port) for port in KONG_SERVICE["ports"])
    for name in ("studio", "project-api", "project-worker"):
        assert COMPOSE["services"][name]["environment"]["SUPABASE_URL"] == "http://kong-internal:8002"
    # The plugin lets the first keys through there, and only there
    assert "kong.request.get_port() ~= 8002" in KONG_TEXT


def test_the_gateway_reads_the_settings_folder_without_owning_it():
    mount = next(
        volume
        for volume in KONG_SERVICE["volumes"]
        if isinstance(volume, dict) and volume["source"] == "default_service-config"
    )
    assert mount["target"] == "/etc/socket-config"
    assert mount["read_only"] is True
    assert mount["volume"]["nocopy"] is True
