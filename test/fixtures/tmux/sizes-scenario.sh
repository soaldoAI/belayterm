# Runs INSIDE a container, fed to `sh -s` by capture-sizes.sh. Not executable on its own.
#
# One session, two clients: a big one (a terminal, then a control client like belayterm) and a
# small control client. After every step it prints the size of each window, so what each tmux
# version really does is on record. The small client's lines are the ones
# src/main/tmux/control-commands.ts builds; test/main/tmux-control.test.ts checks they agree.
set -u

if command -v apk >/dev/null; then apk add -q --no-cache tmux >/dev/null
else apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y tmux >/dev/null 2>&1
fi
export SHELL=/bin/sh ENV= PS1='$ ' HOME=/tmp TERM=xterm
cd /tmp

section() { printf '@@%s\n' "$1"; }
# "step: @0=200x50 @1=200x50"
sizes() { printf '%s: %s\n' "$1" "$(tmux list-windows -t '$0' -F '#{window_id}=#{window_width}x#{window_height}' | tr '\n' ' ' | sed 's/ $//')"; }

section version; tmux -V

# Nobody else on the session: the list a client that is alone gets.
tmux -f /dev/null new-session -d -s work -x 100 -y 30
ask="display-message -p \"#{client_name}\" ; list-clients -t '\$0' -F \"#{client_name}|#{client_width}|#{client_height}|#{client_flags}\""
section 'alone commands'; printf '%s\n' "$ask"
section 'alone stream'; { sleep 0.5; printf '%s\n' "$ask"; sleep 0.5; } | tmux -u -C attach-session -t '$0'
tmux kill-server; sleep 0.5

for kind in terminal control; do
  tmux -f /dev/null new-session -d -s work -x 100 -y 30
  mkfifo big.in small.in
  if [ "$kind" = terminal ]; then
    # A real terminal, 200x51: the pane of a second, private tmux server. One row is its status line.
    tmux -L outer -f /dev/null new-session -d -x 200 -y 51 'env -u TMUX tmux attach-session -t work'
    tmux -L outer set-option -g status off
    sleep 1
  else
    tmux -u -C attach-session -t '$0' <big.in >big.out 2>&1 &
    exec 4>big.in
    sleep 0.5; echo 'refresh-client -C 200x50' >&4; sleep 0.5
  fi

  : >steps
  sizes 'big attached' >>steps
  tmux -u -C attach-session -t '$0' <small.in >small.out 2>&1 &
  small=$!
  exec 3>small.in
  sleep 0.7
  sizes 'small attached, no size sent' >>steps
  : >sent
  cmd() { printf '%s\n' "$1" >>sent; printf '%s\n' "$1" >&3; sleep 0.5; }

  cmd "display-message -p \"#{client_name}\" ; list-clients -t '\$0' -F \"#{client_name}|#{client_width}|#{client_height}|#{client_flags}\""
  cmd 'refresh-client -f ignore-size'
  sizes 'small asks not to be counted' >>steps
  if ! grep -q '^%error' small.out; then
    cmd 'refresh-client -C 80x24'
    sizes 'small sends its size' >>steps
  fi
  cmd "display-message -p \"#{client_name}\" ; list-clients -t '\$0' -F \"#{client_name}|#{client_width}|#{client_height}|#{client_flags}\""
  cmd "new-window -t '\$0'"
  sizes 'small opens a window' >>steps
  if ! grep -q '^%error' small.out; then
    cmd 'refresh-client -C 80x24'
    sizes 'small sends its size again' >>steps
  fi
  cmd 'select-window -t @0'
  sizes 'small selects the first window' >>steps
  cmd 'refresh-client -f !ignore-size'
  cmd 'refresh-client -C 80x24'
  sizes 'small asks to be counted' >>steps
  cmd 'select-window -t @0'
  sizes 'small selects the window it is on' >>steps
  if [ "$kind" = terminal ]; then tmux -L outer kill-server
  else exec 4>&-
  fi
  sleep 0.7
  sizes 'big left' >>steps
  exec 3>&-
  wait "$small"

  section "$kind sizes"; cat steps
  section "$kind commands"; cat sent
  section "$kind stream"; cat small.out
  tmux kill-server; rm -f big.in small.in big.out small.out; sleep 0.5
done
