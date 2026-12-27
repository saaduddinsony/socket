"""A login per person: the pieces that must stay wired together."""

import importlib.util
import re
from pathlib import Path

OSS = Path(__file__).resolve().parent.parent
STUDIO = OSS / "frontend/apps/studio"
TEAM = STUDIO / "lib/api/self-hosted/team"


def test_the_proxy_decides_every_request_by_role():
    proxy = (STUDIO / "proxy.ts").read_text()
    assert "decide(caller, needOf(request.method, pathname), directory)" in proxy
    # Other spellings of an address are refused before any rule reads it.
    assert "isPlainPath(pathname)" in proxy
    # Nobody can claim to be someone by sending the headers the proxy sets.
    forwarded = proxy[proxy.index("function forwardedHeaders") :]
    assert "headers.delete(CALLER_HEADER)" in forwarded
    assert "headers.delete(ROLE_HEADER)" in forwarded


def test_an_address_no_rule_names_is_for_the_server_owner_only():
    rules = (TEAM / "access-rules.ts").read_text()
    need_of = rules[rules.index("export function needOf") : rules.index("export type Decision")]
    assert "return ruleFor(method, pathname) ?? { scope: 'server', min: OWNER }" in need_of
    # Every route file is held against the rules
    assert (TEAM / "access-rules.test.ts").is_file()


def test_a_restore_keeps_todays_logins():
    job = (STUDIO / "provisioner/backup/job.mjs").read_text()
    assert job.count("await keepDashboardAccess(") == 2  # the restore, and its undo
    for table in ("dashboard_users", "personal_access_tokens", "dashboard_signed_out", "app_connection_tokens"):
        assert f"'{table}'" in job


def test_the_server_login_never_gets_a_stored_password():
    sign_in = (STUDIO / "pages/api/self-hosted/sign-in.ts").read_text()
    # It is checked against the server's settings, before any stored password is looked at.
    assert sign_in.index("isValidDashboardLogin(username, password)") < sign_in.index(
        "getAccountByLogin(username)"
    )
    assert "!account.is_server_login" in sign_in
    metadata = (STUDIO / "lib/api/self-hosted/metadata.ts").read_text()
    seed = metadata[metadata.index("The shared login of older versions becomes the first owner") :]
    seed = seed[: seed.index("ON CONFLICT DO NOTHING")]
    assert "password_hash" not in seed


def test_a_session_cannot_be_relabelled():
    auth = (STUDIO / "lib/api/self-hosted/dashboard-auth.ts").read_text()
    assert "sign(key, `v2.${payload}`)" in auth


def test_new_tables_are_only_added():
    metadata = (STUDIO / "lib/api/self-hosted/metadata.ts").read_text()
    for table in ("dashboard_users", "dashboard_audit_log"):
        assert f"CREATE TABLE IF NOT EXISTS _socket_metadata.{table}" in metadata
    assert not re.search(r"DROP\s+TABLE[^;]*dashboard_(users|audit_log)", metadata, re.I)
    assert "ADD COLUMN IF NOT EXISTS resets_password" in metadata


def test_the_way_back_in_ships_with_every_release():
    script = OSS / "reset-dashboard-login.sh"
    assert script.exists()
    text = script.read_text()
    # It changes sign-in settings and nothing else.
    assert not re.search(r"\b(DELETE\s+FROM|DROP|TRUNCATE)\b", text, re.I)
    # What the operator types reaches SQL only as a quoted psql variable.
    assert "-v login=\"$login\"" in text
    assert ":'login'" in text
    assert "$login" not in "".join(re.findall(r"<<SQL\n(.*?)\nSQL", text, re.S)).replace(":'login'", "")

    path = OSS / ".github/scripts/build-release-bundle.py"
    spec = importlib.util.spec_from_file_location("build_release_bundle", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    assert "reset-dashboard-login.sh" in module.bundle_files()
