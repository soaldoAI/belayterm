#!/usr/bin/env bash
# Runs inside the desktop container (see run.mjs). As root: install Electron's sandbox helper
# the way a packaged install has it (setuid root), and give alice a home with an SSH setup.
# Then, as alice: an agent, a virtual display, the app, and the driver.
set -euo pipefail

cp -a /src/node_modules/electron/dist /opt/electron
chown root:root /opt/electron/chrome-sandbox
chmod 4755 /opt/electron/chrome-sandbox
chmod 777 /out

home=/home/alice
mkdir -p "$home/.ssh"
# What alice's own `ssh` would have recorded: the real key for box, a WRONG one for changed.
for _ in $(seq 1 120); do
  ssh-keyscan -t ed25519 box.example.com 2>/dev/null > "$home/.ssh/known_hosts" && [ -s "$home/.ssh/known_hosts" ] && break
  sleep 1
done
[ -s "$home/.ssh/known_hosts" ] || { echo "the test sshd never came up"; exit 1; }
# The same key recorded for port 2222, where nothing listens: so `refused` gets as far as dialling.
sed -n 's/^box\.example\.com /[box.example.com]:2222 /p' "$home/.ssh/known_hosts" >> "$home/.ssh/known_hosts"
ssh-keygen -q -t ed25519 -N '' -C '' -f /tmp/wrong
echo "changed.example.com $(cut -d' ' -f1,2 /tmp/wrong.pub)" >> "$home/.ssh/known_hosts"
rm -f /tmp/wrong /tmp/wrong.pub
cat > "$home/.ssh/config" <<'CONFIG'
Host box
    HostName box.example.com
    User alice

Host refused
    HostName box.example.com
    Port 2222
    User alice

Host changed
    HostName changed.example.com
    User alice

Host never-trusted
    HostName unknown.example.com
    User alice

Host cloud-box
    HostName i-12345678
    User alice
    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2
CONFIG
# RTM F-65: a stand-in `aws` with one EC2 instance, stopped. It logs every call so the
# scenario can check belayterm asked nothing it should not have. Never reaches AWS.
cat > /usr/local/bin/aws <<'FAKE_AWS'
#!/bin/sh
echo "$*" >> /tmp/aws-calls
state=/tmp/fake-ec2-state
[ -f "$state" ] || echo stopped > "$state"
case "$1 $2" in
  "--version "*) echo "aws-cli/2.0.0 fake"; exit 0 ;;
  "ec2 describe-instances") cat "$state" ;;
  "ec2 start-instances") echo running > "$state"; echo pending ;;
  "ec2 stop-instances") echo stopped > "$state"; echo stopping ;;
  *) echo "fake aws: not supported: $*" >&2; exit 1 ;;
esac
FAKE_AWS
chmod 755 /usr/local/bin/aws
chown -R alice:alice "$home/.ssh"
chmod 700 "$home/.ssh" && chmod 600 "$home/.ssh/config"

exec su alice -c 'bash -s' <<'AS_ALICE'
set -euo pipefail
cd ~
eval "$(ssh-agent -s)" >/dev/null
printf '%s\n' "$PRIVATE_KEY" | ssh-add -q -
export DISPLAY=:99
Xvfb :99 -screen 0 1280x800x24 -nolisten tcp >/dev/null 2>&1 &
sleep 1
/opt/electron/electron /src --remote-debugging-port=9222 --remote-allow-origins='*' \
  >/tmp/electron.log 2>&1 &
app=$!
status=0
node /src/test/e2e/driver.mjs || status=$?
# A second launch while the first runs must hand over and exit at once — not linger with no
# window, which on macOS piled up copies and looked like "nothing started" (2026-12-23).
if [ "$status" -eq 0 ]; then
  second=0
  timeout 20 /opt/electron/electron /src >/tmp/second.log 2>&1 || second=$?
  if [ "$second" -ne 0 ]; then
    echo "a second launch did not exit cleanly (status $second; 124 means it was still running after 20s)"
    status=1
  elif ! kill -0 "$app" 2>/dev/null; then
    echo "the first copy died when a second was launched"
    status=1
  else
    echo "  ✓ a second launch hands over and exits; the first keeps running"
  fi
fi
kill "$app" 2>/dev/null || true
if [ "$status" -ne 0 ]; then
  echo "---- electron log (last 40 lines) ----"
  tail -40 /tmp/electron.log
fi
exit "$status"
AS_ALICE
