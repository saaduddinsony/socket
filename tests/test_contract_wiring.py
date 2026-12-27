"""The Socket contract: how its routes reach Studio, and what keeps them honest."""
import json
import pathlib
import re

OSS = pathlib.Path(__file__).resolve().parents[1]
STUDIO = OSS / "frontend/apps/studio"
CONTRACT = STUDIO / "lib/api/self-hosted/contract"
ROUTES = STUDIO / "pages/api/socket/v1"


def test_release_in_the_capabilities_document_matches_version_txt():
    version = (OSS / "version.txt").read_text().strip()
    source = (CONTRACT / "version.ts").read_text()
    assert f"SOCKET_RELEASE = '{version}' // x-release-please-version" in source


def test_release_please_keeps_that_version_up_to_date():
    config = json.loads((OSS / "release-please-config.json").read_text())
    extra = config["packages"]["."].get("extra-files", [])
    assert "frontend/apps/studio/lib/api/self-hosted/contract/version.ts" in extra


def test_every_contract_route_exists():
    for route in [
        "capabilities.ts",
        "admin/settings.ts",
        "admin/schema/apply.ts",
        "admin/export.ts",
        "admin/import.ts",
        "admin/rows.ts",
        "admin/users.ts",
    ]:
        assert (ROUTES / route).is_file(), route


def test_every_route_checks_a_key_and_only_capabilities_takes_the_anon_key():
    """These routes skip the dashboard login, so each must check a project key itself."""
    for route in ROUTES.rglob("*.ts"):
        source = route.read_text()
        if route.relative_to(ROUTES).as_posix() == "stripe/webhook.ts":
            continue  # Stripe has no project key: see the next test
        assert "export default contractRoute(" in source, route
        needs = re.search(r"contractRoute\(\{ needs: '(\w+)'", source).group(1)
        expected = "anon" if route.name == "capabilities.ts" else "service"
        assert needs == expected, route


def test_the_address_for_stripe_checks_the_signature_before_anything_else():
    source = (ROUTES / "stripe/webhook.ts").read_text()
    # A parsed body is no longer what Stripe signed
    assert "bodyParser: false" in source
    engine = (STUDIO / "lib/api/self-hosted/integrations/stripe/index.ts").read_text()
    receive = engine[engine.index("export async function receiveStripeEvent"):]
    receive = receive[: receive.index("\n}\n")]
    assert receive.index("isSignedByStripe(") < receive.index("engineOf(")


def test_keys_of_other_services_are_never_written_to_a_table():
    folder = STUDIO / "lib/api/self-hosted/integrations"
    for source in folder.rglob("*.ts"):
        if source.name.endswith(".test.ts"):
            continue
        text = source.read_text()
        assert "setProjectSetting" not in text and "sealSecret" not in text, source


def test_contract_addresses_reach_the_routes_for_both_kinds_of_project():
    config = (STUDIO / "next.config.js").read_text()
    assert "source: '/socket/v1/:path*', destination: '/api/socket/v1/:path*'" in config
    assert "source: '/projects/:ref/socket/v1/:path*'" in config
    assert "destination: '/api/socket/v1/:path*?ref=:ref'" in config


def test_contract_addresses_pass_the_dashboard_login():
    auth = (STUDIO / "lib/api/self-hosted/dashboard-auth.ts").read_text()
    pattern = re.search(r"^\s+(/\^\\/\(projects.*socket\\/v1.*/),$", auth, re.M)
    assert pattern, "the contract addresses are not in PUBLIC_ROUTES"
    public = re.compile(pattern.group(1).strip("/").replace("\\/", "/"))
    assert public.match("/socket/v1/capabilities")
    assert public.match("/socket/v1/admin/schema/apply")
    assert public.match("/projects/acmeshop/socket/v1/admin/export")
    # Nothing else of the dashboard may slip through with them
    assert not public.match("/project/default/socket/v1/x")
    assert not public.match("/projects/a/b/socket/v1/x")
    assert not public.match("/api/platform/socket/v1/x")
    assert not public.match("/socket/v1/")
    assert not public.match("/socket/v2/capabilities")


def test_kong_needs_no_route_of_its_own_for_the_contract():
    """An install that updates only its Studio image gets the contract: the dashboard route carries it."""
    kong = (OSS / "volumes/api/kong.yml").read_text()
    assert "/socket/v1" not in kong


def test_a_bundle_cannot_reach_sockets_own_schemas():
    bundle = (CONTRACT / "bundle.ts").read_text()
    reserved = re.search(r"RESERVED_SCHEMAS = new Set\(\[(.*?)\]\)", bundle, re.S).group(1)
    for schema in ["auth", "storage", "realtime", "vault", "_socket_metadata", "extensions"]:
        assert f"'{schema}'" in reserved, schema


def test_conformance_suite_ships_with_its_fixture_and_docs():
    suite = OSS / "conformance"
    for path in [
        "package.json",
        "README.md",
        "bundle.mjs",
        "fixture/schema/postgres.sql",
        "tests/rest.test.mjs",
        "tests/auth.test.mjs",
        "tests/storage.test.mjs",
        "tests/realtime.test.mjs",
        "tests/socket.test.mjs",
    ]:
        assert (suite / path).is_file(), path
    assert (OSS / "docs/socket-contract.md").is_file()
    ignored = (suite / ".gitignore").read_text().split()
    assert "results/" in ignored and ".env" in ignored and "node_modules/" in ignored


def test_conformance_fixture_touches_only_its_own_names():
    """The suite runs against other people's installs: it may create and drop conf_* only."""
    sql = (OSS / "conformance/fixture/schema/postgres.sql").read_text()
    for kind, name in re.findall(
        r"\b(?:drop|create)\s+(table|policy|function)\s+(?:if\s+(?:not\s+)?exists\s+|or\s+replace\s+)?([\w.]+)",
        re.sub(r"create or replace function", "create function", sql),
        re.I,
    ):
        assert name.split(".")[-1].startswith("conf_"), f"{kind} {name}"
