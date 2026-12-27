"""Services that answer without asking for a key listen only on the internal network.

The table service (pg-meta), image resizing (imgproxy) and redis trust whoever reaches them.
Containers of projects with their own stack sit on `default-network`, so none of the three
may listen there: each binds to a name that exists only on `default-internal`. The network
list alone is not enough, because an update keeps the networks a container already had.
"""
import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parent.parent
COMPOSE_TEXT = (ROOT / "docker-compose.yml").read_text()
COMPOSE = yaml.safe_load(COMPOSE_TEXT)
SERVICES = COMPOSE["services"]
KONG = (ROOT / "volumes" / "api" / "kong.yml").read_text()
STUDIO = ROOT / "frontend" / "apps" / "studio"


def networks_of(service):
    networks = SERVICES[service].get("networks") or ["default"]
    return set(networks.keys() if isinstance(networks, dict) else networks)


def aliases_of(service, network):
    networks = SERVICES[service].get("networks")
    if not isinstance(networks, dict):
        return []
    return (networks.get(network) or {}).get("aliases", [])


def test_the_internal_network_exists_under_a_fixed_name():
    assert COMPOSE["networks"]["internal"]["name"] == "default-internal"


def test_the_internal_names_exist_on_the_internal_network_only():
    for service in ("meta", "imgproxy", "redis", "kong"):
        assert aliases_of(service, "internal") == [f"{service}-internal"]
        assert aliases_of(service, "default") == []


def test_table_service_listens_on_the_internal_name_only():
    meta = SERVICES["meta"]
    assert meta["environment"]["PG_META_HOST"] == "meta-internal"
    # Its health check must ask where it listens, or the service never counts as started
    assert "meta-internal:8080/health" in " ".join(meta["healthcheck"]["test"])


def test_image_resizing_listens_on_the_internal_name_only():
    assert SERVICES["imgproxy"]["environment"]["IMGPROXY_BIND"] == "imgproxy-internal:5001"


def test_redis_listens_on_the_internal_name_and_to_its_own_health_check_only():
    redis = SERVICES["redis"]
    assert redis["command"] == ["redis-server", "--bind", "redis-internal", "127.0.0.1"]
    assert networks_of("redis") == {"internal"}


def test_callers_are_on_both_networks_and_use_the_internal_names():
    for caller in ("studio", "kong", "storage", "project-api", "project-worker"):
        assert {"default", "internal"} <= networks_of(caller), caller
    assert SERVICES["studio"]["environment"]["STUDIO_PG_META_URL"] == "http://meta-internal:8080"
    assert SERVICES["storage"]["environment"]["IMGPROXY_URL"] == "http://imgproxy-internal:5001"
    for caller in ("project-api", "project-worker"):
        for name in ("CELERY_BROKER_URL", "CELERY_RESULT_BACKEND"):
            assert SERVICES[caller]["environment"][name] == "redis://redis-internal:6379/0"
    assert "url: http://meta-internal:8080" in KONG


def test_nothing_names_the_old_addresses():
    old = re.compile(r"//(?:default-)?(?:meta:8080|imgproxy:5001|redis:6379)")
    assert not old.search(COMPOSE_TEXT)
    assert not old.search(KONG)
    # The dashboard's own check that each service answers
    resources = (STUDIO / "pages/api/platform/infrastructure/server-resources.ts").read_text()
    for service in ("meta", "redis"):
        assert f"host: '{service}'" not in resources
        assert f"host: '{service}-internal'" in resources


def test_only_trusted_services_join_the_internal_network():
    members = {name for name in SERVICES if "internal" in networks_of(name)}
    assert members == {
        "studio",
        "kong",
        "storage",
        "meta",
        "imgproxy",
        "redis",
        "project-api",
        "project-worker",
    }
