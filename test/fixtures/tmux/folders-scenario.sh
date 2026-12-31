# Runs INSIDE a container, fed to `sh -s` by capture-folders.sh. Not executable on its own.
#
# A session started in ~/shop, its windows since moved elsewhere. `ask` is the line
# src/main/tmux/control-commands.ts builds; test/main/tmux-control.test.ts checks they agree.
set -u

if command -v apk >/dev/null; then apk add -q --no-cache tmux >/dev/null
else apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y tmux >/dev/null 2>&1
fi
export SHELL=/bin/sh ENV= PS1='$ ' HOME=/home/alice TERM=xterm
odd="$HOME/a|b 100%d é"
broken="$HOME/two
1|/etc"
mkdir -p "$HOME/shop" "$HOME/other" "$odd" "$broken"

section() { printf '@@%s\n' "$1"; }
ask() {
  section "$1"
  { sleep 0.3; printf '%s\n' "list-panes -t $2 -F \"#{pane_active}|#{pane_current_path}\""; sleep 0.3; } | tmux -u -C attach-session -t '$0'
}

section version; tmux -V
tmux -u -f /dev/null new-session -d -s work -x 100 -y 30 -c "$HOME/shop"
ask started @0
tmux send-keys -t @0 'cd ~/other' Enter; sleep 0.5
ask moved @0
# Two panes: the second is the active one.
tmux split-window -t @0 -c "$HOME/shop"; sleep 0.3
ask split @0
tmux new-window -t '$0' -c "$odd"; sleep 0.3
ask odd @1
tmux new-window -t '$0' -c "$broken"; sleep 0.3
ask broken @2
tmux kill-server
