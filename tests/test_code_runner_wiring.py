"""The code runner runs programs that a model wrote. These checks keep its walls from being
taken down by a change somewhere else: it stays out of the compose file, off by default, and
only the AI service can reach it."""
import pathlib
import re

import yaml

OSS = pathlib.Path(__file__).resolve().parents[1]
COMPOSE = yaml.safe_load((OSS / "docker-compose.yml").read_text())
STUDIO = OSS / "frontend/apps/studio"


def test_no_server_starts_it_by_itself():
    assert "socket-code-runner:" not in (OSS / "docker-compose.yml").read_text().replace(
        "SOCKET_CODE_RUNNER", ""
    )
    assert not [name for name in COMPOSE["services"] if "code" in name]


def test_only_the_ai_service_has_the_socket_file_and_cannot_change_it():
    users = {
        name: volume
        for name, service in COMPOSE["services"].items()
        for volume in service.get("volumes", [])
        if isinstance(volume, str) and volume.startswith("code-runner:")
    }
    assert users == {
        "project-api": "code-runner:/run/code-runner:ro",
        "project-worker": "code-runner:/run/code-runner:ro",
    }


def test_only_the_dashboard_login_can_switch_it_on():
    rules = (STUDIO / "lib/api/self-hosted/team/access-rules.ts").read_text()
    assert "['project', '/api/platform/projects/[ref]/code-runner', 'R', 'A']" in rules
    kong = (OSS / "volumes/api/kong.yml").read_text()
    assert "code-runner" not in kong


def test_the_program_gets_no_permission():
    supervisor = (OSS / "code-runner/src/supervisor.js").read_text()
    start = supervisor[supervisor.index("function start(") : supervisor.index("async function clear(")]
    assert re.findall(r"--allow-[a-z]+", start) == ["--allow-read"]  # for the interpreter to start
    assert "--allow-all" not in start and "'-A'" not in start
    for wall in ("--no-new-privs", "--clear-groups", "--fsize=0", "--no-remote", "--no-npm", "clearEnv: true"):
        assert wall in start, wall
    run = (OSS / "code-runner/src/run.js").read_text()
    # Given back before the program is loaded, in both languages
    assert run.count("  dropPermissions()\n") == 2
    assert run.index("  dropPermissions()\n") < run.index("runPythonAsync(code")
    assert run.rindex("  dropPermissions()\n") < run.index("await import(url)")


def test_it_is_built_for_the_test_of_the_whole_stack():
    workflow = (OSS / ".github/workflows/stack-test.yml").read_text()
    assert "tests/stack/code.sh" in workflow
    release = yaml.safe_load((OSS / ".github/workflows/release.yml").read_text())
    assert "code-runner" in release["jobs"]["release"]["needs"]
