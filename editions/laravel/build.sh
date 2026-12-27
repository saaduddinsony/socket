#!/bin/sh
# Makes the package to upload: one folder "socket" in a zip, with everything in it.
#   ./build.sh <where to put it> [the static dashboard]
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1
dashboard=${2:-}
version=$(sed -n "s/.*VERSION = '\([^']*\)'.*/\1/p" "$here/packages/core/src/Contract/Api.php")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
top="$work/socket"
mkdir -p "$top/system"
cp "$here/public/index.php" "$here/public/.htaccess" "$here/public/.user.ini" "$top/"
for part in app bootstrap config packages resources routes artisan probe.php composer.json composer.lock; do cp -R "$here/$part" "$top/system/"; done
find "$top/system/bootstrap/cache" -name '*.php' -delete
(cd "$top/system" && composer install --no-dev --no-scripts --no-interaction --no-progress --classmap-authoritative --quiet)
# Tests and documents of other people's packages are not needed on a server
find "$top/system/vendor" -type d \( -iname tests -o -iname test -o -iname docs -o -iname .github \) -prune -exec rm -rf {} +
printf 'Require all denied\n<IfModule !mod_authz_core.c>\nDeny from all\n</IfModule>\n' > "$top/system/.htaccess"
cp "$here/../../LICENSE" "$here/../../NOTICE" "$top/system/"
cp "$here/INSTALL.txt" "$top/"
if [ -n "$dashboard" ]; then cp -R "$dashboard" "$top/system/dashboard"; fi
# Hosts refuse to run a file that others may write to
find "$top" -type d -exec chmod 755 {} +
find "$top" -type f -exec chmod 644 {} +
mkdir -p "$out"
rm -f "$out/socket-php-$version.zip"
(cd "$work" && zip -qr -X "$out/socket-php-$version.zip" socket)
echo "$out/socket-php-$version.zip"
