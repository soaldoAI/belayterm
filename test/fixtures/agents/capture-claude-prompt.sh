#!/usr/bin/env bash
# Records Claude Code's Bash permission prompt the way belayterm reads it: through tmux's
# `capture-pane -p -J -S -60` on the window (readWindowCommand in src/main/tmux/commands.ts).
#
# CLAUDE.md: parsers are tested against real captures, not hand-written strings.
#
# Runs Claude Code in a PRIVATE tmux server (`-L belayterm-capture`), never the user's own, in
# the repository folder (which must already be trusted), with project settings only so its
# prompts are not pre-approved. Asks it to `touch` one file under /tmp, answers the first
# prompt with "1" and the second with Esc, and checks which command ran. Spends a few tokens.
#
# Usage: test/fixtures/agents/capture-claude-prompt.sh   (needs `claude` and `tmux`)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
repo="$(cd "$here/../../.." && pwd)"
T=(tmux -L belayterm-capture -f /dev/null)
version="$(claude --version | sed -n 's/^\([0-9][0-9.]*\).*/\1/p')"
trap '"${T[@]}" kill-server 2>/dev/null || true; rm -f /tmp/belayterm-probe-yes /tmp/belayterm-probe-no' EXIT

"${T[@]}" new-session -d -s cc -x 100 -y 40 -c "$repo" "claude --setting-sources project --permission-mode default"
sleep 12
window="$("${T[@]}" display -p -t cc '#{window_id}')"

ask() {
  "${T[@]}" send-keys -t cc -l "Run exactly this shell command with the Bash tool and nothing else, do not explain first: $1"
  sleep 0.5
  "${T[@]}" send-keys -t cc Enter
  for _ in $(seq 1 45); do
    sleep 2
    if "${T[@]}" capture-pane -p -t cc | grep -q 'Do you want to proceed'; then return 0; fi
  done
  echo "no permission prompt appeared for: $1" >&2
  return 1
}
# The banner names the model, the account's plan and the folder: not ours to publish. Blanked
# here, by the script, so the committed files are still exactly what this produces.
capture() {
  "${T[@]}" -u capture-pane -p -J -t "$window" -S -60 |
    sed -E 's/[A-Z][a-z]+ [0-9.]+ with [a-z]+ effort.*$/(model and plan)/; s#~/[^ ]+#~/belayterm#' > "$here/claude-code-$version-$1.txt"
}

ask 'touch /tmp/belayterm-probe-yes'
capture bash-prompt
"${T[@]}" send-keys -t "$window" -H 31
sleep 8
test -e /tmp/belayterm-probe-yes || { echo '"1" did not approve' >&2; exit 1; }

ask 'touch /tmp/belayterm-probe-no'
capture bash-prompt-2
"${T[@]}" send-keys -t "$window" -H 1b
sleep 6
if test -e /tmp/belayterm-probe-no; then echo 'Esc did not cancel' >&2; exit 1; fi
capture after-esc

echo "wrote claude-code-$version-*.txt: \"1\" approved and Esc cancelled"
