"""The connection pooler: off by default, and never opened by a deploy."""
import pathlib
import re

from test_studio_self_host_wiring import _compose_text

OSS = pathlib.Path(__file__).resolve().parents[1]
STUDIO = OSS / "frontend/apps/studio"


def test_compose_file_never_starts_or_publishes_a_pooler():
    """The pooler is started from the dashboard. A redeploy runs the compose file, so a
    pooler or a database port open to every address must never appear in it."""
    compose = _compose_text()
    assert not re.search(r"^\s{2}(pooler|pgbouncer|supavisor):", compose, re.M)
    assert "6543" not in compose
    for template in ("templates/coolify.yaml", "templates/dokploy.json"):
        assert "6543" not in (OSS / template).read_text()
    # The database's own port stays on the server itself
    published = re.findall(r'^\s+- "([^"]*:5432)"', compose, re.M)
    assert published and all(entry.startswith("127.0.0.1:") for entry in published)


def test_studio_image_carries_pgbouncer():
    dockerfile = (STUDIO / "Dockerfile").read_text()
    assert re.search(r"apt-get install[^\n]*\bpgbouncer\b[^\n]*\bopenssl\b", dockerfile)
    assert "/var/lib/socket-pooler" in dockerfile
    assert (STUDIO / "provisioner/pooler.sh").is_file()


def test_address_list_fails_closed():
    """Order matters: the first matching line decides. Callers whose address Docker hid are
    refused before any allowed range, outside ranges need SSL, and the last lines refuse."""
    script = (STUDIO / "provisioner/pooler.sh").read_text()
    gateway = script.index('echo "host all all $gateway/32 reject"')
    allowed = script.index('echo "hostssl all all $range scram-sha-256"')
    inside = script.index('echo "host all all $subnet scram-sha-256"')
    last = script.index('echo "host all all 0.0.0.0/0 reject"')
    assert gateway < allowed < inside < last
    assert script.index('echo "host all all ::/0 reject"') > last
    assert 'if [ "${POOLER_PUBLIC:-off}" = "on" ]' in script
    assert "trust" not in script.split("HBA=")[1].split("userlist")[0]
    assert "auth_type = hba" in script


def test_outside_ports_are_ipv4_only_and_only_set_in_one_place():
    spec = (STUDIO / "provisioner/pooler.mjs").read_text()
    assert spec.count("PortBindings = {") == 1
    assert spec.index("if (checked.outside)") < spec.index("PortBindings = {")
    assert "HostIp: '0.0.0.0'" in spec
    assert "outside: false" in spec


def test_pooling_route_no_longer_claims_a_pooler():
    route = (STUDIO / "pages/api/platform/database/[ref]/pooling.ts").read_text()
    assert "pgbouncer_enabled: true" not in route
    assert "getPoolerStatus" in route
