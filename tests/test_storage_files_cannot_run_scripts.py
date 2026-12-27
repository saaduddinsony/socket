"""Files from Storage come from the dashboard's address, so browsers are told not to run them."""
import pathlib
import re

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
POLICY = "script-src 'none'; form-action 'none'; object-src 'none'; base-uri 'none'"


def _header_code():
    kong = yaml.safe_load((OSS / "volumes/api/kong.yml").read_text())
    storage = next(s for s in kong["services"] if s["name"] == "storage-v1")
    plugin = next(p for p in storage["plugins"] if p["name"] == "pre-function")
    return "\n".join(plugin["config"]["header_filter"])


def test_the_default_storage_route_sends_the_headers():
    code = _header_code()
    assert f"'Content-Security-Policy', [[{POLICY}]]" in code
    assert "'X-Content-Type-Options', 'nosniff'" in code


def test_the_code_survives_the_shell_that_reads_kong_yml():
    assert not re.search(r'["$`\\]', _header_code())


def test_project_stacks_send_the_same_policy():
    helper = (OSS / "frontend/apps/studio/provisioner/kong.mjs").read_text()
    assert POLICY in helper
    assert "fileHeaders()," in helper


def test_kong_loads_the_plugin_that_sets_them():
    compose = yaml.safe_load((OSS / "docker-compose.yml").read_text())
    assert "pre-function" in compose["services"]["kong"]["environment"]["KONG_PLUGINS"].split(",")
