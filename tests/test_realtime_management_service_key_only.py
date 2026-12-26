"""Realtime's management routes in the gateway take the service key only."""
import pathlib

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]


def _realtime_services():
    kong = yaml.safe_load((OSS / "volumes/api/kong.yml").read_text())
    return {
        s["name"]: s for s in kong["services"] if s.get("host") == "realtime-dev.supabase-realtime"
    }


def _allowed(service):
    plugins = {p["name"]: p.get("config", {}) for p in service.get("plugins", [])}
    assert "key-auth" in plugins, f"{service['name']} has no key check"
    return plugins["acl"]["allow"]


def test_the_management_api_allows_the_admin_group_only():
    service = _realtime_services()["realtime-v1-rest"]
    assert service["path"] == "/api"
    assert service["routes"][0]["paths"] == ["/realtime/v1/api"]
    assert _allowed(service) == ["admin"]


def test_only_broadcast_and_the_socket_answer_app_keys():
    services = _realtime_services()
    open_to_apps = {name for name, s in services.items() if "anon" in _allowed(s)}
    assert open_to_apps == {"realtime-v1-ws", "realtime-v1-rest-broadcast"}
    broadcast = services["realtime-v1-rest-broadcast"]
    assert broadcast["path"] == "/api/broadcast"
    assert broadcast["routes"][0]["paths"] == ["/realtime/v1/api/broadcast"]
    # The socket route must not lead to the management API either
    assert services["realtime-v1-ws"]["path"] == "/socket"


def test_realtime_is_started_again_by_an_update():
    """Realtime writes its settings afresh on start, so the compose file can ask for one."""
    compose = yaml.safe_load((OSS / "docker-compose.yml").read_text())
    environment = compose["services"]["realtime"]["environment"]
    assert environment["SEED_SELF_HOST"] == "true"
    assert "SOCKET_REALTIME_REVISION" in environment
