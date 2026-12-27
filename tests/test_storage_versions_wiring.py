"""Old versions of files need the same settings and database rights on every stack.

Storage runs clean-up rules as background jobs and keeps their list in a schema it makes
itself. Without the right to do so it stops again and again, and no file can be read or
stored. So the right has to be given wherever a Storage container starts."""

import pathlib
import re

import yaml

ROOT = pathlib.Path(__file__).resolve().parent.parent
COMPOSE = yaml.safe_load((ROOT / "docker-compose.yml").read_text())["services"]
PROVISIONER = ROOT / "frontend/apps/studio/provisioner"
GRANT = "GRANT CREATE ON DATABASE %I TO supabase_storage_admin"


def prepared_statements():
    script = COMPOSE["storage-prepare"]["command"][0]
    return re.findall(r"""-c (["'])(.*?)\1 \|\| echo""", script)


def test_storage_can_keep_versions_and_run_rules():
    env = COMPOSE["storage"]["environment"]
    assert env["STORAGE_VERSIONING_ENABLED"] == "true"
    # Without the queue Storage takes a clean-up rule and never runs it
    assert env["PG_QUEUE_ENABLE"] == "true"
    # With webhooks on, every upload queues a job that sends nothing
    assert env["WEBHOOKS_ENABLED"] == "false"


def test_emptying_a_bucket_is_done_before_storage_answers():
    """conformance/tests/storage.test.mjs checks the behaviour. This keeps the option in a
    form that Node reads from the environment."""
    option = COMPOSE["storage"]["environment"]["NODE_OPTIONS"]
    assert option.startswith("--import=data:text/javascript,")
    assert "object-admin-delete-all-before.js" in option
    assert not re.search(r"""[\s"\\#$]""", option)


def test_storage_starts_after_the_database_is_prepared():
    waits = COMPOSE["storage"]["depends_on"]
    assert waits["storage-prepare"]["condition"] == "service_completed_successfully"
    prepare = COMPOSE["storage-prepare"]
    assert prepare["restart"] == "no"
    assert prepare["image"] == COMPOSE["db"]["image"]
    assert prepare["depends_on"]["db"]["condition"] == "service_healthy"
    script = prepare["command"][0]
    # A failed statement must not keep the whole stack from starting
    assert script.rstrip().endswith("exit 0")
    assert "$" not in script


def test_project_stacks_get_the_same_statements():
    spec = (PROVISIONER / "spec.mjs").read_text()
    listed = spec[spec.index("STORAGE_PREPARE_SQL = [") :]
    listed = listed[: listed.index("\n]")]
    statements = [text for _, text in prepared_statements()]
    assert any(GRANT in text for text in statements)
    for text in statements:
        assert text in listed, f"missing for project stacks: {text}"
    assert len(re.findall(r"^  [\"'`]", listed, re.M)) == len(statements)


def test_whatever_makes_a_storage_container_prepares_the_database_first():
    """Every caller of buildProjectContainers starts or replaces containers with the default
    stack's settings, background jobs included."""
    server = (PROVISIONER / "server.mjs").read_text()
    functions = re.split(r"\n(?=(?:async )?function )", server)
    makers = [body for body in functions if "buildProjectContainers({" in body and "/containers/create" in body]
    assert makers
    for body in makers:
        assert "prepareForStorage(" in body, body.splitlines()[0]


def test_a_project_on_a_joined_server_takes_the_statements_along():
    """Nobody runs them from outside there, so they are one of the database's start scripts."""
    server = (PROVISIONER / "server.mjs").read_text()
    plan = server[server.index("async function projectPlan(") :]
    plan = plan[: plan.index("\n}\n")]
    assert "storageInitScript()" in plan
