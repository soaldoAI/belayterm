#!/usr/bin/env bash
# Records what real tmux answers when asked which folder a window's panes are in now, in a
# session that was started somewhere else. One file per tmux version.
#
# Usage: test/fixtures/tmux/capture-folders.sh   (needs docker; rewrites folders-*.txt here)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for image in debian:bullseye ubuntu:22.04 ubuntu:24.04 alpine:3.22; do
  # --hostname: the container's random id would otherwise land in the fixture.
  out="$(docker run --rm -i --hostname box "$image" sh -s < "$here/folders-scenario.sh")"
  version="$(printf '%s\n' "$out" | sed -n '2p' | tr ' ' '-')"
  {
    echo "# belayterm test fixture: captured by capture-folders.sh from $image, do not edit by hand"
    printf '%s\n' "$out"
  } > "$here/folders-$version.txt"
  echo "wrote folders-$version.txt"
done
