#!/usr/bin/env bash
# Captures what a real OpenSSH makes of dot-ssh/config, one file per alias in aliases.txt.
#
# Why a container: `ssh` takes the home directory from the passwd database, not from $HOME, so
# the only way to make "~" mean this fixture is to be a user whose home it is. The container
# has exactly one such user, alice, which is also what keeps real names out of the output.
#
# Usage: test/fixtures/ssh-home/capture.sh     (needs docker; rewrites expected/)
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="${BELAYTERM_CAPTURE_IMAGE:-alpine:3.22}"
keys='^(hostname|user|port|identityfile|identitiesonly|identityagent|proxyjump|proxycommand) '

raw="$(docker run --rm -i -v "$here:/fixture:ro" "$image" sh -eu -c '
  apk add --no-cache openssh-client-default >/dev/null
  adduser -D alice >/dev/null
  cp -r /fixture/dot-ssh /home/alice/.ssh
  chown -R alice:alice /home/alice/.ssh
  chmod -R go-rwx /home/alice/.ssh
  echo "@@version $(ssh -V 2>&1)"
  while IFS= read -r alias; do
    [ -n "$alias" ] || continue
    echo "@@alias $alias"
    su alice -c "ssh -G $alias" 2>/dev/null
  done < /fixture/aliases.txt
')"

rm -rf "$here/expected"
mkdir -p "$here/expected"
current=""
while IFS= read -r line; do
  case "$line" in
    "@@version "*) printf '%s\n' "${line#@@version }" > "$here/expected/OPENSSH_VERSION" ;;
    "@@alias "*) current="$here/expected/${line#@@alias }.txt"; : > "$current" ;;
    *) if [[ -n "$current" && "$line" =~ $keys ]]; then printf '%s\n' "$line" >> "$current"; fi ;;
  esac
done <<< "$raw"

echo "captured $(ls "$here/expected" | grep -c '\.txt$') aliases with $(cat "$here/expected/OPENSSH_VERSION")"
