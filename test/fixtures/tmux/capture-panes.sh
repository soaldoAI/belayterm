#!/usr/bin/env bash
# Records what real tmux prints for belayterm's agent-status script, one file per tmux version
# (DESIGN §5, "AI agent awareness"; CLAUDE.md: parsers are tested against real tmux output).
#
# `script` below is AGENT_STATUS_SCRIPT from src/main/tmux/commands.ts, byte for byte;
# test/main/agent-status.test.ts fails if the two disagree.
#
# The scenario, in one session `work` and one `other`:
#   shell     an idle shell
#   busy      a program printing every second             -> running
#   asking    a program waiting at "Continue? [y/N]"      -> awaiting you, once quiet long enough
#   done      exited 0, kept by remain-on-exit            -> finished
#   broke     exited 3, kept by remain-on-exit            -> failed
#   split     two panes; the ACTIVE one is the busy one
#   agentish  an agent's screen as Claude Code draws it: a rule, the `❯` input line, a rule,
#             a status bar — so the input line is NOT the last line — then nothing (sleep)
#   other     a second session with one idle shell
#
# Usage: test/fixtures/tmux/capture-panes.sh     (needs docker; rewrites panes-tmux-*.txt)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
script='T=; for t in tmux /opt/homebrew/bin/tmux /usr/local/bin/tmux; do if command -v "$t" >/dev/null 2>&1; then T=$t; break; fi; done; if [ -z "$T" ]; then exit 127; fi; echo "@@now $(date +%s)"; "$T" -u list-panes -a -F "#{session_id}|#{window_id}|#{pane_id}|#{pane_active}|#{pane_dead}|#{pane_dead_status}|#{window_activity}|#{pane_current_command}" || exit $?; echo "@@last"; for p in $("$T" list-panes -a -F "#{pane_active}#{pane_id}" | sed -n "s/^1//p"); do "$T" -u capture-pane -p -J -t "$p" | sed "/^[[:space:]]*$/d" | tail -n 4 | sed "s/^/$p /"; done'

capture() {
  local image="$1"
  docker run --rm -i -e SCRIPT="$script" "$image" sh -s <<'IN_CONTAINER'
set -e
if command -v apk >/dev/null; then apk add -q --no-cache tmux >/dev/null
else apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y tmux procps >/dev/null 2>&1
fi
section() { printf "@@@%s\n" "$1"; }
section version; tmux -V

section "no server"
set +e; sh -c "$SCRIPT" 2>&1; printf "@@@exit %s\n" $?; set -e

# Small, fixed size so captured lines are short and the same everywhere.
tmux new-session -d -s work -n shell -x 80 -y 24
tmux set-option -g remain-on-exit on
tmux new-window -t work -n busy 'while :; do echo tick; sleep 1; done'
tmux new-window -t work -n asking 'printf "Continue? [y/N] "; read answer'
tmux new-window -t work -n done 'echo all good; exit 0'
tmux new-window -t work -n broke 'echo something broke; exit 3'
tmux new-window -t work -n split
tmux split-window -t work:split 'while :; do echo split-tick; sleep 1; done'
tmux new-window -t work -n agentish 'printf "working on it\n────────\n❯ \n────────\n  ⏵⏵ auto mode\n"; exec sleep 100000'
tmux new-session -d -s other -n shell -x 80 -y 24
sleep 3

section "panes"
sh -c "$SCRIPT"; printf "@@@exit %s\n" $?
IN_CONTAINER
}

for image in debian:bullseye ubuntu:22.04 ubuntu:24.04 alpine:3.22; do
  out="$(capture "$image")"
  version="$(printf '%s\n' "$out" | sed -n '2p' | tr ' ' '-')"
  {
    echo "# belayterm test fixture: captured by capture-panes.sh from $image, do not edit by hand"
    printf '%s\n' "$out"
  } > "$here/panes-$version.txt"
  echo "wrote panes-$version.txt"
done
