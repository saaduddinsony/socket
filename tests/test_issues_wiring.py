"""Health checks, the Issues list and alerts: how they are wired, and who can reach them."""
from pathlib import Path

OSS = Path(__file__).resolve().parent.parent
STUDIO = OSS / "frontend/apps/studio"


def test_issue_routes_ask_for_the_dashboard_login():
    """The routes are under /api/platform, which Studio serves to signed-in users only."""
    routes = STUDIO / "pages/api/platform/issues"
    files = sorted(routes.rglob("*.ts"))
    assert len(files) == 3
    for file in files:
        assert "apiWrapper(req, res, handler)" in file.read_text(), file
    public = (STUDIO / "lib/api/self-hosted/dashboard-auth.ts").read_text()
    assert "/issues" not in public


def test_issue_and_alert_tables_are_closed_to_app_users():
    """Problems name services and addresses, and the webhook headers are keys."""
    issues = (STUDIO / "lib/api/self-hosted/issues.ts").read_text()
    alerts = (STUDIO / "lib/api/self-hosted/alerts.ts").read_text()
    assert "REVOKE ALL ON _socket_metadata.issues FROM PUBLIC, anon, authenticated" in issues
    assert "REVOKE ALL ON _socket_metadata.alert_settings FROM PUBLIC, anon, authenticated" in alerts
    assert "webhookHeaderNames: Object.keys(row.webhook_headers" in alerts
    assert "redirect: 'manual'" in alerts


def test_one_open_row_per_problem():
    """What keeps a problem that lasts from being alerted twice."""
    issues = (STUDIO / "lib/api/self-hosted/issues.ts").read_text()
    assert "CREATE UNIQUE INDEX IF NOT EXISTS issues_open_key_idx" in issues
    assert "(key) WHERE ended_at IS NULL" in issues


def test_container_states_are_only_read():
    """The helper tells Studio how containers are doing. It must not change them for that."""
    health = (STUDIO / "provisioner/container-health.mjs").read_text()
    assert "docker('GET', '/containers/json?all=true')" in health
    assert "'POST'" not in health and "'DELETE'" not in health and "execIn" not in health
    server = (STUDIO / "provisioner/server.mjs").read_text()
    assert "method === 'GET' && url.pathname === '/containers'" in server


def test_studio_gets_the_mail_settings_and_the_switch():
    compose = (OSS / "docker-compose.yml").read_text()
    for line in (
        "SMTP_HOST: ${SMTP_HOST:-}",
        "SMTP_PASS: ${SMTP_PASS:-}",
        "SMTP_ADMIN_EMAIL: ${SMTP_ADMIN_EMAIL:-}",
        "SOCKET_HEALTH_CHECKS: ${SOCKET_HEALTH_CHECKS:-on}",
    ):
        assert line in compose, line
    assert "SOCKET_HEALTH_CHECKS=on" in (OSS / ".env.example").read_text()
