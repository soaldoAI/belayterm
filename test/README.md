# belayterm tests

Phase 1 (the skeleton) is described first, as it was written. Phase 2 (SSH config, host keys,
connecting) has its own section: [Phase 2](#phase-2--ssh-config-host-keys-connecting).

## Running them

```bash
npm test             # vitest run — the whole suite, once
npm run test:watch   # vitest — re-runs on change
npm run typecheck    # tsc for both programs; ALSO checks the type-level assertions below
npm run lint         # eslint src test --ext .ts,.tsx
npm run test:integration   # real sshd in Docker; needs docker, ssh-keygen and ssh-agent

npx vitest run test/main/security-posture.test.ts   # one file
npx vitest run --reporter=verbose                   # every test name
```

`npm test` and `npm run typecheck` check different things and you need both. Seven assertions in
`test/fixtures/ipc-surface.ts` are *types* (`AssertApiKeysMatch` and friends): if `BelaytermApi`,
`AppInfo`, `MainEvent` or the signature of `window.resolveClose` in `src/shared/ipc.ts` stops
matching the lists this suite expects, `tsc` fails and vitest does not. CI runs both.

## Layout

```
test/
  fixtures/        data, no logic: the IPC surface, the external-URL and close-resolution policies
  helpers/         source scanners, the electron module stand-in, the main-module loader
    source.test.ts the scanners have their own tests — see "Why the helpers are tested"
  shared/          the IPC contract, both directions
  main/            ipc-surface · security-posture · external-url · ipc-validation ·
                   close-guard · menu-safeguards · ssh-config · known-hosts · ssh-route ·
                   connection-manager · hosts-ipc · ssh-transport-posture · tmux
  renderer/        hosts — the sidebar and the host-key alert, in jsdom
  integration/     *.itest.ts — not collected by `npm test`; see Phase 2
  lint/            proof that the architectural lint rules actually fire
  repo-hygiene.test.ts
```

## What is tested, and why that

Phase 1 is a skeleton: a window, menus, an About box, a CSP and a packaging pipeline. There is
no SSH and no tmux (`docs/PHASE1-OWNERSHIP.md`: "Phase 1 deliberately contains no SSH and no
tmux code"). So the suite covers the three things that do exist and do matter.

**1. The IPC contract** (`test/shared/ipc-contract.test.ts`). `src/shared/ipc.ts` is depended on
by all three workstreams. The tests pin both channel lists, the naming conventions, that the
module exports nothing at runtime but `IPC_CHANNELS` and `MAIN_EVENTS`, that the two directions
share no name (a collision would make the renderer receive its own sends), and that `shared/`
imports from neither `main/` nor `renderer/` nor `electron`.

The expected channel list is written out by hand in `test/fixtures/ipc-surface.ts` rather than
snapshotted. Adding a channel in Phase 2 *should* fail this test: the point is that somebody
looks at the handler and its input validation, not that they press `-u`.

**2. The security posture** (`test/main/security-posture.test.ts`). This and the close safeguard
below are the two highest-value things in the suite. `contextIsolation: true`, `nodeIntegration: false` and `sandbox: true` are
asserted from the source of every `BrowserWindow` the app creates, along with the absence of
`webSecurity: false`, `nodeIntegrationInWorker`, `webviewTag` and five other settings that
reopen the sandbox. The CSP is asserted by *calling the real policy builder* in `src/main/`
and checking the string it returns: no `unsafe-eval`, no remote origin, `default-src` present,
and — the invariant that actually gets violated in practice — nothing the development policy
relaxes (inline script for React Fast Refresh, a loopback HMR socket) reaching the production
policy.

These should fail loudly if someone later weakens them for convenience. That is their whole job.

**3. The close safeguard** — three files, because this is the one place in Phase 1 where a bug
costs the user work, and because each layer can be defeated without touching the others.

A menu accelerator is handled in the MAIN process and never reaches the renderer's keydown
handler, so File → Close with `role: 'close'` would close the window with the session still
attached: the detach-vs-kill dialog (DESIGN.md §4.3) would be present and bypassable by the most
ordinary keystroke there is. CLAUDE.md calls this "the single most likely way a user loses work
with this class of app".

- `menu-safeguards.test.ts` builds the **real menu template** for all three platforms and asserts
  the Close item has **no `role`**, is on `CmdOrCtrl+W`, has a click handler, and pushes
  `menu:closeRequest`; that **nothing anywhere** in the template carries `role: 'close'`; and —
  statically, over comment-stripped source — that the string never appears in `src/main` at all,
  for a close wired outside the template builder.
- `close-guard.test.ts` drives the real state machine with a `BrowserWindow` test double: the
  titlebar X is intercepted and asks instead of closing; `detach`/`kill` close; **`cancel` does
  not**; a resolved close is not intercepted twice; a cancelled one asks afresh; a crashed
  renderer cannot deadlock the window; an insistent second attempt gets through after 1 s; a
  double-tap within 1 s does not; and **nothing ever closes on a timer**, however long the user
  takes to decide — a timer cannot tell "no dialog appeared" from "the user is still reading it".
- `ipc-validation.test.ts` drives the **real `window:resolveClose` handler** end to end —
  handler → validation → close guard → `window.close()` — with `ipcMain` replaced by a recorder.
  `detach`, `kill` and `cancel` are accepted; 24 near-misses, wrong-case strings, wrong types and
  a `toString`-coercion object are refused loudly; so are the wrong argument count and a sender
  with no owning window.

**4. External-URL validation** (`test/main/external-url.test.ts`). The renderer can no longer ask
for a link to be opened at all (`app:openExternal` was removed in the 2026-12-22 security pass,
and a test pins that); the validator remains for the Help menu's fixed links, which hand a
string to the OS handler, so `http`/`https` are accepted and `file:`, `javascript:`, `data:`,
custom schemes, non-strings and embedded credentials are rejected — against the real validator,
not a mock. The validator is *discovered* in `src/main/**` by behaviour rather than imported by
path, so the test does not hard-code where the main workstream chose to put it; if nothing
implements the policy, the test fails and names what it looked for.

**5. The architectural lint rules** (`test/lint/eslint-config.test.ts`). `eslint.config.js`
claims to enforce "no `any` without a comment explaining why" and "nothing in `shared/` imports
from `main/` or `renderer/`". A typo in a glob would make either silently enforce nothing, with
lint still green. So ESLint is run through its Node API on injected source (never written to
disk) to prove each rule fires — and, equally important, does not fire on legitimate code.

### The preload's hand-written command list

The preload cannot value-import `MAIN_EVENTS`: a value import makes the file an ES module, `tsc`
then emits a bare `export {}`, and that is a syntax error in the classic script a sandboxed
preload is — the bridge would die silently, with only a console line to say so. So the list is
written out by hand, which means it can drift from the contract.

Main guards that at compile time with `satisfies readonly MainEvent[]` plus an
`Exclude<MainEvent, …>` assertion. **That guard was verified, not assumed**: deleting one entry
from the preload's list in a scratch copy makes `tsc -p tsconfig.main.json` fail with
`TS2344: Type 'false' does not satisfy the constraint 'true'` at the assertion. The suite also
carries a runtime backstop (`subscribes to exactly the MAIN_EVENTS list`) that compares the
preload's `menu:` literals to the contract, so drift fails `npm test` too, without waiting for a
typecheck — and a test asserts the compile-time guard itself has not been deleted.

### Why the helpers are tested

`test/helpers/source.ts` strips comments and extracts object literals so the posture assertions
can read `src/main/**`. A scanner that silently returned "nothing found" would turn every one of
those assertions into a no-op that passes. `test/helpers/source.test.ts` pins its sharp edges
(`//` inside a CSP string, braces inside string literals, method shorthand) against hand-written
samples — legitimate here, because the subject under test *is* string handling.

## Deliberately NOT covered in Phase 1

**No SSH behaviour.** There is no SSH code. Not a line.

**No tmux behaviour — no control-mode parsing, no `list-sessions` parsing, nothing.** There is
no tmux code either, and `CLAUDE.md` is explicit about how it must eventually be tested: "tmux
output parsing must be tested against real fixtures captured from a real tmux, not hand-written
strings", and "integration tests run against a real `tmux` in a container, not a mock. A mocked
multiplexer proves nothing." Writing tmux tests now would mean hand-written fixtures against
code that does not exist — the exact thing that rule forbids. Phases 3–5 bring the real
fixtures, captured from a real server, and a container-based integration suite.

**No host-key verification tests.** *(Superseded: host-key verification landed in Phase 2 and
is tested there, against a real `known_hosts` fixture and a real `sshd`.)*

**No end-to-end test that launches the app.** Driving a real Electron window (Playwright, WDIO)
is worth doing once there is something to drive. `DESIGN.md` §7 keeps a manual pre-release
checklist for the things automation cannot judge — 10,000-line scrollback smoothness, whether
⌘C does the right thing, surviving a host disappearing mid-session — and that checklist, not a
flaky UI driver, is what covers them in Phase 1.

**No detach-vs-kill *semantics*.** Phase 1 has no session, so `detach` and `kill` both simply
close; only the *route* exists. What is asserted is that the two answers are carried faithfully
and that `cancel` closes nothing. **Still owed:** Phase 2 turned out not to give the answers
different meanings — it connects to hosts but attaches nothing, so there is still nothing to
detach from or kill. The phase that attaches sessions (DESIGN.md §8, phases 4–5) owes this
suite a test that an unanswered question resolves as **detach, never kill**; close-guard.ts
names that constraint at `hasGoneUnanswered`.

**No assertion that the Session menu items are disabled.** They are, deliberately, in Phase 1
("a menu that offers what it cannot do is worse than one that doesn't"), and they still are
after Phase 2, which attaches nothing; a later phase flips them on. A test pinning `enabled: false` would have to be deleted rather than satisfied, which is a
test that exists to be removed.

**No behavioural test of IPC handler input validation beyond `window:resolveClose`.** `ipcMain.handle` needs a live Electron
process; a hand-rolled fake `IpcMainInvokeEvent` would be testing the fake. The structural
assertions (every channel registered, nothing unenumerated registered, every `openExternal` call
site going through the shared validator) are what can be checked honestly today. When Phase 2
adds handlers with real parsing in them, the parsers get unit tests — "unit tests for anything
that parses" (`CLAUDE.md`).

**No renderer component tests yet.** *(Superseded: `jsdom` is installed and
`test/renderer/hosts.test.ts` exists — see Phase 2. The Phase 1 dialogs and tab bar still have
no component tests.)*

**No coverage thresholds.** `@vitest/coverage-v8` is not installed, and a coverage percentage
over a skeleton measures how much skeleton there is, not how well it is tested.

**No packaging smoke test.** Nothing here runs `electron-builder`; it cannot usefully run in a
unit-test process. `.github/workflows/release.yml` builds the installers, and nobody has run it
yet (see below).

## Phase 2 — SSH config, host keys, connecting

Phase 2 reads `~/.ssh/config`, checks host keys against `known_hosts`, connects through the SSH
agent and shows the result in the sidebar. Everything here that parses is checked against a real
OpenSSH, not against what the author believes OpenSSH does — the author was wrong four times
while writing the config fixture, and the capture is what said so.

### The oracle fixtures

`test/fixtures/ssh-home/` is a small home directory: a `config` with `Include` (relative,
globbed, nested, and inside a `Host` block), `Match` (`host`, `originalhost`, `user`, `all`,
`final`, `exec`), a `ProxyJump` chain, wildcards and negation, duplicate `Host` blocks, comments
mid-block, quoting and `=` separators. `capture.sh` runs **`ssh -G <alias>`** for every name in
`aliases.txt` inside an `alpine:3.22` container as user `alice`, and writes one file per alias
to `expected/`. `test/main/ssh-config.test.ts` resolves the same aliases with our code and
compares field by field. `expected/OPENSSH_VERSION` records what produced them.

`test/fixtures/known-hosts/` works the same way with **`ssh-keygen -F`**: `capture.sh` generates
throwaway host keys, builds a `known_hosts` with hashed names, `[host]:port` entries, wildcards,
negation, `@revoked` and `@cert-authority` lines, and records which lines a real OpenSSH finds
for each name in `lookup-names.txt`. The host keys in `presented/` are public halves only; the
private halves never leave the container.

To change a fixture: edit the input, re-run its `capture.sh` (needs Docker), and commit the
regenerated `expected` output with it. Never edit `expected/` by hand — that turns the oracle
back into an opinion.

### What each file covers

- **`ssh-config.test.ts`** — the lexer, pattern matching, `Include` expansion and resolution,
  against the oracle (including `IdentitiesOnly`); plus the things `ssh -G` cannot show: that
  `Match exec` is never run and flags the host, that an unreadable or unsafe file
  becomes a reported problem rather than a crash, and that include depth and pattern matching
  are bounded.
- **`known-hosts.test.ts`** — lookups against the oracle, then the verdicts: trusted, unknown,
  **changed** (including a different key *type* for a known name), **revoked** (which wins over
  a trusting line for the same key).
- **`ssh-route.test.ts`** — turning a resolved host into a list of hops: jump chains, loops,
  the first hop honouring its own proxy, a `ProxyCommand` carried on the one hop it reaches and
  never routed around.
- **`connection-manager.test.ts`** — the state machine, with a fake connector: a stale attempt
  cannot overwrite a newer one, disconnect during connect, loss after connect.
- **`hosts-ipc.test.ts`** — the three `hosts:` handlers driven end to end. An id is accepted
  only if it is a string **and** names a host from the last listing, so the renderer can never
  make main dial an address of its choosing; the refusal does not echo the value back.
- **`ssh-transport-posture.test.ts`** — static assertions over the one file allowed to import
  `ssh2`: a `hostVerifier` is always supplied (the library accepts every key without one),
  agent forwarding and keyboard-interactive are off, auth is agent-only, no `privateKey`,
  `password` or `debug` option appears, and nothing in `src/main/ssh/` logs. Only
  `public-keys.ts` touches key paths, and it refuses anything not ending `.pub`; only
  `proxy-command.ts` starts a LOCAL process, and the config readers never do. A REMOTE
  command (phase 3) is run at exactly one `.exec(` call in the transport, typed to take a
  `RemoteCommand`, which only `src/main/tmux/commands.ts` can produce; no `.shell(` and no
  `pty` anywhere. It also loads the
  transport's `ssh2` imports under plain Node, because vitest tolerates CommonJS named imports
  that Node's ESM loader rejects.
- **`ssh-keys-and-proxy.test.ts`** — reading the `.pub` beside an IdentityFile (checked
  against real `ssh-keygen` output), offering the agent's keys in the order `ssh` would, and
  expanding ProxyCommand `%`-tokens, refusing unknown ones.
- **`renderer/hosts.test.ts`** — the sidebar renders what main sent; Return connects and is not
  a toggle; a host-key failure raises the alert, which has exactly one button and no way to
  proceed.

### The integration suite

`npm run test:integration` (`test/integration/ssh-connect.itest.ts`, its own vitest config and
its own CI job) starts real `sshd` containers and a real `ssh-agent` holding a key generated for
the run, then drives the real transport. It asserts, among others:

- a good host reaches `connected`, **and the server shows a session for `alice`** — so
  "connected" means authenticated, not "the socket opened";
- a **changed** host key blocks even with a valid agent key; so does an unknown key, a key on
  record under a different port only, and a revoked key that is also listed as trusted;
- through a `ProxyJump`, both hops are verified: an unknown destination behind a good jump
  host blocks, a changed jump-host key blocks and is reported as the hop;
- no agent, a missing agent socket, and a key the host rejects each fail with their own reason;
- nothing listening is `offline`, not `failed`; a cut connection becomes `offline`.
- with an agent holding three wrong keys before the right one and a server allowing two
  tries, the host fails with no IdentityFile and connects once one names the key; with the
  key absent from the agent the reason is `key-not-in-agent`;
- a ProxyCommand host connects through the command, a changed key behind it still blocks, a
  command that exits is `proxy-command-failed`, an unknown `%`-token runs nothing, an
  unknown host key starts no command, and disconnecting ends the command.

The test sshd runs with `PerSourcePenalties no`: OpenSSH 9.8+ refuses an address for 15 s or
more after a failed login, so a test that fails on purpose would break the ones after it.
Real servers do the same — a quick retry after a failure may be refused for a while.

It is skipped by `npm test` because it needs Docker. A unit test with a mocked SSH server would
have passed with the host-key check deleted; this does not.

### Not covered in Phase 2 (phase 3 is below)

- **The user's real agent, config and `known_hosts`.** Tests use generated keys and fixtures.
- **macOS and Windows.** Everything ran on Linux only. The Windows agent pipe
  (`\\.\pipe\openssh-ssh-agent`) and the config permission check on Windows are untested.
- **The window.** Covered since phase 3 by the UI test (below), which drives the real built
  app. The unit tests still run the sidebar in jsdom, which has no layout and no colour.
- **`known_hosts` features we do not implement** (`@cert-authority` host certificates,
  `HostKeyAlias`, `UserKnownHostsFile`, `CheckHostIP`): tested only to the extent that they
  fail closed.
- **Attach, terminal.** Phase 4. The detach-never-kill test above is still owed.

## Phase 3 — tmux sessions

### The fixtures

`test/fixtures/tmux/tmux-{3.1c,3.2a,3.4,3.5a}.txt` are recorded by `capture.sh` from real tmux
in Debian 11, Ubuntu 22.04, Ubuntu 24.04 and Alpine 3.22, using the exact format string the app
sends (a test fails if the two drift). Each holds `list-sessions` before any server exists,
`list-sessions` over sessions with awkward names (a space, `|`, a tab, non-ASCII, all digits),
a duplicate `new-session`, and the exit status of a missing command. Read through
`test/helpers/tmux-fixtures.ts`; no test writes tmux output by hand.

### What each file covers

- **`tmux.test.ts`** — parsing every captured version; "no server" is an empty list, not a
  failure; a duplicate is `session-exists`; exit 127 is `tmux-not-installed`; a single
  unreadable line rejects the whole list; the session-name rule, accepted and refused; the
  commands are one `sh -c '…'` with no quote, backslash, `!` or newline inside, look in the
  Homebrew locations without touching PATH, and exit 127 from a real `sh` when tmux is nowhere.
- **`hosts-ipc.test.ts`** — `sessions:list` and `sessions:create` through the real handlers:
  every rejected host id from phase 2 is refused for both, a hostile name (`x; rm -rf ~`,
  `$(id)`, a quote that would close the `sh -c` argument, `-t`, `other:0`, a newline) is
  refused with nothing run, and a host that is not connected is never contacted.
- **`renderer/hosts.test.ts`** — sessions are asked for when a host connects and dropped when
  it stops being connected; "0" appears only when tmux said so; the New session form explains
  a refused name before sending; picking a session does not pretend to attach.

### The integration suite

The same sshd container now has tmux. Against it: a host never connected is not contacted; no
server yet lists as empty; a session started from belayterm is visible to `tmux` inside the
container; a duplicate name is refused; **the session is still there after belayterm
disconnects, and is listed again on reconnect**; a session started inside the container shows
with its window count and a non-ASCII name intact; with the tmux binary moved away, both list
and create report `tmux-not-installed`.

### Checked against real hosts

`npm run check-host` now prints each connected host's session COUNT (never names). On three
real hosts it agreed with a plain `ssh … tmux ls`; on the macOS host plain `ssh` could not find
tmux at all, while the app found it in `/opt/homebrew/bin`.

### Not covered in Phase 3

- **Attach, windows, the terminal.** Phase 4. Picking a session shows the command to attach
  from a terminal.
- **A remote shell whose startup files print on a non-interactive command.** Reported as
  `unreadable-output`, tested with a synthetic prefix; no real host here does it.

## The UI test (`npm run test:e2e`)

Drives the **real built app** — `dist/`, the real preload, the real main process — the way a
user would, and takes a screenshot of every step into `test/e2e/out/` (ignored by git). Needs
Docker; run `npm run build` first.

- `run.mjs` starts two containers on a private network: an sshd with tmux (answering as
  `box.example.com`, `changed.example.com` and `unknown.example.com`) and a desktop container
  with Xvfb. The test key pair is generated in memory and handed to an `ssh-agent` there; it is
  never written to the repository.
- `desktop.sh` runs Electron **with its sandbox on**: `chrome-sandbox` is made setuid root, as
  the `.deb` installs it, and the container gets `SYS_ADMIN` for the namespaces. There is no
  `--no-sandbox` anywhere.
- `driver.mjs` speaks the DevTools protocol (Node 22's built-in WebSocket, no new dependency)
  to the page at `app://belayterm/`. Any console error in the window fails the run.
- `scenario.mjs` is the script: hosts listed in config order; ▶ connects and turns the host
  green with a count of 0; a bad session name is refused on screen; `dev` and `build` are
  created (button and menu); picking a session **attaches** — a real shell prompt in xterm,
  xterm's `<style>` elements carrying the page nonce, the background from the tokens, the
  bundled JetBrains Mono, typed `printf` evaluated by the remote shell and drawn in the theme's
  red, all sixteen ANSI colours, a 24-bit colour drawn exactly as sent; + opens a second tmux
  window as a second tab; Detach leaves no terminal and the session on the server;
  disconnect + reconnect finds the sessions still on the server; a **changed host key** raises
  the blocking alert whose only button is "OK — not connected"; a host never accepted with
  `ssh` says so; a closed port is "offline".

It is not in CI yet: it needs Docker with `SYS_ADMIN`, and the hosted runners' support for that
has not been tried.

## Agent status per window (DESIGN §5, phase 7a)

`test/fixtures/tmux/panes-tmux-{3.1c,3.2a,3.4,3.5a}.txt`, captured by `capture-panes.sh`
running **the app's own script** (a test checks the two are byte-identical) against a scenario
of an idle shell, a shell loop printing every second, a script waiting at `read`, programs that
exited 0 and 3 (kept by `remain-on-exit`), a split window, a screen drawn the way Claude Code
draws it (input line above a rule and a status bar) and a second session. They taught: a busy
shell loop and a script at `read` both report `bash`/`sh`, like an idle shell.

- `main/agent-status.test.ts`: the parser on every capture, the statuses as captured and as if
  two minutes passed, the classifier's rules case by case, the roll-up, and that no screen
  text reaches what is sent to the renderer.
- `main/hosts-ipc.test.ts`: listing runs the status script after `list-sessions`; statuses
  arrive; a failed status run still lists the sessions, with no hints.
- `main/awaiting-count.test.ts`: the app-icon badge count (phase 7b) — summed across hosts,
  reported only on change, and dropped with a host that disconnects, is lost, fails to list or
  leaves the config.
- `renderer/hosts.test.ts` / `renderer/attach.test.ts`: the sidebar and tab hints, the 15 s
  refresh (only connected hosts, nothing while hidden, no blanking while it waits).
- Integration: through real sshd to real tmux, an idle shell, a busy loop and a failed program
  come back as `idle-shell`, `running`, `failed`.

## Session journal (DESIGN §8, phase 7c)

`test/fixtures/tmux/journal-tmux-{3.1c,3.2a,3.4,3.5a}.txt`, captured by `capture-journal.sh`,
which sends real tmux the lines in `journal-commands.txt` (held equal to what
`control-commands.ts` builds). Scenario: a folder named with a space and a `%`, a session named
`my s/x`, two panes, the user's own hook on `after-new-window`; journal on, a window made from
outside belayterm, a sum worked out in each pane, journal off; then a run with the cap at one
block. They taught:

- GNU `head -c` buffers (files stayed empty) and BusyBox `head -c` kept the typed command but
  lost the output. Hence `cat` plus `ulimit -f`, and hence the fixture checks the ANSWER
  (`answer-100`), which the typed line `echo answer-$((100+0))` does not contain.
- tmux runs the pipe command through strftime (`%Y` becomes the year) and expands `#{q:…}`.
- A `"*"` nested inside a hook's quotes loses its quotes and becomes a glob: no quotes in the
  command at all, `set -f` instead.
- At the cap `cat` stops; tmux says the pane is not writing from its next output.

- `main/journal.test.ts`: the lines, the command's character rules, refusing non-ids, the
  status parser; per version: every line accepted, off → on (2 of 2) → off (0 of 3), the
  window made outside belayterm journalled, the output (not only the input) on disk, 0700/0600
  and the `.gitignore`, the user's hook running and still there after off, the cap.
- `main/tmux-control.test.ts`, "the session journal": on/off write exactly the expected lines,
  replayed with real replies; the state is read on attach and not re-announced when unchanged;
  nothing is written after the end.
- `main/attach-ipc.test.ts`: `attach:setJournal` takes only `true`/`false` and a live id.
- `renderer/attach.test.ts`: the switch is hidden until tmux has spoken, says off/on/"2 of 3"
  only as reported (a click claims nothing), and says where the journal goes.
- Integration: through real sshd to real tmux, the journal holds the shell's answer, is
  0700/0600, keeps growing after the detach, is reported on when reattached, and turning it off
  leaves no `pipe-pane` hook.

## Reconnect on wake (DESIGN §8, phase 7f)

- `main/connection-manager.test.ts`, "reconnecting by itself": a drop says `reconnecting`;
  retries on the 2/5/10/30/60 s schedule (fake clock); a retry that fails offline keeps
  trying, one refused by host key or login stops; gives up after 15 minutes; waking from sleep
  tries at once; Disconnect, Forget and a manual Connect cancel the schedule.
- `main/app-lifecycle.test.ts`, "waking from sleep": `powerMonitor` `resume` reaches the hosts.
- `renderer/attach.test.ts`, "a dropped connection": the message names the session and says it
  is reconnecting; the session is opened again exactly once when the host is back; a failed
  reopen is not retried; no reopen after Disconnect, after main gives up, or when the session
  is gone; and none before the host has been seen away (its state can arrive after the end).
- `renderer/hosts.test.ts`: the sidebar says "trying again by itself", offers Disconnect
  (stop trying) and still connects on Return (try now).
- Integration: a real sshd killed under a live connection gives `reconnecting`, a retry that
  fails, `reconnecting` again, never `connected`; Disconnect then leaves it idle.

## Phase 4 — attaching (control mode, tabs, xterm.js)

### The fixtures

`test/fixtures/tmux/control-tmux-{3.1c,3.2a,3.4,3.5a}.txt`, captured by
`capture-control.sh` running `control-scenario.sh` in debian:bullseye, ubuntu:22.04,
ubuntu:24.04 and alpine:3.22: the control-mode stream of a real attach (missing session, the
exact commands belayterm writes, output, a split window, new/rename/kill window, an unknown
command, detach by closing stdin, and a session killed by another client). They taught: 3.1c
never sends `%exit`; 3.2+ sends it even for a missing-session attach; output bytes ≥ 0x80 arrive
raw, so it is decoded as bytes.

### What each file covers

- `main/tmux-control.test.ts`: the parser on every capture; at its limits (1 MiB line, 10 000
  reply lines, notification look-alikes inside a reply); every command builder against the
  line real tmux was given; the attach command through real `sh` and `bash`; and the
  `Attachment` replayed against a stand-in that answers **only** with reply blocks real tmux
  sent for that command (an unrecorded command fails the test). Includes output before a
  pane's snapshot (withheld) being dropped, and every end reason.
- `main/attach-ipc.test.ts`: the real handlers and registry with a fake SSH channel fed the
  3.5a stream — every refusal (ids main did not hand out, foreign window ids, oversized input,
  bad sizes, argument counts, sub-frames) and the exact line each permitted call writes. The
  registry is also tested alone.
- `main/app-protocol.test.ts`, `main/response-headers.test.ts`: a nonce per page load, stamped
  only into a page carrying the placeholder and the exact production policy (fail closed), and
  `app://` responses' headers left as the handler made them.
- `main/security-posture.test.ts`: style attributes allowed, inline `<style>` never.
- `renderer/attach.test.ts`, `renderer/terminal.test.ts`: tabs follow tmux, detach/kill wiring,
  late and early events; the xterm theme read from the tokens with every ANSI colour ≥ 3:1
  against its background; the output feed's 4 MiB cap; the `createElement` nonce patch.

### The integration suite

Through real sshd to real tmux: the screen arrives, a typed `echo "$((6*7))"` comes back as
`42` (so the remote shell evaluated it), a window opened and killed is really there and gone
(`list-windows` in the container), detach leaves the session and no control client, a session
killed by someone else ends as `session-ended`, and Kill session ends it on the server.

Two older checks there could never fail — `has-session` through a helper that swallowed its
exit status — and now use the exit status.

### Found by the UI test, fixed

- Vite inlined the bundled fonts' smallest subsets as `data:` URLs, which `font-src 'self'`
  blocked. `assetsInlineLimit: 0`.
- xterm's DOM renderer colours 24-bit and contrast-lifted cells with `style="…"` attributes,
  which the CSP blocked silently (wrong colours, no failure but a console line).
  `style-src-attr 'unsafe-inline'`, reasoned in `src/main/csp.ts`.

### Verified by mutation

| Mutation | Caught by |
|---|---|
| window ids accept any string | 2 tests |
| keystrokes sent literally instead of `-H` hex | 7 tests |
| `attach:input` size cap removed | 1 test |
| nonce stamped into a page without the placeholder | 1 test |
| nonce stamped over a tampered policy | 1 test |
| `app://` response headers overwritten in production | 1 test |
| output forwarded for a pane before its snapshot | 4 tests |
| registry opens any session id | 5 tests |
| unknown attachment id reaches the attachment | 1 test |
| `style-src-attr` dropped | 1 test (and the UI test) |
| `'unsafe-inline'` added to production `style-src` | 1 test |
| the remote-shell parameter check loosened | **survives** — every caller's own check is stricter (`attachControlCommand` takes `^\$\d{1,9}$` only), so the layer is unreachable today; kept for the next template that takes a parameter |

## Renaming a tab (tmux window)

- `main/tmux-control.test.ts`: the builder's exact line; 14 names refused (quotes, `;`,
  newline, tab, `#{…}`, `$`, `~`, backslash, leading/trailing space, too long, non-ASCII); and
  the renderer's copy of the rule agrees with main's on every printable ASCII character alone,
  inside and at either end.
- `main/attach-ipc.test.ts`: the real handler writes exactly `rename-window -t @0 'web server'`;
  refuses bad names, non-strings, objects, wrong argument counts, pane ids and unknown
  attachments, writing nothing.
- `renderer/attach.test.ts`: double-click and F2 open the field; Enter sends a trimmed name;
  Escape, empty and unchanged send nothing; a bad name is explained; Backspace/Delete/arrows in
  the field never reach the tab list (removing that guard fails the test); the tab shows the
  new name only once tmux reports it.
- Integration: renamed through real sshd; tmux then has the name and `automatic-rename` 0.
- UI test: a real double-click, typing, Enter; the tab shows tmux's new name.
- Probed by hand in containers on 3.1c, 3.2a, 3.4 and 3.5a: `'web server-1.2_x'` and `'a;b'`
  are taken literally by every version.

## Keys like Terminal (macOS key loader)

- `main/key-loader.test.ts`: `ssh-add` replaced by a recorder. Nothing run when the agent
  already holds the key; the Keychain tried first, and no dialog for a key found there; then
  exactly `/usr/bin/ssh-add -- <the config's path>` with an environment of five named
  variables (none of belayterm's own); one dialog for a key two hosts share; option-like or
  relative paths refused; no dialog after the user gave up; never fails the connect. The
  askpass script passes the prompt to AppleScript as an argument, never as script text, runs
  `/usr/bin/osascript` by full path, writes nothing, and is packaged beside the asar.
- `main/ssh-transport-posture.test.ts`: local programs start in exactly two modules now, and
  the key loader can only run `/usr/bin/ssh-add`, through `execFile`, with no shell.
- Integration, against a REAL agent: an empty agent plus a named key → the loader is asked for
  exactly that path, finds it missing, and the host connects once it is loaded; a full agent →
  nothing to load; a load that fails (a cancelled dialog) → still `key-not-in-agent`.
  Mutations — the hook skipped, or "missing" always true — are caught (2 and 1 tests).
- Keys with no `.pub` (AWS `.pem`): `ssh-keygen -y -P '' -f <path>`, by full path, with two
  environment variables; only a valid public line is taken; a passphrase-protected key, other
  output or a bad path gives nothing. Integration: a `.pem`-style path with no `.pub` is
  derived, found missing, loaded, and connects; one the agent holds is not loaded again; one
  that cannot be derived is never loaded (no prompt on every connect). Removing the derivation
  fails 2 integration tests. `ssh-keygen -y -P ''` checked on OpenSSH 10.2 with real files: a
  plain key prints its line in milliseconds, a passphrase-protected one exits 255 at once.
- Not testable here: the real `osascript` dialog and `--apple-load-keychain` exist only on
  macOS, so they still need checking by hand on a Mac.

## The sidebar never moves the whole window

Seen on macOS: scrolling a long host list moved the entire app up, hiding the header and
showing the window's background at the bottom. Visually-hidden labels (`position: absolute`)
low in the list escaped the app's clipping and made the page taller than the window (376px
at 300). Fixed with `overflow: hidden` on the document, `position: relative` on the app, and
a row of its own for each sidebar part (the "+" note had taken the list's stretchy row,
squeezing the list to 8px). The UI test checks it at 300px high; it failed on the old layout.

## Settings

- `hosts-ipc.test.ts`: `settings:setAppearance` takes `dark`, `light` or `system` and refuses
  other words, other cases, padding, numbers, objects that stringify to `dark`, arrays, the
  wrong argument count and a sub-frame — leaving the appearance unchanged. The host list
  carries user, port, jump hosts, a ProxyCommand flag and key file NAMES.
- `renderer/settings.test.ts`: opens from the sidebar and from Preferences…; one row per host
  in main's order with the details above; the switch shows main's value, sends one word, and
  follows a change made from View → Appearance.
- UI test: the table in the real window, and Light / Dark actually changing the page.

| Mutation | Caught by |
|---|---|
| `setAppearance` accepts any string | 4 tests |
| route ignores jump hosts | 1 test |
| a View → Appearance change not re-read | 1 test |
| key paths sent instead of names | 1 test |

## Security pass, 2026-12-22

An independent review of the whole app found ten issues; each fix has a test:

| Fix | Test |
|---|---|
| Electron 33 (end of life, 46 advisories) → 45 | `npm audit` shows none for Electron; CI now **fails** on any |
| A dev-server URL in the environment could retarget the packaged app | `env.test.ts`: ignored when packaged; only `http` loopback accepted |
| The page was loaded from `file://`, where CSP `'self'` means any file | `app-protocol.test.ts`: traversal in every spelling, other hosts, unknown types, CSP header |
| IPC accepted calls from sub-frames and other origins | `hosts-ipc.test.ts` "which page may ask" |
| The page could ask main to open any https link | `external-url.test.ts`: the channel no longer exists |
| A `Match exec` host connected with settings `ssh` might override | `ssh-route.test.ts`: refused, with its own reason |
| `HostKeyAlias` / non-default known-hosts files checked in the wrong place | `ssh-route.test.ts`: refused; spelling a default is fine |
| Server-chosen session names: invisible characters, unbounded length and count | `tmux.test.ts` |
| A huge `known_hosts` read whole | `known-hosts.test.ts`: skipped over 8 MiB |
| Packaging: run-as-Node, `NODE_OPTIONS`, `--inspect`, source maps, second instance | fuses read back from a built binary with `@electron/fuses read`; no `.map` in the asar |

Each fix was then broken on purpose, one at a time, and the unit suite run:

| Mutation | Caught by |
|---|---|
| IPC accepted from a sub-frame | 2 tests |
| IPC accepted from any origin | 5 tests |
| `Match exec` host not refused | 3 tests |
| `HostKeyAlias` / known-hosts file not refused | 5 tests |
| any known-hosts path counted as a default | 3 tests |
| `app://` containment check removed | 4 tests |
| `app://` containment without the trailing separator (sibling folder) | 3 tests |
| `app://` answers any host | 3 tests |
| `app://` serves any file type | 2 tests |
| `app://` response without the CSP header | 2 tests |
| dev server accepted from any host | 4 tests |
| dev mode honoured in a packaged app | 2 tests |
| invisible characters kept in session names | 7 tests |
| no cap on the number of sessions | 2 tests |
| no cap on known_hosts size | 2 tests |

Not fixed, and why: the remaining `npm audit` advisories are all inside electron-builder's
packaging chain (`tar`, `plist`, `minimatch`, `semver`); the latest electron-builder still
pins them. They run only when the author packages the app, on the app's own files. Forcing new
majors into electron-builder would risk a broken macOS build that cannot be checked here.

## Verified by mutation, not by passing

A green suite proves nothing about whether the assertions bite. Each of the load-bearing ones was
checked by breaking the implementation in a throwaway copy of the repository and confirming the
failure, then deleting the copy:

| Mutation | Caught by |
|---|---|
| `sandbox: false` | 2 tests |
| `contextIsolation: false` | 2 tests |
| `'unsafe-eval'` added to the CSP | 1 test |
| `file:`/`javascript:` added to the URL allowlist | 1 test |
| preload spreads raw `ipcRenderer` into the bridge | 4 tests |
| a registered channel renamed | 2 tests |
| **`role: 'close'` restored on File → Close** | **5 tests** |
| an entry dropped from the preload's command list | 1 test, plus `tsc` (TS2344) |
| `isCloseResolution` widened to any string | 13 tests |
| `event.preventDefault()` removed from the close guard | 4 tests |
| `cancel` made to close the window | 3 tests, across two files |

Phase 2, same method (one text replacement applied to the working tree, the suite run, the
replacement reverted):

| Mutation | Caught by |
|---|---|
| 11 parser mutations | `ssh-config.test.ts`, each |
| 21 mutations across IPC validation, the push payload, the preload argument, known-hosts verdicts, routing, the manager and the posture scan | unit suite, each |
| 10 renderer mutations | `renderer/hosts.test.ts`, each |
| `hostVerifier` always returns true | 4 integration tests |
| verifier **and** the ready-time verdict check both removed | 4 integration tests |
| connects to the wrong port | 9 integration tests |
| tunnels to the wrong port on a jump | 2 integration tests |
| a lost connection not reported | 1 integration test |
| disconnect leaves the server-side session | 1 integration test |
| agent keys offered in the agent's order, ignoring IdentityFile | 2 integration tests |
| a ProxyCommand that exits reported as a lost connection | 1 integration test |
| `key-not-in-agent` never reported | 1 integration test |
| the private key path read instead of `.pub` | 3 tests |
| ProxyCommand not killed on disconnect | **survives** — see below |

Two results worth knowing rather than hiding:

- **One parser mutation survived** ("do not restore the active flag after an Include"). The
  line was dead — the flag is passed by value — so the line was deleted, not the mutation
  excused.
- **Two transport mutations survive on their own.** Host-key refusal has two layers: a
  pre-flight check that there is anything on record, and the verifier itself, with a third
  check of the verdict once the connection is ready. Removing one layer alone changes nothing
  observable, because the next catches it. Removing them together is caught (rows above). That
  redundancy is deliberate, but it means no single test proves each layer independently.
- **Not killing a ProxyCommand on disconnect survives.** Ending the SSH client closes the
  command's stdin, which ends the test relay (and `aws ssm`) on its own; the kill is a backstop
  for a command that ignores that, and no test command does.

Phase 3, same method:

| Mutation | Caught by |
|---|---|
| `-u` dropped from `list-sessions` | 1 test (and the non-ASCII integration test) |
| "no server running" treated as a failure | 4 tests |
| session-name rule opened to anything | 59 tests |
| `sessions:create` handler skips the name check | 40 tests |
| a `\|` in a name splits it | 4 tests |
| sessions kept after a host disconnects | 1 test |
| picking a session also "attaches" it | 1 test |
| `listSessions` skips its own known-host check | **survives** — equivalent: the handler checks first, and an unlisted id never has a connection |

If you add an assertion here that matters, break the thing it guards and watch it fail before you
believe it.

## The honesty rule

A test that passes when the feature is missing is worse than no test. Several tests here read
`src/main/**` or `src/renderer/**`, and while those are being written **they fail, by design**,
with a message that says so — for example "src/main/ is empty or missing — the main workstream
has not landed its files yet". None of them skip, and none of them pass vacuously: every
assertion compares against a non-empty expectation, so an empty `src/` cannot satisfy it.

If something cannot be tested meaningfully yet, it belongs in the section above, not in a test
that pretends.

## Fixture rules

No real hostnames, IPs or usernames, from anyone's fleet (`CLAUDE.md`, Code conventions). Use
`example.com`, `10.0.0.x` and `alice`. `test/repo-hygiene.test.ts` enforces this: it extracts
every URL host from `test/**` and fails on anything that is not `example.{com,org,net}`, a
`.invalid` name, loopback, or `10.0.0.x`. It also scans for private-key headers and for focused
(`.only`) tests.

## What has not been verified

**The GitHub Actions workflows have never run.** They were written offline and checked three
ways: the YAML parses, every command in them (`npm run typecheck`, `npm run lint`, `npm test`,
`npm audit --omit=dev --audit-level=high`, the `jq` summary, the `gh release create` invocation
with a stubbed `gh`) was executed locally, and the electron-builder targets were read out of
`package.json` rather than restated. The first push is still their first real run, and
cross-platform runner behaviour — Windows path separators in the Electron cache, `.deb`
maintainer metadata, macOS cross-architecture builds — is unproven until then.

**The `integration` CI job has never run either.** `npm run test:integration` passes locally;
whether GitHub's runner has the Docker networking the suite expects is unproven.

**The UI test runs on Linux only.** `npm run test:e2e` opens the real app in a container on a
virtual display; the macOS and Windows windows have been checked by hand, not by a test.

**Code signing is not configured**, deliberately. `release.yml` references no secret but the
`GITHUB_TOKEN` Actions provides. The TODO(signing) blocks say exactly where the identities go;
adding them is the repository owner's decision.
