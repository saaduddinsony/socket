"""Which Auth addresses the gateway lets through without an API key.

Browsers coming back from a sign-in provider, identity providers and other apps have no
key. Everything else under /auth/v1 keeps its key check, and /auth/v1/admin the service key.
"""
import pathlib
import re

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
KONG = yaml.safe_load((OSS / "volumes/api/kong.yml").read_text())
AUTH = {s["name"]: s for s in KONG["services"] if s.get("url", "").startswith("http://auth:9999")}

# gateway path -> path in the Auth service
OPEN = {
    "/auth/v1/verify": "/verify",
    "/auth/v1/callback": "/callback",
    "/auth/v1/authorize": "/authorize",
    "/auth/v1/.well-known/jwks.json": "/.well-known/jwks.json",
    "/auth/v1/.well-known/oauth-authorization-server": "/.well-known/oauth-authorization-server",
    "/auth/v1/.well-known/openid-configuration": "/.well-known/openid-configuration",
    "/auth/v1/sso/saml/acs": "/sso/saml/acs",
    "/auth/v1/sso/saml/metadata": "/sso/saml/metadata",
    "/auth/v1/oauth/authorize$": "/oauth/authorize",
    "/auth/v1/oauth/token$": "/oauth/token",
    "/auth/v1/oauth/userinfo$": "/oauth/userinfo",
    "/auth/v1/oauth/clients/register$": "/oauth/clients/register",
}


def _plugins(service):
    return {p["name"]: p.get("config", {}) for p in service.get("plugins", [])}


def _open_services():
    return {name: s for name, s in AUTH.items() if "key-auth" not in _plugins(s)}


def test_exactly_these_auth_addresses_need_no_key():
    found = {}
    for service in _open_services().values():
        [route] = service["routes"]
        [path] = route["paths"]
        found[path] = service["url"].removeprefix("http://auth:9999")
    assert found == OPEN


def test_everything_else_keeps_its_key_check():
    assert _plugins(AUTH["auth-v1"])["acl"]["allow"] == ["admin", "anon"]
    assert AUTH["auth-v1"]["routes"][0]["paths"] == ["/auth/v1"]
    assert _plugins(AUTH["auth-v1-admin"])["acl"]["allow"] == ["admin"]
    assert AUTH["auth-v1-admin"]["routes"][0]["paths"] == ["/auth/v1/admin"]


def test_no_open_address_leads_to_the_admin_api_or_to_consent():
    for path, upstream in OPEN.items():
        assert not upstream.startswith("/admin"), path
        assert "authorizations" not in path, path
    # /auth/v1/oauth/authorize must not also match /auth/v1/oauth/authorizations/<id>
    assert not re.match(r"/auth/v1/oauth/authorize$", "/auth/v1/oauth/authorizations/x")


def test_projects_with_their_own_stack_open_the_same_addresses():
    source = (OSS / "frontend/apps/studio/provisioner/kong.mjs").read_text()
    block = source[source.index("export const OPEN_AUTH_PATHS") :]
    block = block[: block.index("\n]\n")]
    listed = {
        f"/auth/v1{path}": upstream
        for _, upstream, path in re.findall(r"\[\s*'([^']+)',\s*'([^']+)',\s*'([^']+)',?\s*\]", block)
    }
    # verify, callback and authorize are written out next to the list
    for path in ("/auth/v1/verify", "/auth/v1/callback", "/auth/v1/authorize"):
        assert f"'{path}'" in source
        listed[path] = OPEN[path]
    assert listed == OPEN


def test_auth_knows_its_public_address():
    env = yaml.safe_load((OSS / "docker-compose.yml").read_text())["services"]["auth"]["environment"]
    for name in ("GOTRUE_JWT_ISSUER", "GOTRUE_SAML_EXTERNAL_URL", "GOTRUE_CUSTOM_OAUTH_EXTERNAL_URL"):
        assert env[name] == "${API_EXTERNAL_URL}/auth/v1", name
