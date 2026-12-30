# belayterm — working agreement

A cross-platform desktop GUI for connecting to remote hosts and working in their tmux
sessions. Electron + TypeScript. MIT. Intended to be open-sourced.

**Read `docs/DESIGN.md` before writing code.** It holds the feature set, the wireframes and
the security model. If a change contradicts the design doc, update the doc in the same commit
or say why you didn't.

---

## Why this project exists

On 2026-12-21 we surveyed every native desktop tmux GUI we could find. The category is empty:
`tmux-deck`, `imux`, `TMacs`, `relay`, `tmux-opener` and `swiftmux` were all **zero- or
one-star repos created within the previous few months**, and `mac-tmux-kit` (78 stars, the
most-starred) is **archived**. The only mature option is iTerm2's built-in tmux control mode,
which is macOS-only and bound to one tmux server at a time.

So: a maintained, auditable, cross-platform client that browses and attaches tmux sessions
across several SSH hosts does not currently exist. That is the gap.

## Non-goals

- Not a replacement for tmux. tmux stays on the server and owns persistence.
- Not a replacement for iTerm2/Windows Terminal as a daily local terminal.
- Not a credential manager. We read the user's existing `~/.ssh/config` and keys; we do not
  invent our own vault or sync anything to a cloud. (One stated exception, DESIGN §6: "Send a
  secret" hands a copied key to a project's `.env` on the user's server, and keeps nothing.)
- Not a collaboration tool. One user, their own hosts. (That is what `sshx` is for.)

---

## Security rules — these are not negotiable

This app holds SSH access to whatever the user puts in it. Treat that as the product's primary
risk, not an afterthought.

1. **Never write a private key, passphrase or password to disk, to a log, or to telemetry.**
   There is no telemetry.
2. **Prefer the system SSH agent.** Read `~/.ssh/config` and use `ssh-agent`. Only read key
   files directly when the user explicitly points at one.
3. **Renderer gets no Node and no filesystem.** `contextIsolation: true`, `nodeIntegration:
   false`, `sandbox: true`. All privileged work happens in the main process behind a narrow,
   explicitly-enumerated IPC surface. Every IPC handler validates its input.
4. **No remote code.** No CDN script tags, no auto-updating from anywhere but signed releases.
5. **Host key verification is on by default** and a changed host key is a loud, blocking error —
   never a silent accept. (A real changed host key was found in the author's own fleet while
   designing this.)
6. **Dependencies are a liability.** Justify every new one in the PR. Prefer the standard
   library. Run `npm audit` in CI.

## Code conventions

- TypeScript strict mode. No `any` without a comment explaining why.
- Main process: `src/main/`. Renderer: `src/renderer/`. Types shared across the IPC boundary:
  `src/shared/`. Nothing in `shared/` may import from `main/` or `renderer/`.
- No secrets, hostnames, IPs or usernames from the author's own fleet in committed code,
  fixtures or tests. Use `example.com`, `10.0.0.x`, `alice`.
- Commits: imperative mood, explain *why* in the body. Reference the design doc section.
- Comments explain **why**, never what. If a workaround exists, name the bug it works around.

## Testing

- Unit tests for anything that parses: `~/.ssh/config`, tmux output, control-mode protocol.
  These are the places bugs hide.
- **tmux output parsing must be tested against real fixtures captured from a real tmux**, not
  hand-written strings. tmux's format output has sharp edges.
- Integration tests run against a real `tmux` in a container, not a mock. A mocked multiplexer
  proves nothing.
- Every bug fixed gets a regression test naming the symptom.

## Things already learned the hard way (do not rediscover)

- **macOS ships `openrsync`, not GNU rsync** — irrelevant here, but the lesson generalises:
  verify the tool actually present rather than the one you expect.
- **tmux control mode (`-CC`) is incompatible with `aggressive-resize`.** iTerm2 refuses to
  start the integration if it is set. If we offer resize options, exclude that one.
- **In control mode, closing a tab kills the remote tmux window.** Any close affordance in our
  UI must distinguish *detach* from *kill*, and default to detach. This is the single most
  likely way a user loses work with this class of app.
- **A small client attached alongside a large one shrinks the shared window.** The per-client
  fix is `attach -f ignore-size`; offer it rather than the global `aggressive-resize`.
- **`pkill -f <pattern>` matches the caller's own command line.** Cost three self-inflicted
  disconnections during this project's prelude. Anchor patterns; prefer PIDs.
- **tmux sessions do not survive a server reboot.** If we offer "restore", it means recreating
  layout from a saved spec, not resurrecting processes. Be honest about that in the UI.
