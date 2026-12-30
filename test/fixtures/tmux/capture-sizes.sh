#!/usr/bin/env bash
# Records how real tmux sizes a session that a big and a small client share (RTM F-29), one
# file per tmux version. What runs inside each container is sizes-scenario.sh.
#
# Usage: test/fixtures/tmux/capture-sizes.sh   (needs docker; rewrites sizes-*.txt here)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for image in debian:bullseye ubuntu:22.04 node:22-bookworm-slim ubuntu:24.04 alpine:3.22; do
  # --hostname: the container's random id would otherwise land in the fixture.
  out="$(docker run --rm -i --hostname box "$image" sh -s < "$here/sizes-scenario.sh")"
  version="$(printf '%s\n' "$out" | sed -n '2p' | tr ' ' '-')"
  {
    echo "# belayterm test fixture: captured by capture-sizes.sh from $image, do not edit by hand"
    printf '%s\n' "$out"
  } > "$here/sizes-$version.txt"
  echo "wrote sizes-$version.txt"
done
