#!/bin/sh
# Makes the package to upload: one folder "socket" in a zip, with everything in it.
#   ./build.sh <where to put it> <its number> [the static dashboard]
# The number is shown in the dashboard. Every package gets a new one, also when only a word changed.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
out=$1
number=${2:?Give the package a number that no other package has}
dashboard=${3:-}
version=$(sed -n "s/.*VERSION = '\([^']*\)'.*/\1/p" "$here/packages/core/src/Contract/Api.php")
zip="$out/socket-php-$version-$number.zip"
if [ -e "$zip" ]; then echo "There is a package $number already: $zip" >&2; exit 1; fi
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
printf "<?php return ['version' => '%s', 'package' => '%s', 'commit' => '%s', 'made' => '%s', 'php' => '8.3'];\n" "$version" "$number" "$(git -C "$here" describe --always --dirty 2>/dev/null || echo unknown)" "$(date -u +%Y-%m-%dT%H:%MZ)" > "$top/system/package.php"
printf 'Require all denied\n<IfModule !mod_authz_core.c>\nDeny from all\n</IfModule>\n' > "$top/system/.htaccess"
cp "$here/../../LICENSE" "$here/../../NOTICE" "$top/system/"
php -r 'require $argv[1]."/vendor/autoload.php"; App\Socket\Needless::pack($argv[1]);' "$top/system"
find "$top/system" -type d -empty -not -path '*/bootstrap/cache' -delete
cp "$here/INSTALL.txt" "$top/"
# What the files beside the program look like as they come, so that an update knows what a host or the owner changed
php -r 'require $argv[1]."/system/vendor/autoload.php"; App\Socket\Updater::pack($argv[1]);' "$top"
if [ -n "$dashboard" ]; then
  for part in pages.json redirects.json socket-dashboard.js pglite; do [ -e "$dashboard/$part" ] || { echo "$dashboard has no $part: make it with dashboard/build.sh" >&2; exit 1; }; done
  cp -R "$dashboard" "$top/system/dashboard"
fi
# Hosts refuse to run a file that others may write to
find "$top" -type d -exec chmod 755 {} +
find "$top" -type f -exec chmod 644 {} +
mkdir -p "$out"
# The note on what this is comes last. An update is complete once it is there, see public/index.php
(cd "$work" && zip -qr -X "$zip" socket -x socket/system/package.php && zip -q -X "$zip" socket/system/package.php)
echo "$zip"
