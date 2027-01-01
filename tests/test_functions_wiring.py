"""Server functions: how docker-compose.yml and the gateway wire the functions service.

It runs code that people write, so most of these tests are about what it must not reach.
"""
import pathlib
import re

from test_studio_self_host_wiring import _compose_text, _service_block

OSS = pathlib.Path(__file__).resolve().parents[1]
STUDIO = OSS / "frontend/apps/studio"
RUNTIME = STUDIO / "functions-runtime"


def _functions():
    return _service_block(_compose_text(), "functions")


def test_the_runtime_is_a_pinned_release_built_for_arm_and_intel():
    image = re.search(r"^\s+image:\s*(\S+)", _functions(), re.M).group(1)
    assert re.fullmatch(r"supabase/edge-runtime:v\d+\.\d+\.\d+", image), image


def test_functions_join_only_the_network_they_share_with_the_gateway():
    """The database, the database tools and the project helper answer on the default
    network without a login. A function must not be able to reach them."""
    block = _functions()
    networks = re.search(r"^    networks:\n((?:      - \S+\n)+)", block, re.M)
    assert networks, "the functions service must name its networks"
    assert re.findall(r"- (\S+)", networks.group(1)) == ["functions"]
    kong = _service_block(_compose_text(), "kong")
    kong_networks = re.search(r"^    networks:\n((?:      .*\n)+)", kong, re.M).group(1)
    assert sorted(re.findall(r"^      ([a-z]+):$", kong_networks, re.M)) == [
        "default",
        "functions",
        "internal",
    ]
    # The names Socket's own services listen on lead nowhere from the functions network
    assert "kong-internal" not in kong_networks.split("      functions:")[1]
    # Nothing else is on that network
    for name in re.findall(r"^  ([a-z][a-z0-9-]*):\n    container_name:", _compose_text(), re.M):
        if name in ("functions", "kong"):
            continue
        assert "- functions\n" not in _service_block(_compose_text(), name), name


def test_functions_get_only_this_projects_keys():
    block = _functions()
    environment = block.split("environment:")[1].split("command:")[0]
    for forbidden in (
        "POSTGRES_PASSWORD",
        "DASHBOARD_PASSWORD",
        "PG_META_CRYPTO_KEY",
        "SECRET_KEY_BASE",
        "API_KEY_ENCRYPTION_KEY",
        "OPENAI_API_KEY",
        "DATABASE_URL",
    ):
        assert forbidden not in environment, forbidden
    assert "SOCKET_API_URL: http://kong:8000" in environment
    assert "SOCKET_SERVICE_KEY: ${SERVICE_ROLE_KEY}" in environment


def test_functions_get_no_privileges_no_docker_and_no_host_port():
    block = _functions()
    assert re.search(r"cap_drop:\s*\n\s+- ALL", block)
    assert "no-new-privileges:true" in block
    assert re.search(r"^\s+read_only: true", block, re.M)
    assert "privileged" not in block
    assert "docker.sock" not in block
    assert not re.search(r"^\s+ports:", block, re.M)
    assert re.search(r"^\s+mem_limit:", block, re.M)


def test_functions_keep_no_data_in_their_volumes():
    """Code, secrets and schedules are in the database. The volumes are a cache, so a
    redeploy that loses them loses nothing."""
    block = _functions()
    mounts = re.findall(r"^\s+- (\S+:\S+)$", block.split("volumes:")[1].split("healthcheck:")[0], re.M)
    assert mounts == [
        "functions-runtime:/runtime:ro",
        "functions-cache:/var/lib/socket-functions",
        # Read only, and written by Studio: the keys once the first secret was replaced
        "default_project-keys:/etc/socket-keys:ro",
    ]
    store = (STUDIO / "lib/api/self-hosted/functions/store.ts").read_text()
    for table in ("functions", "function_secrets", "function_schedules", "function_logs"):
        assert f"CREATE TABLE IF NOT EXISTS _socket_metadata.{table} " in store, table
    assert "REVOKE ALL ON _socket_metadata.functions" in store


def test_runtime_scripts_ship_in_the_studio_image_and_are_copied_at_start():
    for script in ("main/index.js", "main/lib.js", "events/index.js"):
        assert (RUNTIME / script).is_file(), script
    dockerfile = (STUDIO / "Dockerfile").read_text()
    assert "/app/apps/studio/functions-runtime ./apps/studio/functions-runtime" in dockerfile

    init = _service_block(_compose_text(), "functions-init")
    studio = _service_block(_compose_text(), "studio")
    image = re.search(r"^\s+image:\s*(\S+)", init, re.M).group(1)
    assert image == re.search(r"^\s+image:\s*(\S+)", studio, re.M).group(1)
    assert 'restart: "no"' in init
    assert "network_mode: none" in init
    assert "source=/app/apps/studio/functions-runtime" in init
    assert "exit 1" not in init  # a failing one-shot service stops the whole stack
    assert re.search(
        r"functions-init:\s*\n\s+condition: service_completed_successfully", _functions()
    )


def test_an_update_restarts_the_service_so_it_loads_the_new_scripts():
    init = _service_block(_compose_text(), "functions-init")
    assert "sha256sum > /runtime/.stamp" in init
    functions = _functions()
    assert "until [ -f /runtime/.stamp ]" in functions
    assert "The runtime scripts changed, starting again" in functions
    assert "restart: unless-stopped" in functions


def test_the_gateway_route_is_open_and_leaves_cors_to_the_function():
    kong = (OSS / "volumes/api/kong.yml").read_text()
    block = kong.split("- name: functions-v1\n")[1].split("\n  - name: ")[0]
    assert "url: http://functions:9000/" in block
    assert "- /functions/v1/" in block
    assert "strip_path: true" in block
    # Like Supabase: the functions service checks the token per function
    assert "key-auth" not in block
    assert "name: cors" not in block


def test_the_runtime_checks_tokens_and_hides_its_own_environment():
    main = (RUNTIME / "main/index.js").read_text()
    lib = (RUNTIME / "main/lib.js").read_text()
    assert "verifyWithAny(token, keys.jwtSecrets, keys.publicKeys)" in main
    assert "envVars: workerEnv({ ...settings, ...keys }, state.secrets)" in main
    # The signing secret is never handed to a function
    worker_env = lib.split("export function workerEnv")[1].split("\n}\n")[0]
    assert "jwtSecret" not in worker_env
    # The key says how a token is checked, and a token that names another way is refused
    assert "const HMAC = { alg: 'HS256'" in lib
    assert "alg: 'ES256'" in lib
    assert "const kind = isSecret ? HMAC : ECDSA" in lib
    assert "header?.alg !== kind.alg" in lib
    # Answers are shown by a browser without scripts: the API often shares the dashboard's address
    assert "Content-Security-Policy" in main and "sandbox" in main


def test_function_routes_are_part_of_the_admin_api_and_need_the_service_key():
    routes = STUDIO / "pages/api/socket/v1/admin/functions"
    for name in ("index.ts", "[slug].ts", "runtime.ts", "logs.ts", "secrets.ts"):
        source = (routes / name).read_text()
        assert "contractRoute({ needs: 'service'" in source, name


def test_the_dashboard_never_reads_a_secret_value_back():
    store = (STUDIO / "lib/api/self-hosted/functions/store.ts").read_text()
    listing = store.split("export async function listSecrets")[1].split("\n}\n")[0]
    assert "SELECT name, updated_at FROM" in listing
    for route in (STUDIO / "pages/api/platform/functions").rglob("*.ts"):
        assert "runtimeDocument" not in route.read_text(), route
