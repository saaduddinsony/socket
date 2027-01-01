#!/bin/sh
# Socket's AI service runs as an unprivileged user of its own (uid 10001). This entrypoint runs
# first as root, puts the mounted data where that user can use it, then drops to it for good with
# exec, so signals still reach gunicorn and Celery. Every command this image runs goes through
# here: the API, the worker, and any one-off job of an update or a backup.
set -e

# find's -execdir refuses to run when PATH holds a relative entry, so give THAT find a fixed,
# absolute PATH of its own below (env PATH=... find ...). The script's own PATH is left alone, so
# the command we exec into keeps the image's PATH — which has /opt/venv/bin, where gunicorn, celery
# and python live and are called by their bare names from the compose file.
FIND_PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

SOCKET_UID=10001
SOCKET_GID=10001
# A fixed home, never an inherited $HOME (which is "/" on some hosts and would put the whole image
# under this look). HOME is set to it before the drop, so caches land where this user owns.
SOCKET_HOME=/home/socket

# A fresh volume, or one brought back by a restored backup, is owned by root; so is a file left by
# the older image, which runs as root, after a step back and then forward again. Put every entry
# this user cannot own right, and only those: `find` reads names and owners, never contents, and
# -h never follows a symbolic link out of the tree. Not a chown of the whole tree each start.
# -execdir, not -exec: find runs chown from inside the folder it has already opened, naming each
# entry as "./name", so a folder in the middle of the path cannot be swapped for a symbolic link
# between the look and the change to send the chown somewhere outside the tree.
mkdir -p "$SOCKET_HOME"
for dir in "${SPARSE_INDEX_PATH:-/data/sparse_indexes}" /var/lib/socket-legacy "$SOCKET_HOME"; do
  [ -d "$dir" ] || continue
  # The API and the worker share these volumes, so a file can vanish mid-look; if find ends in an
  # error, log one line and carry on rather than failing the start (set -e is not in force here).
  if ! env PATH="$FIND_PATH" find "$dir" -xdev ! -user "$SOCKET_UID" -execdir chown -h "$SOCKET_UID:$SOCKET_GID" {} +; then
    echo "socket-entrypoint: could not check every entry under $dir (a file may have changed); continuing" >&2
  fi
done

export HOME="$SOCKET_HOME"
exec setpriv --reuid="$SOCKET_UID" --regid="$SOCKET_GID" --clear-groups \
  --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all -- "$@"
