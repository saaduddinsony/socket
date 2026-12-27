"""The log service: how docker-compose.yml wires it, and who can reach it."""
import pathlib
import re

import yaml

from test_studio_self_host_wiring import _compose_text, _service_block

OSS = pathlib.Path(__file__).resolve().parents[1]


def _compose():
    return yaml.safe_load(_compose_text())


def test_log_store_is_reachable_by_studio_and_the_helper_only():
    """The store has no login of its own. Lines can name users and addresses, so only the
    two services that need it share a network with it, and nothing is published."""
    compose = _compose()
    logs = compose["services"]["logs"]
    assert logs["networks"] == ["logs"]
    assert "ports" not in logs
    on_network = sorted(
        name for name, service in compose["services"].items() if "logs" in (service.get("networks") or [])
    )
    assert on_network == ["logs", "provisioner", "studio"]
    assert compose["networks"]["logs"]["internal"] is True
    kong = (OSS / "volumes/api/kong.yml").read_text()
    assert "logs:9428" not in kong and "default-logs" not in kong


def test_log_store_deletes_by_age_and_has_a_disk_and_memory_limit():
    logs = _service_block(_compose_text(), "logs")
    assert "-retentionPeriod=${SOCKET_LOG_RETENTION_DAYS:-7}d" in logs
    assert "-retention.maxDiskSpaceUsageBytes=${SOCKET_LOG_MAX_DISK:-2GiB}" in logs
    assert "mem_limit: ${SOCKET_LOG_MEM_LIMIT:-256m}" in logs
    assert "SOCKET_LOG_RETENTION_DAYS: ${SOCKET_LOG_RETENTION_DAYS:-7}" in _service_block(
        _compose_text(), "studio"
    )
    env = (OSS / ".env.example").read_text()
    for name in ("SOCKET_LOG_RETENTION_DAYS=7", "SOCKET_LOG_MAX_DISK=2GiB", "SOCKET_LOGS=on"):
        assert name in env, name


def test_log_lines_live_in_a_named_volume():
    """A redeploy must not delete them, and the container itself is read-only."""
    compose = _compose()
    logs = compose["services"]["logs"]
    assert logs["volumes"] == ["logs-data:/data"]
    assert "logs-data" in compose["volumes"]
    assert logs["read_only"] is True
    assert logs["cap_drop"] == ["ALL"]


def test_only_the_helper_has_access_to_docker():
    """Logs are collected by the helper, so that no second service is given Docker."""
    compose = _compose()
    with_docker = [
        name
        for name, service in compose["services"].items()
        if any("docker.sock" in str(volume) for volume in service.get("volumes") or [])
    ]
    assert with_docker == ["provisioner"]
    helper = _service_block(_compose_text(), "provisioner")
    assert "SOCKET_LOGS_URL: http://logs:9428" in helper
    server = (OSS / "frontend/apps/studio/provisioner/server.mjs").read_text()
    assert "startLogCollector()" in server


def test_collector_only_reads_from_docker():
    """It lists containers, reads their settings and their output. It never changes one."""
    collector = (OSS / "frontend/apps/studio/provisioner/log-collector.mjs").read_text()
    calls = re.findall(r"docker\(\s*'([A-Z]+)'", collector)
    assert calls and set(calls) == {"GET"}
    assert "method: 'GET'" in collector
    assert "execIn" not in collector and "'POST', `/containers" not in collector


def test_logs_pages_ask_for_the_dashboard_login():
    """The routes are under /api/platform, which Studio serves to signed-in users only."""
    routes = OSS / "frontend/apps/studio/pages/api/platform/projects/[ref]/logs"
    assert (routes / "index.ts").is_file() and (routes / "chart.ts").is_file()
    public = (OSS / "frontend/apps/studio/lib/api/self-hosted/dashboard-auth.ts").read_text()
    assert "/logs" not in public


def test_metrics_address_takes_the_service_key_only():
    """Grafana reads /socket/v1/metrics. It reports on the whole server, so the anon key
    and a signed-in user must not open it."""
    route = (OSS / "frontend/apps/studio/pages/api/socket/v1/metrics.ts").read_text()
    assert "needs: 'service'" in route
    assert "currentStack().ref !== 'default'" in route


def test_destinations_keep_their_keys_on_the_server():
    """A destination's headers are keys of other services. The dashboard gets their names
    only, app users cannot read the table, and a destination cannot pass them on by
    answering with a redirect."""
    drains = (OSS / "frontend/apps/studio/lib/api/self-hosted/log-drains.ts").read_text()
    assert "REVOKE ALL ON _socket_metadata.log_drains FROM PUBLIC, anon, authenticated" in drains
    assert "headerNames: Object.keys(row.headers" in drains
    assert "redirect: 'manual'" in drains
    assert "own log store" in drains


def test_destination_routes_ask_for_the_dashboard_login():
    routes = OSS / "frontend/apps/studio/pages/api/platform/projects/[ref]/logs/destinations"
    files = sorted(routes.rglob("*.ts"))
    assert len(files) == 3
    for file in files:
        assert "apiWrapper(req, res, handler)" in file.read_text(), file
