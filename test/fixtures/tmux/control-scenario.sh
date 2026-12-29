# Runs INSIDE a container, fed to `sh -s` by capture-control.sh. Not executable on its own.
#
# Drives one real tmux control-mode client (`tmux -C attach`) over plain pipes — exactly how
# belayterm drives it over an SSH exec channel with no pty — and records every byte tmux
# writes back. The commands sent are the ones src/main/tmux/control-commands.ts builds, and
# test/main/tmux-control.test.ts checks that the two lists agree.
set -u

if command -v apk >/dev/null; then apk add -q --no-cache tmux >/dev/null
else apt-get -qq update >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get -qq install -y tmux >/dev/null 2>&1
fi

# A predictable shell in every pane: no rc files, a one-character prompt, no hostname or user
# anywhere in the output (CLAUDE.md: no real names in fixtures).
export SHELL=/bin/sh ENV= PS1='$ ' HOME=/tmp
cd /tmp

section() { printf '@@%s\n' "$1"; }
result() { printf '@@exit %s\n' "$1"; }

section version; tmux -V

# What attaching to a session that does not exist looks like.
section "control attach, missing session"
tmux -f /dev/null new-session -d -s placeholder -x 80 -y 24
tmux -u -C attach-session -t '$99' </dev/null 2>&1; result $?
tmux kill-server; sleep 0.3

# The program the first window runs: plain text, a tab, a backslash, UTF-8 and colour, so the
# capture shows how each version escapes each of them.
cat >/tmp/show <<'EOF'
printf 'plain\ttab back\\slash \303\274n\303\257 \345\220\215 \033[31mred\033[0m\n'
# Longer than the 100-column pane, so tmux wraps it: the snapshot must give it back whole,
# or a URL copied from history breaks in pieces (issue #40).
printf 'https://example.com/path01-abcdefgh/path02-abcdefgh/path03-abcdefgh/path04-abcdefgh/path05-abcdefgh/path06-abcdefgh/path07-abcdefgh/path08-abcdefgh/end\n'
EOF

tmux -f /dev/null new-session -d -s work -x 80 -y 24
tmux new-window -t work -n logs
tmux split-window -t work:1
tmux select-window -t work:0

mkfifo /tmp/in
tmux -u -C attach-session -t '$0' </tmp/in >/tmp/out 2>/tmp/err &
client=$!
exec 3>/tmp/in
sleep 1

commands=''
cmd() {
  commands="$commands$1
"
  printf '%s\n' "$1" >&3
  sleep "${2:-0.5}"
}

cmd 'refresh-client -C 100x30'
cmd "list-windows -t '\$0' -F \"#{window_id}|#{window_index}|#{window_active}|#{window_panes}|#{pane_id}|#{pane_width}|#{pane_height}|#{window_name}\""
# "sh /tmp/show" and Enter, typed as hex the way belayterm sends keystrokes.
cmd 'send-keys -t %0 -H 73 68 20 2f 74 6d 70 2f 73 68 6f 77 0d' 1
# More lines than the pane is tall, so %2 has history: "seq 1 50" and Enter.
cmd 'send-keys -t %2 -H 73 65 71 20 31 20 35 30 0d' 1
# A snapshot is one line, two commands: cursor, then the history and the screen
# (control-commands.ts). %0 has no history; %2 does.
cmd 'display-message -p -t %0 "#{cursor_x}|#{cursor_y}|#{pane_width}|#{pane_height}" ; capture-pane -p -e -J -S -2000 -t %0'
cmd 'display-message -p -t %2 "#{cursor_x}|#{cursor_y}|#{pane_width}|#{pane_height}" ; capture-pane -p -e -J -S -2000 -t %2'
cmd 'select-window -t @1'
cmd "new-window -t '\$0'"
cmd 'rename-window -t @2 build'
cmd 'kill-window -t @2'
cmd 'select-window -t @0'
cmd 'this-is-not-a-command'
# Another client ends the session out from under this one.
tmux kill-session -t work
sleep 1
# tmux 3.1c keeps a control client alive after its session is killed and never says %exit;
# asking about the session is how belayterm notices. (3.2+ has exited by now, so this write
# may hit a closed pipe — hence the trap.)
trap '' PIPE
cmd "list-windows -t '\$0' -F \"#{window_id}|#{window_index}|#{window_active}|#{window_panes}|#{pane_id}|#{pane_width}|#{pane_height}|#{window_name}\"" 1
exec 3>&-
wait "$client"; status=$?

section "control commands"
printf '%s' "$commands"
section "control stream"
cat /tmp/out
result "$status"
section "control stderr"
cat /tmp/err

# A client that simply stops writing: closing stdin is how belayterm detaches.
tmux -f /dev/null new-session -d -s quiet -x 80 -y 24
section "control detach by closing stdin"
tmux -u -C attach-session -t '$0' </dev/null 2>&1; result $?
section "sessions after detach"
tmux list-sessions -F '#{session_id}|#{session_attached}|#{session_name}' 2>&1; result $?
tmux kill-server; sleep 0.3

# This client ends its own session: what belayterm sends after the user chose Kill.
tmux -f /dev/null new-session -d -s doomed -x 80 -y 24
rm -f /tmp/in; mkfifo /tmp/in
tmux -u -C attach-session -t '$0' </tmp/in >/tmp/out 2>/tmp/err &
client=$!
exec 3>/tmp/in
sleep 1
commands=''
cmd "kill-session -t '\$0'" 1
exec 3>&-
wait "$client"; status=$?
section "kill commands"
printf '%s' "$commands"
section "kill stream"
cat /tmp/out
result "$status"
section "sessions after kill"
tmux list-sessions 2>&1; result $?
