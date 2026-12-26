"""The AI routes in the gateway take the service key only."""
import pathlib

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]

# Reached without a key on purpose: workflow webhook triggers and the health check.
OPEN = {"project-api-webhooks", "project-api-health"}


def _ai_services():
    kong = yaml.safe_load((OSS / "volumes/api/kong.yml").read_text())
    found = [s for s in kong["services"] if "//project-api:" in s.get("url", "")]
    assert len(found) >= 15, "the AI routes are missing from kong.yml"
    return kong, found


def test_every_ai_route_takes_the_service_key_only():
    kong, services = _ai_services()
    for service in services:
        if service["name"] in OPEN:
            continue
        plugins = {p["name"]: p.get("config", {}) for p in service.get("plugins", [])}
        assert "key-auth" in plugins, f"{service['name']} has no key check"
        assert plugins.get("acl", {}).get("allow") == ["admin"], (
            f"{service['name']} must allow the admin group only"
        )


def test_only_the_service_key_is_in_the_admin_group():
    kong, _ = _ai_services()
    admins = [a["consumer"] for a in kong["acls"] if a["group"] == "admin"]
    assert admins == ["service_role"]
    keys = {c["username"]: c.get("keyauth_credentials") for c in kong["consumers"]}
    assert keys["service_role"] == [{"key": "${SUPABASE_SERVICE_KEY}"}]
    assert keys["anon"] == [{"key": "${SUPABASE_ANON_KEY}"}]


def test_the_open_ai_routes_are_the_two_known_ones():
    _, services = _ai_services()
    without_key = {
        s["name"] for s in services if "key-auth" not in {p["name"] for p in s.get("plugins", [])}
    }
    assert without_key == OPEN


def test_a_project_stack_never_joins_the_admin_group():
    """Keys of a project with its own stack get their own groups, so they cannot pass either."""
    helper = (OSS / "frontend/apps/studio/provisioner/kong.mjs").read_text()
    assert "group: p_${ref}_admin" in helper
    assert "group: admin" not in helper
