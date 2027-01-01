"""Vector buckets and analytics buckets: how docker-compose.yml and the project
helper wire them. Text checks only, like the other wiring tests."""
import pathlib
import re

OSS = pathlib.Path(__file__).resolve().parents[1]
COMPOSE = (OSS / "docker-compose.yml").read_text()
SPEC = (OSS / "frontend/apps/studio/provisioner/spec.mjs").read_text()
SERVER = (OSS / "frontend/apps/studio/provisioner/server.mjs").read_text()


def _service_block(service_name: str) -> str:
    lines = COMPOSE.splitlines()
    start = None
    for i, line in enumerate(lines):
        if re.match(rf"^  {re.escape(service_name)}:\s*$", line):
            start = i + 1
            break
    assert start is not None, f"service {service_name!r} not found in docker-compose.yml"
    end = len(lines)
    for i in range(start, len(lines)):
        if re.match(r"^  [A-Za-z]", lines[i]):
            end = i
            break
    return "\n".join(lines[start:end])


def _prepare_statements_in_compose():
    return re.findall(r'psql -v ON_ERROR_STOP=1 -c "([^"]+)"', _service_block("storage-prepare"))


def _prepare_statements_in_helper():
    body = re.search(r"export const STORAGE_PREPARE_SQL = \[(.*?)\n\]", SPEC, re.S)
    assert body, "STORAGE_PREPARE_SQL not found in provisioner/spec.mjs"
    return re.findall(r"^\s*'([^']+)',?\s*$", body.group(1), re.M)


def test_storage_waits_for_the_prepare_step_and_the_step_can_never_block_it():
    storage = _service_block("storage")
    assert "storage-prepare:\n        condition: service_completed_successfully" in storage
    prepare = _service_block("storage-prepare")
    assert 'restart: "no"' in prepare
    # every statement has its own fallback, and the script ends with success
    statements = _prepare_statements_in_compose()
    assert statements
    assert prepare.count("|| echo") == len(statements)
    assert prepare.rstrip().endswith("exit 0")
    # compose would read a dollar sign in the script as a variable
    script = prepare[prepare.index("command:") :]
    assert "$" not in script


def test_the_default_stack_and_project_stacks_prepare_the_database_the_same_way():
    assert _prepare_statements_in_compose() == _prepare_statements_in_helper()
    assert "prepareStorageDatabase(name)" in SERVER
    for statement in _prepare_statements_in_helper():
        # safe to repeat on every start
        assert "IF NOT EXISTS" in statement or statement.startswith("GRANT ")


def test_vector_buckets_use_the_project_database_and_storage_runs_no_vector_migrations():
    storage = _service_block("storage")
    assert 'VECTOR_ENABLED: "true"' in storage
    assert "VECTOR_BUCKET_PROVIDER: pgvector" in storage
    # a separate database would be outside backups
    assert 'VECTOR_DATABASE_CREATE: "false"' in storage
    # with migrations on, storage does not start when its role may not create a schema
    assert 'VECTOR_STORE_MIGRATIONS_ENABLED: "false"' in storage
    url = re.search(r"VECTOR_DATABASE_URL: (\S+)", storage).group(1)
    assert url.startswith("postgres://supabase_storage_admin:${POSTGRES_PASSWORD}@db:5432/${POSTGRES_DB}?")
    # without the search path the connection does not find the pgvector types
    assert "search_path%3Dstorage,public,extensions" in url
    assert "CREATE SCHEMA IF NOT EXISTS storage_vectors AUTHORIZATION supabase_storage_admin" in (
        _prepare_statements_in_compose()
    )


def test_a_project_stack_never_points_at_the_default_projects_vectors_or_tables():
    assert "storageEnv.set(\n      'VECTOR_DATABASE_URL'," in SPEC
    assert "storageEnv.set('ICEBERG_ENABLED', 'false')" in SPEC


def test_analytics_buckets_are_off_until_asked_for():
    storage = _service_block("storage")
    assert "ICEBERG_ENABLED: ${SOCKET_ANALYTICS_BUCKETS:-false}" in storage
    for service in ("analytics-s3", "analytics-catalog"):
        assert 'profiles: ["analytics"]' in _service_block(service)
    env_example = (OSS / ".env.example").read_text()
    assert "\nSOCKET_ANALYTICS_BUCKETS=false\n" in env_example
    assert "\nCOMPOSE_PROFILES=\n" in env_example


def test_the_catalog_and_its_gateway_are_reachable_from_storage_only():
    # Neither asks callers for a login worth the name, so no other service, and
    # no project database, may share a network with them.
    for service in ("analytics-s3", "analytics-catalog"):
        block = _service_block(service)
        networks = re.search(r"\n    networks:\n((?:      - \S+\n)+)", block + "\n").group(1).split()
        assert [n for n in networks if n != "-"] == ["analytics"]
        assert "ports:" not in block
    members = [
        name
        for name in re.findall(r"^  ([a-z][a-z0-9-]*):\s*$", COMPOSE[: COMPOSE.index("\nvolumes:\n")], re.M)
        if re.search(r"\n      - analytics\n", _service_block(name) + "\n")
    ]
    assert sorted(members) == ["analytics-catalog", "analytics-s3", "storage"]
    network = COMPOSE[COMPOSE.index("\nnetworks:\n") :]
    assert re.search(r"\n  analytics:\n(?:    .*\n)*?    internal: true\n", network)
    # the helper puts project containers on the default stack's network only
    assert "NetworkingConfig: networking(network, names[role])" in SPEC


def test_analytics_tables_live_in_one_named_volume_that_a_redeploy_keeps():
    assert "  analytics-data:\n    name: ${SOCKET_ANALYTICS_VOLUME:-socket-analytics}\n" in COMPOSE
    assert "- analytics-data:/var/lib/storage/warehouse--table-s3" in _service_block("storage")
    assert "- analytics-data:/data/warehouse--table-s3" in _service_block("analytics-s3")
    catalog = _service_block("analytics-catalog")
    assert "- analytics-data:/state" in catalog
    # the catalog's default keeps the list of tables inside the container
    assert "CATALOG_URI: jdbc:sqlite:/state/.catalog/catalog.db" in catalog
    assert "CATALOG_WAREHOUSE: s3://warehouse--table-s3/" in catalog
    # and S3 clients must not see that file
    assert "VGW_EXCLUDE_DIRS: .catalog" in _service_block("analytics-s3")
