#!/usr/bin/env bash
# Records what real tmux prints for the commands belayterm runs, one file per tmux version.
#
# CLAUDE.md: "tmux output parsing must be tested against real fixtures captured from a real
# tmux, not hand-written strings." These are those fixtures. Each image below ships a
# different tmux; the sharp edges differ between them (3.1 refuses `.` and `:` in names and
# prints a tab in a name raw; 3.2+ escape it as `\t`; every version turns a TAB SEPARATOR in
# -F output into `_`, which is why the format uses `|`).
#
# The format string is copied from src/main/tmux/commands.ts, and test/main/tmux.test.ts
# fails if the two disagree.
#
# Usage: test/fixtures/tmux/capture.sh      (needs docker; rewrites this directory's *.txt)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
format='#{session_id}|#{session_windows}|#{session_attached}|#{session_created}|#{session_activity}|#{session_name}'
folders='@path|#{session_id}|#{?session_path,#{session_path},#{pane_current_path}}'

capture() {
  local image="$1"
  docker run --rm -i -e FORMAT="$format" -e FOLDERS="$folders" "$image" sh -c '
    if command -v apk >/dev/null; then apk add -q --no-cache tmux >/dev/null
    else apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y tmux >/dev/null 2>&1
    fi
    section() { printf "@@%s\n" "$1"; }
    result() { printf "@@exit %s\n" "$1"; }

    section version; tmux -V

    # Before any server exists: what "no sessions" looks like on this version.
    section "list-sessions, no server"; set +e
    tmux -u list-sessions -F "$FORMAT" 2>&1; result $?

    tmux new-session -d -s plain
    tmux new-window -t plain
    tmux new-window -t plain
    tmux new-session -d -s "has space"
    tmux new-session -d -s "pipe|in|name"
    tmux new-session -d -s "ünïcødé-名前"
    tmux new-session -d -s "$(printf "tab\tname")"
    tmux new-session -d -s 0123
    section "list-sessions"
    tmux -u list-sessions -F "$FORMAT" 2>/dev/null; result $?

    # Folders for grouping (RTM F-27), added after the listing above so it stays as it was:
    # one given with -c, one with a | and a comma in it, one with a newline in it, and one
    # under a home folder with a trailing slash.
    mkdir -p /srv/app "/srv/odd|dir,x" "$(printf "/srv/two\nlines")" /home/alice/proj
    tmux new-session -d -s in-app -c /srv/app
    tmux new-session -d -s odd-dir -c "/srv/odd|dir,x"
    tmux new-session -d -s newline-dir -c "$(printf "/srv/two\nlines")"
    tmux new-session -d -s homed -c /home/alice/proj/
    section "list-sessions with folders"
    tmux -u list-sessions -F "$FORMAT" ";" list-sessions -F "$FOLDERS" 2>/dev/null; result $?

    section "new-session, duplicate name"
    tmux new-session -d -s plain 2>&1; result $?

    section "missing tmux"
    sh -c "exec definitely-not-tmux" 2>/dev/null; result $?
  '
}

for image in debian:bullseye ubuntu:22.04 ubuntu:24.04 alpine:3.22; do
  out="$(capture "$image")"
  version="$(printf '%s\n' "$out" | sed -n '2p' | tr ' ' '-')"
  {
    echo "# belayterm test fixture: captured by capture.sh from $image, do not edit by hand"
    printf '%s\n' "$out"
  } > "$here/$version.txt"
  echo "wrote $version.txt"
done
