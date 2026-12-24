#!/usr/bin/env bash
# Records what real tmux does with belayterm's session-journal commands (DESIGN §8 phase 7c),
# one file per tmux version: the control-mode replies the app parses, and what landed on disk.
#
# The lines sent are journal-commands.txt, which test/main/journal.test.ts holds equal to what
# src/main/tmux/control-commands.ts builds. The scenario, in a folder whose name has a space
# and a `%`, a session whose name has a space and a `/`:
#   on    status (off), the hooks and the mark, both panes piped, status (on)
#   then  a window made from outside belayterm (the hook journals it), a sum worked out in
#         each pane — the journal must hold the ANSWER, which the typed line does not contain
#         (a writer that buffers keeps the typed line and loses the output) — and the user's
#         own hook on the same event, which must still run
#   off   the hooks and the mark removed, every pipe closed, status (off)
#   cap   the same pipe-pane line with the cap set to one 512-byte block: the file stops at
#         the cap, the pane runs on, and tmux reports it not writing after its next output
#
# Usage: test/fixtures/tmux/capture-journal.sh    (needs docker; rewrites journal-tmux-*.txt)
set -euo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
on="$(sed -n '/^@@on$/,/^@@off$/p' "$here/journal-commands.txt" | sed '1d;$d')"
off="$(sed -n '/^@@off$/,$p' "$here/journal-commands.txt" | sed '1d')"

for image in debian:bullseye ubuntu:22.04 ubuntu:24.04 alpine:3.22; do
  out="$(docker run --rm -i --hostname box -e ON="$on" -e OFF="$off" "$image" sh -s <<'IN_CONTAINER'
set -u
if command -v apk >/dev/null; then apk add -q --no-cache tmux >/dev/null
else apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y tmux >/dev/null 2>&1
fi
export SHELL=/bin/sh ENV= PS1='$ ' HOME=/tmp
section() { printf '@@%s\n' "$1"; }
section version; tmux -V
dir="/tmp/my 50% proj"
mkdir -p "$dir"
tmux -f /dev/null new-session -d -s "my s/x" -c "$dir" -x 80 -y 24
tmux split-window -t '$0' -c "$dir"
tmux set-hook -t '$0' after-new-window "set-option -t '\$0' @userhook ran"
section "control on"
{ printf '%s\n' "$ON"; sleep 2; } | tmux -u -C attach-session -t '$0' 2>&1 | grep -v '^%output\|^%layout-change\|^%window-pane-changed'
tmux new-window -t '$0' -c "$dir"; sleep 0.5
i=0; for p in $(tmux list-panes -s -t '$0' -F '#{pane_id}'); do tmux send-keys -t "$p" "echo answer-\$((100+$i))" Enter; i=$((i+1)); done
sleep 1
section "panes after"
tmux list-panes -s -t '$0' -F '#{pane_id}|#{pane_pipe}'
section "user hook"
tmux display -p -t '$0' '#{@userhook}'
section "files"
# Names carry the date: the date is replaced, the rest is what the test checks.
(cd "$dir" && find .belayterm | sort | while read -r f; do
  printf '%s %s\n' "$(stat -c %a "$f")" "$(printf '%s' "$f" | sed 's/-[0-9]\{8\}-[0-9]\{6\}\.log$/-DATE.log/')"
done)
section "gitignore"
cat "$dir/.belayterm/.gitignore"
section "journalled lines"
for f in "$dir"/.belayterm/journal/*.log; do grep -a -o 'answer-10[0-9]' "$f" | sort -u; done | sort
section "control off"
{ printf '%s\n' "$OFF"; sleep 1; } | tmux -u -C attach-session -t '$0' 2>&1 | grep -v '^%output\|^%layout-change\|^%window-pane-changed'
section "hooks after off"
tmux show-hooks -t '$0'
section "cap"
tmux new-session -d -s capped -c /tmp
capped=$(tmux list-panes -t capped -F '#{pane_id}')
line=$(printf '%s\n' "$ON" | grep '^pipe-pane -o -t %0 ' | sed "s/ulimit -f [0-9]*;/ulimit -f 1;/; s/-t %0 /-t $capped /")
{ printf '%s\n' "$line"; sleep 1; } | tmux -u -C attach-session -t capped >/dev/null 2>&1
tmux send-keys -t capped 'seq 1 2000' Enter; sleep 1.5
tmux send-keys -t capped 'echo after' Enter; sleep 1
printf 'bytes %s\n' "$(cat /tmp/.belayterm/journal/capped-*.log | wc -c | tr -d ' ')"
printf 'writing %s\n' "$(tmux display -p -t capped '#{pane_pipe}')"
printf 'pane dead %s\n' "$(tmux display -p -t capped '#{pane_dead}')"
IN_CONTAINER
)"
  version="$(printf '%s\n' "$out" | sed -n '2p' | tr ' ' '-')"
  {
    echo "# belayterm test fixture: captured by capture-journal.sh from $image, do not edit by hand"
    printf '%s\n' "$out"
  } > "$here/journal-$version.txt"
  echo "wrote journal-$version.txt"
done
