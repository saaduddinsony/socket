"""The services a project can switch on: Realtime, image resizing, AI."""
import re
from pathlib import Path

import yaml

OSS = Path(__file__).resolve().parent.parent
PROVISIONER = OSS / "frontend" / "apps" / "studio" / "provisioner"
SERVICES = PROVISIONER / "services"


def _compose():
    return yaml.safe_load((OSS / "docker-compose.yml").read_text())


def test_every_service_file_is_listed_in_the_registry():
    index = (SERVICES / "index.mjs").read_text()
    files = sorted(
        path.stem for path in SERVICES.glob("*.mjs") if path.stem != "index" and ".test" not in path.name
    )
    assert files, "no service files found"
    for name in files:
        assert f"from './{name}.mjs'" in index, f"services/{name}.mjs is not imported by the registry"
    listed = re.search(r"export const SERVICES = \[([^\]]*)\]", index).group(1)
    assert sorted(part.strip() for part in listed.split(",") if part.strip()) == files


def test_the_default_stack_has_what_the_services_copy_from():
    """A service is offered only when the default container it copies exists."""
    services = _compose()["services"]
    needed = set()
    for path in SERVICES.glob("*.mjs"):
        match = re.search(r"needs: \[([^\]]*)\]", path.read_text())
        if match:
            needed.update(re.findall(r"'([^']+)'", match.group(1)))
    assert needed >= {"realtime", "imgproxy", "project-api", "project-worker", "redis"}
    for name in needed:
        assert name in services, f"docker-compose.yml has no {name} service"
        assert services[name]["container_name"] == f"default-{name}"


def test_the_gateway_can_send_a_project_to_its_realtime_tenant():
    """A project's Realtime route changes the Host header, which needs this Kong plugin."""
    kong = _compose()["services"]["kong"]["environment"]
    assert "request-transformer" in kong["KONG_PLUGINS"].split(",")
    realtime = _compose()["services"]["realtime"]
    assert "realtime-dev.supabase-realtime" in realtime["networks"]["default"]["aliases"]
    assert "realtime-dev.supabase-realtime" in (SERVICES / "realtime.mjs").read_text()


def test_no_project_route_leads_to_realtimes_management_api():
    """Realtime's /api/tenants lists every project with its database password."""
    source = (SERVICES / "realtime.mjs").read_text()
    routes = re.findall(r"route\(\s*'([^']+)',\s*`\$\{upstream\}([^`]*)`", source)
    assert sorted(routes) == [("realtime-broadcast", "/api/broadcast"), ("realtime-ws", "/socket")]


def test_only_the_service_key_reaches_a_projects_ai_routes():
    source = (SERVICES / "ai.mjs").read_text()
    assert "keyAuth({ serviceKeyOnly: true" in source
    kong = (PROVISIONER / "kong.mjs").read_text()
    assert "serviceKeyOnly ? '' :" in kong


def test_switching_a_service_never_removes_a_volume():
    """Volumes are removed in one place only: deleting a project with its data."""
    server = (PROVISIONER / "server.mjs").read_text()
    apply = server[server.index("async function applyServices") : server.index("async function switchServices")]
    assert "/volumes/" not in apply.replace("/volumes/create", "")
    assert "'DELETE', `/volumes/" not in apply


def test_the_helper_gives_service_hooks_a_fixed_set_of_tools():
    """Hooks get no Docker access of their own: nothing that can create a container."""
    server = (PROVISIONER / "server.mjs").read_text()
    tools = server[server.index("const tools = {") : server.index("async function waitHealthy")]
    assert re.findall(r"^  (?:async )?(\w+)", tools, re.M) == ["execIn", "defaultContainer", "defaultToken", "fetchJson"]
    for path in SERVICES.glob("*.mjs"):
        if ".test" in path.name:
            continue
        text = path.read_text()
        assert "docker.mjs" not in text, f"{path.name} must not talk to Docker itself"
        assert "process.env" not in text, f"{path.name} must take its settings from the context"
