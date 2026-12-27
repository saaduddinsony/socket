#!/bin/sh
# Socket's connection pooler: PgBouncer in front of one project's database.
#
# The project helper starts this script in a container of its own and hands it
# everything through POOLER_* variables. Two PgBouncer processes run side by side:
#   port 6543  transaction mode, for serverless apps and anything with many short connections
#   port 5432  session mode, for tools that need a whole session (pg_dump, migrations, LISTEN)
#
# Who may connect is decided here, in PgBouncer's own address list, and not by the
# server's firewall: Docker publishes ports in a way that goes around ufw and firewalld,
# so a rule there would not hold. The list is written so that it fails closed:
#   1. connections that arrive through Docker's own gateway address have lost the
#      caller's real address, so they are refused;
#   2. listed outside addresses are let in, with SSL only;
#   3. containers on the stack's own network are let in;
#   4. everyone else is refused.
set -eu

RUN=/tmp/pooler
CERTS="${POOLER_CERT_DIR:-/var/lib/socket-pooler}"
DB_HOST="${POOLER_DB_HOST:?POOLER_DB_HOST is not set}"
DB_PORT="${POOLER_DB_PORT:-5432}"
POOL_SIZE="${POOLER_POOL_SIZE:-15}"
MAX_CLIENTS="${POOLER_MAX_CLIENTS:-200}"
: "${POOLER_AUTH_PASSWORD:?POOLER_AUTH_PASSWORD is not set}"

mkdir -p "$RUN"
chmod 700 "$RUN"

# ---------------------------------------------------------------------------
# Certificate. Made once and kept in the volume, so that clients that trust the
# authority keep working after the container is replaced.
# ---------------------------------------------------------------------------
if [ ! -s "$CERTS/ca.crt" ] || [ ! -s "$CERTS/ca.key" ]; then
  echo "pooler: creating a certificate authority for this project"
  openssl req -x509 -newkey rsa:2048 -nodes -days 3650 \
    -subj "/CN=Socket database (${POOLER_PROJECT:-default})" \
    -addext "basicConstraints=critical,CA:TRUE" \
    -addext "keyUsage=critical,keyCertSign,cRLSign" \
    -keyout "$CERTS/ca.key" -out "$CERTS/ca.crt" 2>/dev/null
  chmod 600 "$CERTS/ca.key"
  rm -f "$CERTS/server.crt"
fi

# The names and addresses clients use to reach this server go into the certificate,
# so that "verify-full" works. A changed list gets a new certificate from the same authority.
SAN="DNS:localhost,IP:127.0.0.1"
for host in $(printf '%s' "${POOLER_CERT_HOSTS:-}" | tr ',' ' '); do
  case "$host" in
    *[!A-Za-z0-9.:-]*) ;;
    *[A-Za-z]*) SAN="$SAN,DNS:$host" ;;
    *) SAN="$SAN,IP:$host" ;;
  esac
done
if [ ! -s "$CERTS/server.crt" ] || [ "$(cat "$CERTS/server.san" 2>/dev/null)" != "$SAN" ] ||
  ! openssl x509 -checkend 2592000 -noout -in "$CERTS/server.crt" >/dev/null 2>&1; then
  echo "pooler: creating the server certificate"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=Socket database" \
    -keyout "$CERTS/server.key" -out "$RUN/server.csr" 2>/dev/null
  printf 'subjectAltName=%s\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' "$SAN" >"$RUN/server.ext"
  openssl x509 -req -in "$RUN/server.csr" -CA "$CERTS/ca.crt" -CAkey "$CERTS/ca.key" \
    -CAcreateserial -days 825 -extfile "$RUN/server.ext" -out "$CERTS/server.crt" 2>/dev/null
  chmod 600 "$CERTS/server.key"
  printf '%s' "$SAN" >"$CERTS/server.san"
fi

# ---------------------------------------------------------------------------
# Who may connect
# ---------------------------------------------------------------------------
HBA="$RUN/hba.conf"
{
  echo "# Written by pooler.sh at start. The first line that matches decides."
  echo "host all all 127.0.0.1/32 scram-sha-256"
  for gateway in ${POOLER_GATEWAYS:-}; do
    echo "host all all $gateway/32 reject"
  done
  if [ "${POOLER_PUBLIC:-off}" = "on" ]; then
    for range in ${POOLER_ALLOWED:-}; do
      echo "hostssl all all $range scram-sha-256"
    done
  fi
  for subnet in ${POOLER_INTERNAL_SUBNETS:-}; do
    echo "host all all $subnet scram-sha-256"
  done
  echo "host all all 0.0.0.0/0 reject"
  echo "host all all ::/0 reject"
} >"$HBA"

# PgBouncer signs in as the "pgbouncer" role only to look up the password hash of the
# user who is connecting; every user then signs in with their own database password.
escaped=$(printf '%s' "$POOLER_AUTH_PASSWORD" | sed 's/"/""/g')
printf '"pgbouncer" "%s"\n' "$escaped" >"$RUN/userlist.txt"
chmod 600 "$RUN/userlist.txt"

# The database's address. It changes when its container is replaced, for example by an
# update. PgBouncer's own DNS library remembers an answer for as long as Docker allows, which
# is 10 minutes, whatever dns_max_ttl says. So the address is looked up here instead.
db_addresses() {
  getent ahostsv4 "$DB_HOST" 2>/dev/null | awk '{ print $1 }' | sort -u
}
DB_ADDRESS=$(db_addresses | head -n 1)

write_config() {
  mode="$1"
  port="$2"
  cat >"$RUN/$mode.ini" <<EOF
[databases]
* = host=${DB_ADDRESS:-$DB_HOST} port=$DB_PORT

[pgbouncer]
listen_addr = 0.0.0.0
listen_port = $port
unix_socket_dir =
pool_mode = $mode
auth_type = hba
auth_hba_file = $HBA
auth_file = $RUN/userlist.txt
auth_user = pgbouncer
auth_query = SELECT * FROM pgbouncer.get_auth(\$1)
client_tls_sslmode = allow
client_tls_key_file = $CERTS/server.key
client_tls_cert_file = $CERTS/server.crt
max_client_conn = $MAX_CLIENTS
default_pool_size = $POOL_SIZE
max_prepared_statements = 200
ignore_startup_parameters = extra_float_digits,search_path
server_tls_sslmode = prefer
dns_max_ttl = 5
# After an update the database is back at another address. By default PgBouncer would wait 15
# seconds for the old one and 15 more before it tries again, and hold every client meanwhile.
server_connect_timeout = 5
server_login_retry = 2
log_connections = 0
log_disconnections = 0
admin_users =
stats_users =
EOF
}
write_config transaction 6543
write_config session 5432

pgbouncer "$RUN/transaction.ini" &
transaction=$!
pgbouncer "$RUN/session.ini" &
session=$!

stop() {
  kill -TERM "$transaction" "$session" 2>/dev/null || true
}
trap 'stop; wait; exit 0' TERM INT

# Tells both processes when the database has a new address. While it has none, for example
# during a restart, the last one stays.
follow_database() {
  found=$(db_addresses)
  if [ -z "$found" ] || printf '%s\n' "$found" | grep -qxF "${DB_ADDRESS:-none}"; then
    return 0
  fi
  DB_ADDRESS=$(printf '%s\n' "$found" | head -n 1)
  echo "pooler: the database moved to a new address"
  write_config transaction 6543
  write_config session 5432
  kill -HUP "$transaction" "$session" 2>/dev/null || true
}

# If either one stops, stop the other and leave, so that Docker starts the pair again.
while kill -0 "$transaction" 2>/dev/null && kill -0 "$session" 2>/dev/null; do
  follow_database
  sleep 2 &
  wait $! || true
done
echo "pooler: a PgBouncer process stopped, restarting the container"
stop
wait || true
exit 1
