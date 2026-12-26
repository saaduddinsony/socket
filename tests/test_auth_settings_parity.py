"""Studio shows the Auth settings that the auth service starts with, so
docker-compose.yml gives both services the same values. A setting that differs
would make Studio show something that Auth does not do."""
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
SERVICES = yaml.safe_load((ROOT / "docker-compose.yml").read_text())["services"]
AUTH = SERVICES["auth"]["environment"]
STUDIO = SERVICES["studio"]["environment"]

# How GoTrue itself runs. Not a setting that Studio shows.
INTERNAL = ("GOTRUE_API_", "GOTRUE_DB_", "GOTRUE_JWT_", "GOTRUE_MAILER_URLPATHS_", "GOTRUE_MAILER_TEMPLATE_")


def test_studio_gets_the_values_of_the_auth_service():
    different = {k for k, v in STUDIO.items() if k.startswith("GOTRUE_") and AUTH.get(k) != v}
    assert not different, f"studio and auth disagree on {sorted(different)}"


def test_studio_gets_every_auth_setting():
    settings = {
        k
        for k in AUTH
        if k.startswith("GOTRUE_") and not k.startswith(INTERNAL) and not k.endswith("_REDIRECT_URI")
    }
    assert not settings - STUDIO.keys(), f"missing in studio: {sorted(settings - STUDIO.keys())}"


def test_studio_and_auth_share_the_settings_folder():
    [mount] = SERVICES["auth"]["volumes"]
    assert mount["source"] == "default_auth-config"
    assert mount["read_only"] is True
    assert mount["target"] in SERVICES["auth"]["command"]
    assert f"default_auth-config:{STUDIO['AUTH_CONFIG_DIR']}" in SERVICES["studio"]["volumes"]


def test_every_oauth_provider_has_a_redirect_uri():
    providers = {
        k.removesuffix("_CLIENT_ID") for k in AUTH if k.endswith("_CLIENT_ID")
    }
    missing = {p for p in providers if f"{p}_REDIRECT_URI" not in AUTH}
    assert not missing, f"providers that GoTrue refuses without a redirect URI: {missing}"
