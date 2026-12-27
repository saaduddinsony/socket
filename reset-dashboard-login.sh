#!/usr/bin/env bash
# The way back into the Socket dashboard from the server, when somebody is locked out.
#
#   ./reset-dashboard-login.sh                         list the dashboard logins
#   ./reset-dashboard-login.sh --two-step-off <login>  turn two-step sign-in off for one login
#   ./reset-dashboard-login.sh --two-step-off server   ...for the server login
#   ./reset-dashboard-login.sh --sign-out <login>      end every session of one login
#   ./reset-dashboard-login.sh --sign-out everyone     end every session
#
# <login> is the email or the username somebody signs in with.
#
# The server login is the one in .env (DASHBOARD_USERNAME and DASHBOARD_PASSWORD). It is
# always an owner and nobody can remove it in the dashboard, so:
#
#   Forgot the server login's password   change DASHBOARD_PASSWORD in .env, then run
#                                        `docker compose up -d studio`
#   Lost its authenticator app           ./reset-dashboard-login.sh --two-step-off server
#   Somebody else forgot a password      sign in with the server login, open the
#                                        organization's Team page and choose
#                                        "Make a link to set a new password" next to that person
#
# It changes sign-in settings only. It never deletes a login, a membership or any data,
# and it writes what it did into the dashboard's audit log.
set -euo pipefail

DB=default-db
STUDIO=default-studio

fail() {
  echo "Error: $*" >&2
  exit 1
}

command -v docker >/dev/null || fail "docker is not installed."

action=list
login=
while [ $# -gt 0 ]; do
  case $1 in
    --two-step-off | --sign-out)
      [ $# -ge 2 ] || fail "$1 needs a login (an email or username), or 'server'."
      action=${1#--}
      login=$2
      shift
      ;;
    --list) action=list ;;
    -h | --help)
      sed -n '2,23p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *) fail "Unknown option: $1" ;;
  esac
  shift
done

[ "$(docker inspect -f '{{.State.Running}}' "$DB" 2>/dev/null)" = true ] ||
  fail "The container $DB is not running. Start Socket first: docker compose up -d"

# The login is passed to psql as a variable and only ever used as a quoted value.
sql() {
  docker exec -i "$DB" psql -U postgres -d postgres -v ON_ERROR_STOP=1 -v login="$login" "$@"
}

table_exists=$(sql -At -c "SELECT to_regclass('_socket_metadata.dashboard_users') IS NOT NULL")
[ "$table_exists" = t ] ||
  fail "This server has no personal logins yet. Update Socket, open the dashboard once, and try again."

if [ "$action" = list ]; then
  sql <<'SQL'
SELECT CASE WHEN u.is_server_login THEN '(server login, from .env)' ELSE u.email END AS "Login",
       coalesce(u.username, '') AS "Username",
       CASE WHEN u.totp_enabled_at IS NULL THEN 'off' ELSE 'on' END AS "Two-step",
       coalesce(to_char(u.last_sign_in_at, 'YYYY-MM-DD HH24:MI'), 'never') AS "Last sign-in (UTC)",
       coalesce((
         SELECT string_agg(o.name || ': ' || CASE m.role_id WHEN 1 THEN 'Owner' WHEN 2 THEN 'Administrator'
                                                   WHEN 3 THEN 'Developer' ELSE 'Read-only' END, ', ' ORDER BY o.id)
         FROM _socket_metadata.organization_members m
         JOIN _socket_metadata.organizations o ON o.id = m.organization_id
         WHERE m.gotrue_id = u.gotrue_id
       ), '') AS "Organizations"
FROM _socket_metadata.dashboard_users u
ORDER BY u.is_server_login DESC, u.email;
SQL
  exit 0
fi

if [ "$action" = sign-out ] && [ "$login" = everyone ]; then
  where="TRUE"
elif [ "$login" = server ]; then
  where="u.is_server_login"
else
  where="NOT u.is_server_login AND (lower(u.email) = lower(:'login') OR lower(u.username) = lower(:'login'))"
fi

found=$(sql -At <<SQL
SELECT count(*) FROM _socket_metadata.dashboard_users u WHERE $where;
SQL
)
[ "$found" != 0 ] || [ "$login" = server ] || fail "No login '$login'. Run the script without options to list the logins."

# Socket believes only what its own dashboard wrote, so the change is left as a request in the
# folder that this server and the dashboard share, and the dashboard carries it out.
[ "$(docker inspect -f '{{.State.Running}}' "$STUDIO" 2>/dev/null)" = true ] ||
  fail "The container $STUDIO is not running. Start Socket first: docker compose up -d"
json_text() { printf '%s' "$1" | sed 's/\\/\\\\/g; s/"/\\"/g'; }
name="login-request-$(date +%s)-$$.json"
printf '{"action":"%s","login":"%s"}' "$action" "$(json_text "$login")" |
  docker exec -i "$STUDIO" sh -c 'cat > "$SOCKET_BACKUP_DIR/$1.tmp" && mv "$SOCKET_BACKUP_DIR/$1.tmp" "$SOCKET_BACKUP_DIR/$1"' sh "$name" ||
  fail "The request could not be handed to the dashboard."

if [ "$action" = two-step-off ]; then
  echo "Two-step sign-in is turned off for '$login', and that login is signed out everywhere."
else
  echo "'$login' is signed out everywhere."
fi
echo "The dashboard does it with the next request it gets."
