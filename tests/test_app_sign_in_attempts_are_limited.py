"""The gateway slows password guessing against app users, and new passwords need 8 characters."""
import pathlib
import re

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
KONG_TEXT = (OSS / "volumes/api/kong.yml").read_text()
KONG = yaml.safe_load(KONG_TEXT)
COMPOSE = yaml.safe_load((OSS / "docker-compose.yml").read_text())["services"]


def _guard():
    auth = next(s for s in KONG["services"] if s["name"] == "auth-v1")
    plugin = next(p for p in auth["plugins"] if p["name"] == "pre-function")
    return plugin["config"]


def test_the_sign_in_route_counts_failed_passwords():
    config = _guard()
    access = "\n".join(config["access"])
    after = "\n".join(config["header_filter"])
    assert "'/auth/v1/token'" in access and "'password'" in access
    assert "kong.response.exit(429" in access
    assert "counters:incr(keys[i], 1, 0, 900)" in after
    # A sign-in that works clears the count of that address and account only
    assert "counters:delete(keys[1])" in after


def test_only_the_limit_goes_through_the_shell_that_reads_kong_yml():
    config = _guard()
    code = "\n".join(config["access"] + config["header_filter"])
    code = code.replace("'${SOCKET_SIGNIN_MAX_FAILURES}'", "")
    assert not re.search(r'["$`\\]', code)


def test_the_gateway_gets_the_limit_with_a_default():
    kong = COMPOSE["kong"]["environment"]
    assert kong["SOCKET_SIGNIN_MAX_FAILURES"] == "${SOCKET_SIGNIN_MAX_FAILURES:-10}"
    assert "pre-function" in kong["KONG_PLUGINS"].split(",")


def test_project_stacks_copy_the_plugin_between_the_marker_lines():
    start = KONG_TEXT.index("# socket-signin-guard:start")
    end = KONG_TEXT.index("# socket-signin-guard:end")
    assert "socket_signin_keys" in KONG_TEXT[start:end]
    helper = (OSS / "frontend/apps/studio/provisioner/kong.mjs").read_text()
    assert "socket-signin-guard:start" in helper and "socket-signin-guard:end" in helper


def test_new_passwords_need_eight_characters_by_default():
    for service in ("auth", "studio"):
        value = COMPOSE[service]["environment"]["GOTRUE_PASSWORD_MIN_LENGTH"]
        assert value == "${GOTRUE_PASSWORD_MIN_LENGTH:-8}"
