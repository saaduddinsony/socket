"""The address /rest/v1/ lists every table, column and function. Only the service key gets it."""
import pathlib

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
SERVICES = yaml.safe_load((OSS / "volumes/api/kong.yml").read_text())["services"]


def _service(name):
    return next(s for s in SERVICES if s["name"] == name)


def _allowed(service):
    return next(p for p in service["plugins"] if p["name"] == "acl")["config"]["allow"]


def test_the_root_of_the_data_api_takes_the_service_key_only():
    root = _service("rest-v1-root")
    assert _allowed(root) == ["admin"]
    assert any(p["name"] == "key-auth" for p in root["plugins"])
    # An exact address: tables under /rest/v1/<name> stay with the normal route.
    # The backslash is for the shell that reads kong.yml and is gone in the gateway.
    assert root["routes"][0]["paths"] == ["/rest/v1/?\\$"]
    assert root["url"] == _service("rest-v1")["url"]


def test_tables_stay_open_to_app_keys():
    rest = _service("rest-v1")
    assert rest["routes"][0]["paths"] == ["/rest/v1"]
    assert _allowed(rest) == ["admin", "anon"]


def test_project_stacks_get_the_same_route():
    helper = (OSS / "frontend/apps/studio/provisioner/kong.mjs").read_text()
    assert "'rest-root'" in helper and "'/rest/v1/?$'" in helper
