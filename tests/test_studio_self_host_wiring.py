import pathlib
import re

OSS = pathlib.Path(__file__).resolve().parents[1]


def _service_block(compose_text: str, service_name: str) -> str:
    """Extract one top-level service's YAML block (from `  <service>:` up to
    the next top-level `  <key>:` line), without adding a PyYAML dependency —
    mirrors test_env_compose_parity.py's regex-only style."""
    lines = compose_text.splitlines()
    start = None
    for i, line in enumerate(lines):
        if re.match(rf"^  {re.escape(service_name)}:\s*$", line):
            start = i + 1
            break
    assert start is not None, f"service {service_name!r} not found in docker-compose.yml"
    end = len(lines)
    for i in range(start, len(lines)):
        if re.match(r"^  [A-Za-z]", lines[i]):  # next top-level service/volume/network key
            end = i
            break
    return "\n".join(lines[start:end])


def _compose_text():
    return (OSS / "docker-compose.yml").read_text()


def test_studio_receives_the_real_postgres_password():
    # frontend/apps/studio/lib/api/self-hosted/constants.ts POSTGRES_PASSWORD
    # falls back to the literal string 'postgres' when process.env.POSTGRES_PASSWORD
    # is unset. Every pg-meta /query call (SQL Editor + Table Editor row/entity
    # fetch, both via lib/api/self-hosted/query.ts executeQuery -> getConnectionString)
    # builds a Postgres connection string from that value — with the fallback,
    # it's the wrong password and pg-meta's connection to `db` fails on every call.
    studio_env = _service_block(_compose_text(), "studio")
    assert "POSTGRES_PASSWORD: ${POSTGRES_PASSWORD}" in studio_env


def test_studio_receives_the_real_pg_meta_crypto_key():
    # constants.ts ENCRYPTION_KEY falls back to the literal 'SAMPLE_KEY' when
    # process.env.PG_META_CRYPTO_KEY is unset. Studio encrypts the connection
    # string with this key and sends it as the x-connection-encrypted header;
    # the `meta` service decrypts it with its own CRYPTO_KEY (the real
    # generated secret). A mismatched key breaks decryption on every /query call.
    compose = _compose_text()
    studio_env = _service_block(compose, "studio")
    meta_env = _service_block(compose, "meta")
    assert "PG_META_CRYPTO_KEY: ${PG_META_CRYPTO_KEY}" in studio_env
    # sanity: confirm `meta` is keyed off the same source .env var, otherwise
    # the assertion above could pass while still pointing at mismatched secrets.
    assert "CRYPTO_KEY: ${PG_META_CRYPTO_KEY}" in meta_env


def test_studio_receives_the_real_postgres_db_name():
    # Same failure shape as POSTGRES_PASSWORD if an operator ever renames
    # POSTGRES_DB in .env: constants.ts defaults to 'postgres', which would
    # silently diverge from `db`'s actual POSTGRES_DB value.
    studio_env = _service_block(_compose_text(), "studio")
    assert "POSTGRES_DB: ${POSTGRES_DB}" in studio_env


def test_studio_receives_the_dashboard_login():
    # A domain can point straight at the studio container, which skips Kong's
    # basic-auth. frontend/apps/studio/proxy.ts then checks the login itself,
    # but only when it knows the credentials.
    studio_env = _service_block(_compose_text(), "studio")
    assert "DASHBOARD_USERNAME: ${DASHBOARD_USERNAME}" in studio_env
    assert "DASHBOARD_PASSWORD: ${DASHBOARD_PASSWORD}" in studio_env


def test_studio_receives_the_real_jwt_secret():
    # Shown in the Connect dialog; must be the secret the stack signs with.
    studio_env = _service_block(_compose_text(), "studio")
    assert "AUTH_JWT_SECRET: ${JWT_SECRET}" in studio_env


def _kong_service(name: str) -> str:
    kong = (OSS / "volumes/api/kong.yml").read_text()
    match = re.search(rf"^  - name: {re.escape(name)}\n(.*?)(?=^  - name: |\Z)", kong, re.M | re.S)
    assert match, f"service {name!r} not found in kong.yml"
    return match.group(1)


def test_kong_leaves_the_dashboard_login_to_studio():
    # Studio shows its own sign-in page. A basic-auth plugin here would bring
    # the browser's login prompt back in front of it.
    assert "basic-auth" not in _kong_service("dashboard")


def test_studio_has_a_sign_in_page_behind_the_open_kong_route():
    # Kong no longer guards the dashboard, so Studio must.
    studio = OSS / "frontend/apps/studio"
    proxy = (studio / "proxy.ts").read_text()
    # The proxy asks who is calling; that check reads the session.
    assert "resolveCaller" in proxy
    resolve = (studio / "lib/api/self-hosted/team/resolve.ts").read_text()
    assert "liveSessionIdentity" in resolve
    assert "/sign-in" in proxy
    assert (studio / "pages/api/self-hosted/sign-in.ts").exists()


def test_kong_keeps_the_dashboard_closed_in_front_of_an_older_studio():
    # A Studio image from before the sign-in page would be served with no login
    # at all. Kong asks Studio first, and only Studio images that guard the
    # dashboard themselves answer that question.
    dashboard = _kong_service("dashboard")
    assert "- name: pre-function" in dashboard
    assert "http://studio:3001/api/self-hosted/gateway-check" in dashboard
    assert "kong.response.exit(503" in dashboard

    kong_env = _service_block(_compose_text(), "kong")
    assert "pre-function" in re.search(r"KONG_PLUGINS: (.*)", kong_env).group(1)
    assert "KONG_UNTRUSTED_LUA_SANDBOX_REQUIRES: resty.http" in kong_env

    studio = OSS / "frontend/apps/studio"
    assert (studio / "pages/api/self-hosted/gateway-check.ts").exists()
    assert "gateway-check" in (studio / "lib/api/self-hosted/dashboard-auth.ts").read_text()


def test_kong_dashboard_check_survives_shell_expansion():
    # The Lua in the dashboard service goes through `eval "echo \"...\""`:
    # a double quote ends the string, a dollar sign is expanded.
    dashboard = _kong_service("dashboard")
    lua = dashboard[dashboard.index("- name: pre-function") : dashboard.index("- name: cors")]
    assert '"' not in lua
    assert "$" not in lua
    assert "\\" not in lua


def test_kong_routes_mcp_to_studio_without_the_dashboard_login():
    # MCP clients authenticate with a bearer token, not the dashboard login.
    mcp = _kong_service("mcp")
    assert "url: http://studio:3001/api/mcp" in mcp
    assert "- /mcp" in mcp
    assert "basic-auth" not in mcp


def test_kong_config_survives_shell_expansion():
    # The kong entrypoint runs the file through `eval "echo ..."`, so a backtick
    # anywhere, comments included, is executed as a command.
    assert "`" not in (OSS / "volumes/api/kong.yml").read_text()


def test_uploaded_files_are_not_kept_in_the_code_folder():
    # Dokploy clears the code folder and clones it again on every deployment.
    # Anything a service writes into a ./ bind mount is deleted by that.
    compose = _compose_text()
    for service in ("storage", "imgproxy"):
        block = _service_block(compose, service)
        assert "- storage-data:/var/lib/storage" in block
        assert "./volumes/storage" not in block
    assert "name: ${SOCKET_STORAGE_VOLUME:-socket-storage}" in compose


def test_no_service_writes_into_the_code_folder():
    # Every ./ mount must be read-only or a file that the repository ships.
    compose = _compose_text()
    shipped = {
        "./volumes/api/kong.yml",
        "./volumes/db/realtime.sql",
        "./volumes/db/webhooks.sql",
        "./volumes/db/roles.sql",
        "./volumes/db/jwt.sql",
        "./volumes/db/ai_schema.sql",
        "./volumes/db/mark-ready.sql",
    }
    for source, options in re.findall(r"^\s+- (\./[^:\s]+):[^:\s]+(?::(\S+))?$", compose, re.M):
        read_only = "ro" in (options or "").split(",")
        assert source in shipped or read_only, f"{source} is writable and inside the code folder"


def test_old_uploads_are_copied_and_never_deleted():
    migrate = _service_block(_compose_text(), "storage-migrate")
    assert "- ./volumes/storage:/old:ro,z" in migrate
    assert "- storage-data:/new" in migrate
    for forbidden in ("os.remove", "os.unlink", "rmtree", "shutil.move", "os.rename("):
        assert forbidden not in migrate
    # A dollar sign would be read by compose as a variable
    assert "$" not in migrate
    storage = _service_block(_compose_text(), "storage")
    assert "storage-migrate:\n        condition: service_completed_successfully" in storage
