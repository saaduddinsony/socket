"""Old versions of stored files: what docker-compose.yml and the project helper
must have for the Storage service to keep versions and run clean-up rules."""
import pathlib
import re

from test_studio_self_host_wiring import _compose_text, _service_block

OSS = pathlib.Path(__file__).resolve().parents[1]
SPEC = OSS / "frontend" / "apps" / "studio" / "provisioner" / "spec.mjs"
SERVER = OSS / "frontend" / "apps" / "studio" / "provisioner" / "server.mjs"


def _compose_statements():
    """The SQL statements of the storage-prepare service, database name left out."""
    block = _service_block(_compose_text(), "storage-prepare")
    statements = re.findall(r"^\s*run '(.+)'\s*$", block, re.M)
    return [s.replace('"${POSTGRES_DB}"', '"<db>"') for s in statements]


def _helper_statements():
    """The statements storagePrepareSql() returns in provisioner/spec.mjs."""
    text = SPEC.read_text()
    body = re.search(r"export function storagePrepareSql\(database\) \{(.*?)\n\}", text, re.S).group(1)
    statements = re.findall(r"^\s*`(.+)`,\s*$", body, re.M)
    return [s.replace('"${name}"', '"<db>"') for s in statements]


def test_storage_keeps_versions_and_runs_rules():
    storage = _service_block(_compose_text(), "storage")
    assert 'STORAGE_VERSIONING_ENABLED: "true"' in storage
    # Clean-up rules are run by the job queue; without it they are saved and never applied
    assert 'PG_QUEUE_ENABLE: "true"' in storage
    # Nothing may pause the rules without saying so in the dashboard
    assert "STORAGE_LIFECYCLE_PAUSED" not in storage


def test_storage_waits_for_the_database_step():
    storage = _service_block(_compose_text(), "storage")
    assert "storage-prepare:\n        condition: service_completed_successfully" in storage
    prepare = _service_block(_compose_text(), "storage-prepare")
    assert "db:\n        condition: service_healthy" in prepare
    assert 'restart: "no"' in prepare


def test_the_database_step_never_blocks_storage():
    prepare = _service_block(_compose_text(), "storage-prepare")
    # Every statement goes through run(), which reports a failure and goes on
    assert re.search(r'psql .* -c "\$\$1" \|\| echo "storage-prepare: FAILED', prepare)
    script = prepare.split("command:", 1)[1]
    assert script.rstrip().endswith("exit 0")
    for line in script.splitlines():
        if "psql" in line:
            assert "run()" in script and "||" in line


def test_the_database_step_only_adds():
    for statement in _compose_statements():
        assert re.match(r"^(GRANT|CREATE SCHEMA IF NOT EXISTS|CREATE EXTENSION IF NOT EXISTS) ", statement), statement
        assert not re.search(r"\b(DROP|DELETE|TRUNCATE|REVOKE|ALTER)\b", statement, re.I), statement


def test_the_queue_may_make_its_schema():
    assert 'GRANT CREATE ON DATABASE "<db>" TO supabase_storage_admin' in _compose_statements()


def test_default_stack_and_project_stacks_run_the_same_statements():
    assert _compose_statements(), "no statements found in the storage-prepare service"
    assert _compose_statements() == _helper_statements()


def test_a_project_stack_runs_the_statements_before_its_storage_starts():
    server = SERVER.read_text()
    assert "if (role === 'db') await prepareStorageDatabase(name, body.Env)" in server
    # The step reports a failure and lets the project start
    step = server.split("async function prepareStorageDatabase", 1)[1].split("\nasync function ", 1)[0]
    assert "console.error" in step and "throw" not in step


def test_a_project_stack_copies_the_storage_settings():
    # A project's storage container is a copy of the default one, so the two
    # switches reach it without being named again. If that ever changes, the
    # dashboard would say "not available" for every new project.
    spec = SPEC.read_text()
    assert "const storageEnv = envToMap(base.storage.Config.Env)" in spec
