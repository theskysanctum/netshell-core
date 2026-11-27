#!/usr/bin/env bash
# Vendors NetShell Core into an app, or checks whether the app's copy is current.
#
#   tools/sync-to-app.sh /c/path/to/app              copy the core into <app>/vendor/netshell-core
#   tools/sync-to-app.sh /c/path/to/app --check      exit 1 if the app's copy differs from here
#
# The app's vendor/netshell-core/CORE_VERSION records the core version and a content hash, so
# drift is a one-line answer. --check hashes the app's own files, so an edited vendored copy is
# caught too. Never edit a vendored copy: change the core, then re-run this.

set -euo pipefail

core_root=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)

# Everything an app needs, licence included - the upstream MIT notice has to travel with copies.
MANIFEST="data src VERSION package.json LICENSE LICENSE-UPSTREAM.txt CREDITS.md README.md VENDORING.md"

if [ $# -lt 1 ] || [ $# -gt 2 ]; then
  echo "usage: tools/sync-to-app.sh <app-path> [--check]" >&2
  exit 2
fi

app_path=$1
mode=${2:-}
dest="$app_path/vendor/netshell-core"

if [ ! -d "$app_path" ]; then
  echo "sync-core: $app_path is not a directory" >&2
  exit 2
fi

if [ -n "$mode" ] && [ "$mode" != "--check" ]; then
  echo "sync-core: unknown option $mode" >&2
  exit 2
fi

content_hash() {
  # Hash of every vendored file's path+bytes, independent of mtime and checkout order.
  # shellcheck disable=SC2086
  ( cd "$1" && find $MANIFEST -type f -print0 | sort -z | xargs -0 sha256sum ) | sha256sum | cut -d' ' -f1
}

stamp_for() {
  local root=$1
  printf 'core %s\ndata %s\n' "$(cat "$root/VERSION")" "$(content_hash "$root")"
}

here_stamp=$(stamp_for "$core_root")

if [ "$mode" = "--check" ]; then
  if [ ! -d "$dest" ] || [ ! -f "$dest/VERSION" ]; then
    echo "sync-core: core is not vendored into $app_path (no $dest)" >&2
    exit 1
  fi

  there_stamp=$(stamp_for "$dest")
  if [ "$here_stamp" != "$there_stamp" ]; then
    echo "sync-core: $app_path is out of date" >&2
    echo "--- app copy ---"; echo "$there_stamp" >&2
    echo "--- core ---"; echo "$here_stamp" >&2
    if [ -f "$dest/CORE_VERSION" ]; then
      echo "--- recorded at last sync ---"; head -2 "$dest/CORE_VERSION" >&2
    fi
    exit 1
  fi

  echo "sync-core: $app_path is current ($(echo "$here_stamp" | head -1))"
  exit 0
fi

rm -rf "$dest"
mkdir -p "$dest"

for item in $MANIFEST; do
  cp -R "$core_root/$item" "$dest/$item"
done

printf '%s\n' "$here_stamp" > "$dest/CORE_VERSION"

echo "sync-core: vendored $(echo "$here_stamp" | head -1 | cut -d' ' -f2) into $dest"
echo "sync-core: use it from the app with:"
echo "  const core = require('./vendor/netshell-core')"
