#!/usr/bin/env bash
# Records a real tmux control-mode session (`tmux -C attach`), one file per tmux version.
#
# CLAUDE.md: "tmux output parsing must be tested against real fixtures captured from a real
# tmux" — and the control-mode protocol is the parser with the sharpest edges in the app.
# What runs inside each container is control-scenario.sh, next to this file.
#
# Usage: test/fixtures/tmux/capture-control.sh   (needs docker; rewrites control-*.txt here)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

for image in debian:bullseye ubuntu:22.04 ubuntu:24.04 alpine:3.22; do
  # --hostname: the container's random id would otherwise land in the fixture.
  out="$(docker run --rm -i --hostname box "$image" sh -s < "$here/control-scenario.sh")"
  version="$(printf '%s\n' "$out" | sed -n '2p' | tr ' ' '-')"
  {
    echo "# belayterm test fixture: captured by capture-control.sh from $image, do not edit by hand"
    printf '%s\n' "$out"
  } > "$here/control-$version.txt"
  echo "wrote control-$version.txt"
done
