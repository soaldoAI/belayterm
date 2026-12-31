# belayterm — design

**Status:** draft for review · **Date:** 2026-12-21 · **Licence:** MIT

A desktop app for connecting to remote hosts and working in their tmux sessions.
**macOS, Windows and Linux.** One window, several hosts, many sessions — and it tells you
which of them have an AI coding agent waiting on you.

*Belay*: the climbing term for holding the rope so the climber cannot fall. The server holds
your work; this is how you reach it.

---

## 1. The problem

tmux already solves persistence: shells and running processes survive your laptop shutting
down. What is missing is a decent way to *see and reach* them.

Today you either:

- memorise `ssh host -t 'tmux attach -t name'` per host, or
- use iTerm2's tmux integration — excellent, but **macOS only** and bound to **one tmux server
  at a time**, or
- run a TUI session picker *on each server separately*.

None of these shows you "here is every tmux session I have, across every host, pick one".

### Why nothing already does this

Surveyed 2026-12-21. Every dedicated desktop tmux GUI found was either brand new with no
users, or archived:

| Project | Stars | Created | State |
|---|---:|---|---|
| `viewtools-app/tmux-deck` | 0 | Dec 2026 | days old |
| `InventoWise/imux` | 0 | Dec 2026 | days old |
| `t0mrg/TMacs` | 1 | Nov 2026 | weeks old |
| `iddogino/relay` | 0 | Aug 2026 | stale |
| `SecureCMD/tmux-opener` | 0 | Oct 2026 | one commit |
| `semantic-craft/mac-tmux-kit` | 78 | Jun 2026 | **archived** |

The concept keeps being attempted and abandoned. The opportunity is to actually maintain one.

---

## 2. Non-goals

- Replacing tmux, or persistence invented in the client.
- A credential vault, or any cloud sync. One stated exception (RTM F-92): **Send a secret** hands a
  key the user copied over to a project's `.env` on their own server. It is a hand-over, not a store (§6).
- Terminal sharing / collaboration.
- Being anyone's primary *local* terminal.

---

## 3. Architecture

```
┌─────────────────────── Electron main (Node, privileged) ───────────────────────┐
│                                                                                │
│   ssh-config parser ──► host list                                              │
│   ssh2 client  ──────► per-host connection pool                                │
│   tmux adapter ──────► list-sessions / list-windows / attach (control mode)     │
│   keychain/agent ────► never stores secrets itself                             │
│                                                                                │
└───────────────────────────────┬────────────────────────────────────────────────┘
                                │  narrow, enumerated IPC (contextBridge)
                                │  every handler validates input
┌───────────────────────────────┴────────────────────────────────────────────────┐
│                        Renderer (sandboxed, no Node, no fs)                     │
│   React UI · xterm.js terminals · zero direct access to keys or sockets         │
└────────────────────────────────────────────────────────────────────────────────┘
```

**Why the terminal lives in the renderer but the transport does not:** xterm.js only needs a
byte stream. Keys, sockets and the filesystem stay in main. A renderer compromise then yields
a view of the session, not the keys to the fleet.

### Talking to tmux

Two mechanisms, deliberately:

- **Discovery** — plain commands over SSH, cheap and stateless:
  `tmux -u list-sessions -F '#{session_id}|#{session_windows}|#{session_attached}|#{session_created}|#{session_activity}|#{session_name}'`.
  Run when a host connects, when the window regains focus and on "Refresh sessions", and
  parsed into typed structs. Three things the first sketch here (`\t` between fields) got
  wrong, found by capturing real tmux 3.1c–3.5a (`test/fixtures/tmux`):
  - every version prints a **tab** in `-F` output as `_`, so the separator is `|`, and the
    name goes last because it may contain `|` itself;
  - without `-u`, a server whose SSH session has no UTF-8 locale prints `_` for every
    non-ASCII byte of a name;
  - an SSH command runs in a non-interactive shell, which on macOS has no Homebrew on PATH,
    so `tmux` is looked for in `/opt/homebrew/bin` and `/usr/local/bin` too — without
    changing PATH. (Verified against a real macOS host, where a plain `ssh <host> tmux ls` is "command not found".)

  Each command is a fixed template in `src/main/tmux/commands.ts`, handed to the remote
  login shell as `sh -c '<script>'` so bash, zsh, fish and tcsh all pass it to `sh`
  unchanged. The only variable part is a **new session's name**, which main holds to
  `[A-Za-z0-9_-]`, 1–64 characters, before it is used. A folder to start a session in (0.1.11)
  is never part of the command: it goes on stdin, as a pasted picture's bytes do. Sessions are addressed by tmux's
  `$id`, never by name: tmux escapes odd names, so a printed name is display text.
- **Attachment** — **tmux control mode**. The server then emits a structured protocol
  describing windows and output, which we map onto native tabs. This is the same mechanism
  iTerm2 uses, and the reason it feels native rather than like a screen-scrape. As built
  (phase 4), checked against real tmux 3.1c, 3.2a, 3.4 and 3.5a
  (`test/fixtures/tmux/control-tmux-*.txt`):
  - `tmux -u -C attach-session -t "$1"` over an SSH exec channel **with no pty** — single
    `-C`, since nothing on our side is a terminal for tmux to switch modes on. The session
    `$id` travels as a positional parameter outside the `sh -c` script, so `$` reaches tmux
    intact; it is checked against `^\$\d{1,9}$` in the IPC handler, the registry and the
    command builder.
  - **Starting and naming sessions (0.1.7).** "+ New session" starts one at once with the
    first free `session-N` and opens it — naming first is in the host's menu ("New session
    with a name…"). A session is renamed from its name in the header, or from its row's
    right-click menu (or F2): `rename-session -t "$1" <name>` over the connection already
    open, the `$id` again a positional parameter and the name held to `parseSessionName`, as
    for `new-session`. tmux refuses a name another session has (`duplicate session`), and the
    field stays open with that reason.
  - **Renaming a tab** (double-click, right-click, or F2) renames the tmux window — `rename-window -t @N
    '<name>'`, which also stops tmux auto-renaming it after the running program. Names are
    letters, digits, spaces, `. _ -`, up to 64, no space at either end; single-quoted, tmux
    3.1c–3.5a take them literally (even `a;b`, checked). The tab changes when tmux reports the
    rename, so it always shows what tmux has.
  - Everything belayterm writes to tmux comes from the builders in
    `src/main/tmux/control-commands.ts`, taking only ids tmux itself reported. **Keystrokes
    are sent as `send-keys -H` hex**, so no typed byte can become tmux syntax.
  - A new tab starts from `capture-pane -p -e -S -2000` plus the cursor position: up to 2,000
    lines of the pane's history, then its screen. So it is never blank, and what ran before
    it was opened can be scrolled back to with the wheel (0.1.7; before that, only the last
    screen came, and a reopened session had nothing to scroll to). tmux prints every screen
    row, blanks included, so the screen is always the last pane_height lines (3.1c–3.5a,
    fixtures). `%output` for a pane is forwarded only after that snapshot, which already
    contains it. The snapshot uses `capture-pane -J`, so a line tmux wrapped arrives whole and
    the terminal wraps it again as one line: before, a long URL copied from a reopened tab came
    out in pieces (issue #40). Trailing blanks `-J` keeps (3.1c and 3.2a pad with them) are
    dropped.
  - Copy and paste are xterm.js's own: a mouse selection is copied by Edit → Copy (⌘C), and
    Edit → Paste (⌘V) types the clipboard into the pane, bracketed when the program asked
    for it. The page never reads the clipboard by itself. Both are checked in the e2e run.
    On Windows and Linux, right-click works as in Windows Terminal (issue #40): with a
    selection it copies, without one it asks main for Edit → Paste (`window:paste`, no
    arguments), so the paste goes through the same paste event and check. macOS keeps ⌘C/⌘V.
    Plain Ctrl+C and Ctrl+V work there too (RTM F-22h, request #8), as in Windows Terminal:
    Ctrl+C copies only while text is selected, then clears the selection, and reaches the
    program otherwise; Ctrl+V pastes through the same check. Ctrl+Shift+C/V still work. In a
    program that takes the mouse (full-screen Claude Code), Shift+drag selects; on macOS
    Option+drag, which xterm.js allows only with `macOptionClickForcesSelection`. That
    selection stays until it is copied, or the user clicks or types: xterm.js clears it on any
    report to the program, so while text is selected, plain mouse movement and the copying
    right-click are kept from the program (request #11).
  - A split window shows its **active pane** and says so; switching panes is the user's tmux
    prefix. Drawing tmux's layout natively is deferred.
  - **tmux 3.1c never sends `%exit`**, not even when its session is killed. On every
    `%sessions-changed` main asks `list-sessions` again over the same connection and ends the
    attachment if its session is gone. 3.2+ also sends `%exit`.
  - The renderer holds an opaque random `attachId`, never a pane id, host address or command.
  - The terminal is xterm.js 6 with its DOM renderer: no WebGL, no workers. Its colours come
    from the design tokens (`--bt-term-*`, Tokyo Night / Tokyo Night Day, `minimumContrastRatio`
    4.5); the font is JetBrains Mono, bundled. The UI font is Inter, bundled. Both are OFL;
    licences in `public/licenses/`.

#### One session, two windows (RTM F-29, 2026-12-30)

tmux gives a window one size, whoever looks at it. Its default (`window-size latest`) is the
client that used it last, so opening a session on a laptop squashed it on the big screen where
it was already open. belayterm now gives way by itself: nobody has to know a tmux option.

- On attach, and whenever clients come and go, it asks tmux who else is on the session before
  it sends any size. If another counted client is wider (or as wide and taller), this one sets
  tmux's `ignore-size` flag **on itself** and then sends its size. The order is strict, so of two
  belayterms at most one gives way.
- The terminal then shows the session at its real size, scrolls, keeps the cursor in view while
  typing, and says why. **Fit to this window** takes the size on purpose; it says that it makes
  the other window smaller, and holds until somebody makes the session bigger again.
- When the bigger client leaves, the flag comes off and the session takes this window's size.
- Nothing is set on the server, the session or a window: no `aggressive-resize`, no
  `window-size`. The flag belongs to our own client and goes when it does.

What real tmux does, recorded by `test/fixtures/tmux/capture-sizes.sh`:

| | 3.1c | 3.2a – 3.5a |
|---|---|---|
| Small client sends its size to a 200x50 session | shrinks it to 80x24 | the same |
| `ignore-size` | unknown; an error | keeps 200x50 |
| A control client that has sent no size | not counted | not counted |
| A bigger client leaves | nothing is sent | `%client-detached` |
| Every client left has the flag | – | they count as if none had it |

What follows from it:

- On 3.1c belayterm sends no size at all while a bigger client is there, and asks again every
  10 seconds, only for that long.
- The flag is ignored only while some client without it is on the *server*, in any session. So it
  is always taken off when nobody bigger is left, rather than trusting tmux to stop heeding it.
- Setting the flag resizes nothing; the next size does. On 3.2a a window opened by a flagged
  client starts at that client's size, so the size is sent again after a new window.
- Known limit, 3.1c only: once a small window was fitted, resizing the bigger one does not
  reliably take the size back. Detaching the small one does.

Control mode is the harder path and the one that makes the product worth building. A naive
client that just pipes `tmux attach` into xterm.js cannot offer tabs, previews or layout.

---

## 4. Wireframes

### 4.1 Main window

```
┌──────────────────────────────────────────────────────────────────────────────────┐
│  belayterm                                                           ─  □  ✕     │
├────────────────────┬─────────────────────────────────────────────────────────────┤
│  HOSTS         [+] │  box · dev                      [journal] [detach] [kill]   │
│                    ├──────┬──────┬──────────────┬───────────────────────────────┤
│ ● box          3   │ edit │ logs │ build        │  +                            │
│   ├ dev        3   ├──────┴──────┴──────────────┴───────────────────────────────┤
│   └ agent      1   │ alice@box:~/src$ ls                                         │
│                    │ api  web  docs                                              │
│ ○ staging      —   │ alice@box:~/src$ █                                          │
│ ○ web          —   │                                                             │
│ ● gpu          1   │                                                             │
│   └ main       1   │                                                             │
│                    │                                                             │
│ ○ bastion      —   │                                                             │
│                    │                                                             │
├────────────────────┤                                                             │
│ ● online ○ offline │                                                             │
└────────────────────┴─────────────────────────────────────────────────────────────┘
   sidebar: hosts and      main: native tabs, one per tmux window in the attached
   their tmux sessions     session. Terminal is xterm.js.
```

The left column is the thing that does not exist elsewhere: **sessions from several hosts in
one list.** Offline hosts stay visible and greyed rather than disappearing, so the list is
stable to navigate.

The wireframe's two-state legend was a sketch. A host is in one of five states, each with its
own glyph *and* word so that colour is never the only signal:

| State | Meaning |
|---|---|
| idle | In the config, never asked to connect. Nothing is contacted until the user asks. |
| connecting | An attempt is in flight |
| connected | Authenticated, host key trusted |
| failed | We reached a decision and it was no: host key, agent, auth, unsupported proxy |
| offline | We could not reach it: name not found, refused, unreachable, timed out, lost |

`failed` and `offline` carry a reason from a fixed list (`HostStateReason` in
`src/shared/ipc.ts`). The renderer turns the code into words; no error text from the network
or from a library crosses the IPC boundary, because that text can contain a hostname.

**Sessions by project folder (0.1.9, RTM F-27).** Each session is listed under the folder it
was started in: host, then folder, then sessions. The folder is tmux's `session_path`. tmux
3.1c always prints that empty, so there it is the folder of the session's current pane. Both
are asked for in the same call as the session list. A home folder is shown as `~`, so the
remote username stays off screen. The row shows the folder's last part (`belayterm`) and its
tooltip the whole path. Since 0.1.11 (owner 2026-12-26) the folder level is always shown, even for
one folder, so the tree reads the same on every host; it stays flat only when tmux named no
folder at all. Sessions tmux gave no usable folder for (one with a newline in its path, say) go
under **Other**, last.

**A new session in a folder (0.1.11, owner 2026-12-26).** Each folder row has a **+** that starts
a session in that folder at once and opens it, as the host's **+ New session** does in the home
folder. **New session with a name…** has a **Folder** box, offering the host's known folders and
taking any `~`, `~/…` or absolute path. The folder crosses IPC as a third argument to
`sessions:create`. Main checks it (`parseSessionFolder`: that shape, ≤ 1024, no control
character, no U+FFFD, no line separator) and sends it to the host on **stdin**, never inside the
command. The fixed script reads one line, expands a leading `~`, enters it with `cd`, and runs
`new-session` there. It does not use `new-session -c`, because tmux expands formats in `-c`, and
`#(…)` in a folder's name would run as a command. A folder that is not there gives
`no-such-folder`, and nothing is started.

**Folder boxes search the server (owner 2026-12-31).** The Folder box of New session, Agent tasks
and Send a secret is one component (`FolderBox`). Folders with sessions come first. A typed path
drops down what is in it, and Tab completes it as a shell does; any other text of two letters or
more is looked for by name, up to four levels below home, not inside hidden folders or
`node_modules`. Free text always works. The page sends `folders:find` a host id and the text; main
works out where to look (`folder-search.ts`) and runs one of three fixed `find` scripts over the
existing connection. Folder and pattern go on **stdin**. It reads names and changes nothing, stops
at 200, gives the page at most 50, and a name with a line break or a control character is left
out. Main keeps and logs none of it.

**Folder groups of the user's own (0.1.22, RTM F-27c, F-27d).** A session can be moved to another
group by dragging it onto a folder row, or with right-click → **Move to folder group…** (the
host's groups, **Where it started**, or another folder). Right-click a host → **New folder
group…** adds a group that may hold no session yet; an empty group the user made can be removed
from its own right-click menu, and its moved sessions go back to where they started. tmux cannot
change where a session started and nothing about grouping is worth a command on the host, so
**nothing reaches the server**: this is a layout kept on this computer, in `preferences.json`
under `folderLayouts`, per host id: `{ moved: { <session name>: <folder> }, extra: [<folder>] }`.
Keyed by session **name**, because tmux reuses `$N` ids after a restart; a renamed session keeps
its group. Both dialogs say the session itself is untouched, and a moved session's tooltip says
where tmux says it started. The page reads it with `folders:get` and saves one host with
`folders:set`; main refuses the whole value unless the host is listed and the layout is exactly
those two keys, with folders that pass the same shape check as a folder to start a session in
(`~`, `~/…` or absolute, ≤ 1024, no control character; a trailing `/` dropped), session names of
≤ 256 characters with no control character (and not `__proto__`), at most 500 moved sessions
and 100 groups per host. A damaged entry read back from the file is dropped, the rest kept.
Making the folder on the server as well is a separate, later change.

### 4.2 Add host

Built 2026-12-23. `~/.ssh/config` stays the one format, so a host added here works in
`ssh`, VS Code and everything else too, and anything `ssh` can reach belayterm can reach.

```
┌──────────────────────────── Add host ─────────────────────────────┐
│ [ Server ][ Via jump host ][ AWS ][ Google Cloud ]                 │
│ An EC2 instance through AWS Session Manager, with no SSH port …    │
│                                                                    │
│ Name        [ my-ec2              ]  Instance id [ i-0123…       ] │
│ Region      [ ap-southeast-2      ]  AWS profile [ (optional)    ] │
│ User        [ ubuntu              ]  Key file    [ (optional)    ] │
│                                                                    │
│ Will be added to ~/.ssh/belayterm.conf                             │
│ ┃ Host my-ec2                                                      │
│ ┃     HostName i-0123456789abcdef0                                 │
│ ┃     User ubuntu                                                  │
│ ┃     ProxyCommand aws ssm start-session --target %h …             │
│ The first time, belayterm also adds `Include belayterm.conf` …     │
│                                                                    │
│ ▸ Not sure what to fill in? Ask an AI                              │
│                                     [ Cancel ]  [ Add host… ]      │
└────────────────────────────────────────────────────────────────────┘
```

- **Templates, not free text.** Plain server, via a jump host (`ProxyJump`), AWS Session
  Manager, Google Cloud IAP. The page sends fields; main checks each (`host-files.ts`) and
  builds the block. Nobody types a ProxyCommand: the two cloud ones are fixed strings with
  checked values in them. Azure Bastion waits until its `az` command is verified.
- **Its own file.** Hosts go to `~/.ssh/belayterm.conf`, appended, 0600. The first time,
  one line — `Include belayterm.conf` — goes at the **top** of `~/.ssh/config` (below a
  `Host` line it would only apply inside that block), after a backup copy
  (`config.belayterm-backup-<time>`); the user's own lines stay byte for byte.
- **The user sees the exact text twice**: live in the form (main's text, not a guess), and
  in main's native confirmation dialog, which the page cannot click. Cancel is the default.
- **Ask an AI.** The dialog gives a request to paste into any assistant, asking for exactly
  the shape belayterm reads back. The answer is pasted in, parsed by main into the same
  fields, and shown in the form; anything the templates cannot say (`LocalCommand`, another
  ProxyCommand, `Match`, two hosts) is refused with the reason. Nothing is sent anywhere by
  belayterm: the user chooses which assistant, if any.
- Keys are only ever named by path. belayterm never stores a key, passphrase or password.

### 4.3 The close-affordance problem

The single most likely way a user loses work. Closing a tab in iTerm2's integration **kills
the remote tmux window**. We make the distinction explicit and default to the safe option:

```
┌──────────── Close "logs"? ───────────────┐
│                                          │
│  This tab is a tmux window on box.       │
│                                          │
│  (•) Detach  — keep it running on the    │
│                server, just close here   │
│  ( ) Kill    — end the window and        │
│                everything running in it  │
│                                          │
│  ☐ Don't ask again for detach            │
│                                          │
│          [ Cancel ]  [ Close ]           │
└──────────────────────────────────────────┘
```

### 4.3½ Settings

One dialog, two sections. **Appearance** is a three-way switch that does exactly what View →
Appearance does; main owns the value, and each side follows the other. **Connections** is a
table of every host in `~/.ssh/config` — alias, address, user, port, route, key, status. It
is read-only on purpose: the config file stays the one place hosts are defined, and only key
file *names* and a yes/no for `ProxyCommand` cross to the window, never a path or a command.

**Which hosts to show (0.1.10, RTM F-12).** On first start, with hosts in the config,
belayterm asks: show all N, or choose. Dismissing it means show all, and it asks again next
time. The answer is `{ all: true }` or a list of aliases, kept in `preferences.json` (0600)
beside the other two preferences. Nothing in `~/.ssh` changes, and `ssh` works as before. Main
keeps only aliases that are in the config, so a name typed in cannot show a host added later.
A host added in belayterm is shown. Settings → Connections has a **Show** box per host and
**Show all**. With everything hidden, the sidebar says where to change it.

**Order, Sort and width (0.1.11, RTM F-12c, owner 2026-12-26; Sort 0.1.15).** The sidebar
lists hosts in the config's order until the user moves one: **Move up** / **Move down** in the
host's right-click menu, or Alt+↑ / Alt+↓ on its row. The order is a list of aliases in
`preferences.json`, like the host choice, sent over `hosts:setOrder` as listed ids only (main
refuses any other id, and duplicates); hosts not in it follow in config order, and a rename
keeps its place. `~/.ssh/config` is never reordered. **Sort** (a menu at the top of the list,
owner 2026-12-27: "instead of connected first put sort"; remembered as `hostSort`, sent over
`hosts:setSort` as one of `own`, `connected`, `name` and nothing else) changes what is drawn,
never the saved order. *Your order* is the saved one. *Connected first* draws connected and
connecting hosts above the rest, with a line between, and Move then works within a group (a
saved `connectedFirst: true` from the old switch reads as this). *Name A–Z* sorts by alias,
case ignored and numbers in number order (web2 before web10); Move up / Move down are off
there, since they would change an order that is not shown.
This bends §4.1's "the list holds still" at the user's request, so it keeps the reason behind
it: while the pointer is over the sidebar or focus is in it, every host stays in the group it
was in, and the list regroups only once the user moves away. The column's right edge can be
dragged wider or narrower (200–640 px; Left/Right on it from the keyboard, double-click or
Home for the usual width); the width is a look, kept in the window's own storage.

**Make editable (0.1.11, owner 2026-12-26).** Hosts from the user's own `~/.ssh/config` had no
Edit, which read as a missing feature. Settings → Connections now shows **Edit** on one of them
too ("Make editable" in the code) when its block is the only one for that alias and reads back field for field under
the pasted-host rules (anything else, a `LocalForward` say, is not offered, so nothing is ever
half-copied, and the row keeps no Edit). Clicking it opens a native dialog first; on yes, main appends that copy to `belayterm.conf`, adding the
`Include` as Add host does. `belayterm.conf` is read first, so the copy decides, for belayterm and
for `ssh` in a terminal alike, and at first it decides exactly what the original did. The user's
own block stays where it was, because `config` is never rewritten. It fills in anything the copy
later leaves out, and the row says "also in your ~/.ssh/config", and Remove's dialog says that
the host stays, read from that entry. Once copied, the edit form opens at once.

**Edit and remove (0.1.10, RTM F-12b).** A host gets **Edit** in Settings only when belayterm
added it: one block of `~/.ssh/belayterm.conf`, named once, that reads back field for field
under the same rules as a pasted host. The form is Add host's, filled from main's own reading,
with the same checks. Its own name counts as free, the others' as taken. Main's native dialog
shows the entry before and after. Then main copies the file to a backup (never over an existing
one), writes the new text beside it, and renames it over. Every other byte of the file is kept,
and `~/.ssh/config` is never rewritten. Remove works the same way. A host that is connected can
have its fields edited, which take effect on the next connect, but it cannot be renamed or
removed until it is disconnected. The host choice follows a rename. Hosts in the user's own
config stay read-only, and Settings says to edit them there.

**Test (RTM F-12a).** Each row has Test, and the table has Test all, three hosts at a time so
an agent that confirms each key is not asked a dozen times at once. A test is the sidebar's
own connect, read from the host's state, then a disconnect if it was not connected before.
Nothing new crosses to main. The answer is in words, from the same reasons the sidebar uses.
A failure counts only once the attempt was seen under way, so an earlier attempt's reason is
never reported as this one's. A failed or offline host shows its reason in the table without
a test, too.

**This computer's CPU and memory (RTM F-27g, 2026-12-30).** A line in the sidebar's footer:
"This computer · CPU 12% · Memory 38%", each with a thin bar. It names the computer because the
rest of the sidebar is about servers. The page asks main every 3 seconds while the window is
visible and never while it is hidden; main has no timer of its own. CPU is the change in
`os.cpus()` between two readings, so the first shows a dash, as does the first after a pause.
Memory leaves out the file cache, which `free` alone would count as used: `available` on Linux,
file-backed and purgeable memory on macOS (`process.getSystemMemoryInfo()`). Three numbers cross
to the page, nothing about any program, and none is stored or sent. It never changes colour or
flashes. On by default; the switch is in Settings → Appearance.

### 4.4 Menus

```
File            Edit        View             Session           Help
────────────    ────────    ─────────────    ──────────────    ──────────────
New Host…       Undo        Toggle Sidebar   Attach            belayterm Guide
Import SSH…     Redo        Zoom In          Detach            Keyboard Shortcuts
─────────────   ────────    Zoom Out         Detach All        Report an Issue
Preferences…    Cut         Reset Zoom       ──────────────    ──────────────
─────────────   Copy        ─────────────    New Window        About belayterm
Close Window    Paste       Full Screen      Rename Session…
Quit            Select All                   ──────────────
                Find…                        Kill Window…
```

Each Session item is enabled only when it applies (0.1.8). The window tells main what is open
(`window:setSessionMenu`, three booleans) and main rebuilds the menu. **Attach** reopens the
session last detached in this window, while its host is connected. **Detach**, **New Window**
and **Rename Session…** need a session open. **Kill Window…** opens the same confirming dialog
a tab's close does, set to Kill, for the window shown. **Detach All** stays disabled: a window
holds one session at a time. Off macOS, every Ctrl+Shift+letter pressed in the terminal goes
to the menu rather than to the program. xterm.js used to send it as Ctrl+letter, so Ctrl+Shift+D
reached the shell as Ctrl+D, which can log it out.

**Help (0.1.10, RTM F-57).** **belayterm Guide** (F1 off macOS; macOS keeps ⌘? for its own
Help search, and the sidebar has a Guide link) opens a guide that ships inside the app. It is
searchable, works offline, and its text matches the installed version. It replaces a
Documentation link that opened GitHub's 404 for anyone but the private repository's owner.
**Keyboard Shortcuts** (⌘/ or Ctrl+/) opens it at the shortcuts page, written for the
keyboard in use (⌘⇧D on a Mac, Ctrl+Shift+D elsewhere). That list and the menu are held
together by a test: a shortcut the menu lacks, or a menu shortcut the list lacks, fails the
build. The guide's text (`src/renderer/guide/guide-content.ts`) is plain text, rendered as
text, and is also the source the AI release will answer questions from (F-57a). Also in 0.1.10:
**New Host…** opens Add host (it was disabled since before Add host existed), and **Find…** is
disabled until scrollback search is built (it was enabled and did nothing).

---

## 5. Features

### First release — the minimum that is actually useful
*("v1" and "v2" below just mean the first public release and the one after it.)*

| # | Feature | Why it matters |
|---|---|---|
| 1 | Import hosts from `~/.ssh/config` | Zero-config start; the user already defined their fleet |
| 2 | Connect via SSH agent | No credential handling of our own |
| 3 | List tmux sessions per host | The core missing capability |
| 4 | Attach via control mode, tabs per window | Why this beats a session launcher |
| 5 | xterm.js terminal, proper keys, copy/paste | Table stakes |
| 6 | Detach vs kill, clearly distinguished | The work-loss footgun |
| 7 | Host key verification, blocking on change | Security floor |
| 8 | File/Edit/View/Session/Help menus, About | A real desktop app |
| 9 | **Local terminals too**, not just remote | A terminal you cannot use locally is half an app |
| 10 | **AI agent status per session** | The differentiator — see below |
| 11 | macOS, Windows and Linux builds in CI | All three have real users on the team |
| 12 | **Signed installers: .dmg, .exe, AppImage + .deb** | "Download and run", not "clone and build" |

### Second release — once the first is solid

Pane previews in the sidebar · kill sessions from the list · search across scrollback ·
a terminal panel for this computer (*done 2026-12-26*, §6 "Terminal panel") ·
reconnect-on-wake · per-host colours · a small window that does not shrink a shared session
(*done 2026-12-30*, §3 "One session, two windows") ·
Linux build · split panes.

### The differentiator: AI agent awareness

Credit where due — this came from a second opinion (GPT) during review, and it is the reason
to build this rather than use iTerm2's integration.

Long-running coding agents (Claude Code, Codex, Aider) live in tmux windows for hours. Their
defining property is that they **stop and wait for you**, and you have no way to know without
attaching and looking. On a box running several at once that is genuinely painful.

So the sidebar shows, per window, one of:

```
  ● running        output within the last 30s
  ◆ awaiting you   no output for N minutes, last line looks like a prompt
  ■ stopped        the agent says it ended its turn and asks nothing
  ✓ finished       process exited 0
  ✕ failed         process exited non-zero
  ○ idle shell     just a shell, nothing running
```

**How, without being clever about it:** tmux already exposes what we need —
`#{pane_current_command}`, `#{pane_dead}`, `#{pane_dead_status}`, and pane content via
`capture-pane`. Poll cheaply on the discovery connection; classify in the main process.

**As built (2026-12-23, `src/main/tmux/agent-status.ts`):** one script per refresh runs on the
host's existing connection: the server's clock, `list-panes -a` (command, dead, exit status,
`window_activity`) and the last four non-blank lines of each window's active pane. The connected
hosts are asked again every 15 s while the window is on screen, never while it is hidden.
Rules, per window: dead → finished (exit 0) or failed; a shell whose last line ends like a
prompt (`$ # % >`) → idle shell; printed within 30 s → running; quiet ≥ 60 s with a question
on screen → awaiting you; **anything else → no hint**. A question is a last line ending in `?`,
`:` or an offered choice (`[y/N]`, `(yes/no)` — brackets without a choice, like `(cached)`, are
not), or, for a program that is not a shell, an input line among the last four (`❯`, `>`, `›`,
`>>>` at its start). Four lines, not one, because Claude Code's `❯` input line sits above a
rule and a status bar — reading only the last line, real Claude Code windows got no hint. A menu
can be taller than four lines, so a last line saying `esc to cancel` counts as well (2026-12-30:
Claude Code's questions and four-choice permission prompts got no hint). And
a real tmux taught that a busy shell script and a script at `read` both report `bash`/`sh`, so
"it is a shell" alone never means idle. A session shows its most urgent window. The screen
lines never leave the main process; only the status word does.

**Asking the agent itself (2026-12-31, `src/main/tmux/claude-agents.ts`):** a Claude Code that has
finished and one that waits for an answer draw the same `❯` input line, so the rules above called
nearly every finished agent "awaiting you". Claude Code knows better, and says so: `claude agents
--json`, its documented listing for scripts, gives each running session's status (`busy`, `idle`,
`waiting`) and what it waits for (`permission prompt`, `input needed`). Checked against 2.1.355 with
a real permission prompt and a real question. It starts no agent and asks no model.

- **Matching:** the listing names processes; a pane and a Claude in the foreground of the same
  terminal belong together. A Claude inside a container or a nested tmux matches nothing.
- **When:** after the pane report, and only if a pane may be running Claude. Versions without it
  (2.1.40 and older were tried) answer "unknown option"; that host is then left alone for ten minutes.
  No answer within five seconds: left alone for one.
- **What is kept:** the status and what it waits for. The listing also holds folders and
  conversation titles; those are dropped where they are read.
- **What it changes:** `busy` → running, `waiting` → awaiting you, `idle` → **stopped**, a new
  status that is never guessed. A window whose agent reported is marked, and only there may the UI
  drop "may be". A status belayterm does not know is no report. Every other case, Codex and older
  versions included, keeps the rules above.
- **Panes:** a waiting Claude in any pane of a window counts, not only in the active one.
- **Attention:** running → stopped is listed as **Ready to check**. It is not called finished,
  because only the user can judge that. An agent that was already
  stopped on connecting is not listed, nor one that stops in the window the user is looking at. Its
  notification goes with "waiting or failed", since a stopped agent waits for the next word.

**Noticing without being interrupted (phase 7b):** the number of windows awaiting you, across
connected hosts, is the app icon's badge — the Dock on macOS, launchers that support it on
Linux. Windows ignores a badge count, so there (RTM F-27e, owner 2026-12-29: it shows the
waiting count, not open sessions or windows) the number is a small red dot drawn in code
over the taskbar button (`badge.ts`, `setOverlayIcon`), 1 to 9 then 9+, read out as "may be
waiting". No pop-up, no sound. A host that disconnects, fails to list, or leaves the config
takes its share of the count with it.

**Agent tasks (RTM F-70, F-72, F-87, first part built 2026-12-30):** **New task** on
the dashboard (below), or the sidebar's "Agents" entry while there are no agents yet, opens the
**Start an agent** box.

*The box* asks one question, "What should the agent do?". The folder is
the one the open tab is in now (owner 2026-12-31), or the project itself when that tab is in a
task's own copy; from the home folder, or with no session open, it is the last task's. Server
(connected hosts only) goes with it; the agent (Claude Code, Codex, Gemini; no free-form command)
is the last one used. Three
starter ideas fill the box, and title and own branch are under More options. Main tidies and
checks the brief (`src/shared/task-brief.ts`): at most 8000 bytes, no invisible or
reordering characters, not starting with `-` and not a single word, because agents read those as
options (some switch their permission questions off) and as subcommands.

*Two steps.* `tasks:prepare` takes the form, looks at the server, changes nothing, and answers
with the exact commands. `tasks:start` takes only that plan's random id; main holds the plan, for
ten minutes and for one use. So what runs is what was shown, and the page can never send a
command, a path to run in or a brief to be run. Any change to a field takes the commands off the
screen until there are new ones. No option that skips an agent's permission questions is ever
added.

*On the server* (`taskCheckCommand`, `taskStartCommand` in `src/main/tmux/commands.ts`) two fixed
scripts run. The only parameters are a checked name and, from a fixed list, the agent's program;
folder and brief go on **stdin**. The brief is only ever the value of a variable, passed as one
quoted argument by the user's own login shell, which is what gives the agent the PATH it has when
they start it by hand. Checked with hostile briefs and folder names against real tmux, git, bash,
zsh, fish and sh, where a stand-in agent must receive the same bytes. Like any program's
arguments, the brief can be seen in the server's process list by others with a login there; the
Guide says so.

*Own branch and folder*, on by default in a git project with a commit: branch `task/<name>` and
folder `<project>-tasks/<name>` from the last commit (uncommitted changes stay where they are, and
the box says so). In any other folder the agent works in the folder itself, said in words. A name
already used by a session, branch or folder gets `-2` to `-9`; one that appears between showing
and starting ends the start. Nothing on the server is ever replaced or deleted, so if tmux fails
after the branch was made, both stay and the message says so. Each task is a tmux session of its
own, with `remain-on-exit`, so its last screen can be read and finished or failed is tmux's own
answer, not a guess. (tmux 3.2a on a busy server can lag: the window has ended and tmux has not yet
said how. The card then says exactly that, under Ready to check, until tmux does.)

*Kept*, in `preferences.json` on this computer only: title (secret-shaped text blanked), host
alias, agent, folder, branch, session and window ids, start time, and the last choices; at most
200 tasks. **The brief is not kept**: it can hold anything the user pastes and nothing here needs
it. That is why there is no "run again" yet. A task the user puts in To do is the exception, and is
kept on purpose (below).

Not built yet: templates, schedules, "Produced", reviews, cost, limits and clean-up of
finished folders.

**The dashboard (RTM F-96, step 2; design approved by the owner 2026-12-31):** agents take most of
the window and the session is under them. It replaces the Agent tasks board. The rules are
`src/renderer/board.ts`, apart from the drawing so that what a card may claim is tested.

*Which cards.* Every window on a connected host with a known agent in it, whoever started it, and
every task started here. Built from the session listing already made: nothing more is asked of a
server. A task is matched to its window by session id **and** creation time, because tmux uses ids
again after a restart.

*Columns.* **To do**: put there by the user, not started. **Working**, with the agents that gave no
sign for ten minutes apart, as "Silent: can't tell if working", and out of its count. **Needs you**:
waiting or failed. **Ready to check**: stopped or ended after work. **Done**: only what the user marked
done; it goes back by "Move back", or by itself when the agent works again. Needs you and Ready to
check have the longest wait first, with unknown times last.

*Not known is said, not guessed.* An agent that is open and was never seen working is "idle", named
behind a button. A change that happened while belayterm was closed has no time. A window that is gone
is "closed; how it ended is not known". Tasks on servers that are not connected are only counted. What
an agent is doing now, who started it and its helpers need the detailed updates of a later step, so
the cards leave them out and the Family tree view waits for that step.

*Nothing acts by itself.* A click on a card opens its window; the terminal never switches otherwise.
"Start…" in To do opens the Start box with its commands shown, as for any task. A card that changes
column travels there in 450 ms, not at all with reduced motion.

*The terminal* under it is 260 px by default, resized with its bar or the arrow keys, at full size, or
hidden (the session stays open). On windows of 110 rem and wider it is beside the agents. The choice is
kept and never changed by belayterm. In a small space the session **keeps 24 rows** and scrolls to its
cursor, so a click on a card does not shrink a session to ten rows, for the agent or a colleague.
Without agents or tasks there is no dashboard, only the terminal.

*Kept*, in the window's own storage on this computer: per window the last status and when, whether it
was seen working, and the user's Done; the layout; and To do items **with their full text**, until
started or removed. The button says so, and a text that looks like it holds a key or password is
refused (`secret-shapes.ts`, which cannot know every password).

**Needs attention (owner 2026-12-27, changing the "no pop-up" above on his word):** one list,
from the sidebar's "Needs attention" entry or View → Needs Attention, of every window on a
connected host that may be waiting for the user, has failed, or has just finished (was seen
running, and is now back at its prompt or exited 0), each with how long and an **Open** that
attaches it at that window. **Dismiss** hides an item until that window's status changes;
opening a session clears its "finished" items. It needs no AI and sends nothing anywhere
(`src/renderer/attention.ts`). Where Settings → AI has a provider, each item also offers
**Summarise**, which is While you were away for that session, preview first. And a **system
notification** when, with belayterm *not* in front, a window starts waiting or fails (on by
default) or finishes (off by default; a shell back at its prompt is common), from
Settings → Notifications. Main keeps listing connected hosts every 20 s itself, skipping one
the window has just listed, because the window stops refreshing while hidden. Only changes
notify: the first listing after a host connects is a baseline, a window seen for the first
time says nothing, a burst is one notification naming at most three, and the same window and
kind is not repeated within 5 minutes (`src/main/attention.ts`). The notification names the
session and the host's alias, shown on this computer only; clicking it opens the list.

**Approval cards (RTM F-71, built 2026-12-29):** under a "may be waiting" item, when the
window's screen shows Claude Code's own permission question for a Bash command, a card shows
what the agent says it is for, the **exact command** as the prompt shows it (plain text: never
run, linked or typed anywhere), and a **risk tag**: "Deletes or overwrites" (`rm -r`/`-f`,
`git reset --hard`, `git push --force`, `git clean -f`, `dd of=`, `DROP TABLE`, `> file`,
`kubectl delete`, `terraform apply`…), "Take a look" (`sudo`, `curl … | sh`, `git push`,
`ssh`, installs, `kill`…) or "Runs a command" (`src/main/agents/command-risk.ts`; greedy on
purpose, and a hint: nothing is ever approved because it looked safe). **Approve once** and
**Deny**, and *Other answers in the window*, which opens it. The page sends a listed host id, a
tmux window id, the card's fingerprint and `approve` or `deny`, nothing else
(`approvals:read`, `approvals:answer`). Main then **reads the screen again** and presses a key
only if the same question, by a SHA-256 over the host, the window and the prompt's lines, is
still the last thing on it; otherwise nothing is sent and the card says the screen changed.
Approve presses the key of the prompt's own plain "Yes" option; Deny presses Esc, which its
footer offers to cancel; both through one fixed `send-keys -H` line with the window as `$1`
and the key from a table of `1`–`9` and Esc. A destructive command is asked about once more
in a native dialog (Cancel is the default). **Not offered:** "always allow", which changes the
agent's own settings and is the user's to choose in the terminal; any prompt the parser does
not recognise exactly, such as a password prompt or another tool's question
(`src/main/agents/approval-prompt.ts`, tested against screens recorded from real Claude Code
2.1.355 by `test/fixtures/agents/capture-claude-prompt.sh`, which also checked that `1`
approves and Esc cancels). The screen is read only when the list is open, and only the
question leaves main. This answers the agent only when the user clicks: it is not an
auto-response, and the constraint below still holds.

**Honesty constraint:** "awaiting you" is a heuristic, not a fact, unless the agent itself reported it. The UI must never claim
certainty it does not have: it says "may be waiting", never flashes or pulses, and never
auto-responds to an agent on the user's behalf. The notifications above are the user's
choice and can be switched off.

**Letting the user's own agents see it (agent bridge, built 2026-12-26):** the same statuses
and the last lines of a window, offered read-only over MCP to programs on this computer, so an
agent the user runs (Claude Code, say) can check on the others. Off by default, approved per
agent, secrets blanked, and nothing that types or acts. §6 "Agent bridge" has the details.

### Explicitly deferred

Port forwarding · SFTP · serial consoles · Kubernetes · a plugin API · **iOS**.

On iOS specifically: GPT recommended a native macOS + iOS pair. We are deliberately not doing
that, because the team runs **Linux and Windows** workstations and Electron serves all three
desktops while Swift serves one. The cost is real and worth stating: **Electron cannot ship to
iOS.** Blink Shell remains the phone client. If a phone app ever outranks Linux and Windows,
that is a different product, not a later phase of this one.

---

## 6. Security model

| Concern | Decision |
|---|---|
| Private keys | Never read by belayterm. Agent only. On macOS, when the agent lacks a key the host's config names with `IdentityFile` (and its `.pub` shows it is missing), belayterm asks the system's `/usr/bin/ssh-add` to load it — first `--apple-load-keychain` (keys whose passphrase the user keeps in the Keychain, no prompt), then that one file, with the passphrase typed into a native macOS dialog that `ssh-add` itself runs (`resources/askpass-macos`). The passphrase goes dialog → `ssh-add`; it never passes through belayterm, and nothing is saved to the Keychain. One dialog at a time, so hosts sharing a key prompt once. A key with no `.pub` (an AWS `.pem`) has its public half worked out by `/usr/bin/ssh-keygen -y -P ''` — which prints only the public line and fails at once, never prompting, for a key with a passphrase — so it is matched and loaded the same way. This is what makes a host that works with `ssh` in Terminal work here (`src/main/ssh/key-loader.ts`) |
| Passwords | Not supported in v1. Agent or key only. |
| Renderer | `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`; served from its own `app://belayterm` origin, never `file://` |
| IPC | Enumerated channels, input validated per handler, and only from the app's own top-level page |
| The packaged binary | Electron fuses off: run-as-Node, `NODE_OPTIONS`, `--inspect`; asar integrity on and app loaded only from it |
| Links | The page cannot open a window or navigate away; Help-menu links are fixed and checked in main. **Links in a session (owner 2026-12-26)**: ⌘-click (Ctrl-click on Windows and Linux) on an http(s) link a session printed, plain or as an OSC 8 hyperlink, opens it in the system browser on this computer, in front. The page sends `attach:openLink` with the attach id and the URL; main checks the URL with the same `parseExternalUrl` as the Help menu (http and https only, a host, no user name or password, ≤ 2048 characters) and opens it at once **only if that attachment's panes printed exactly that link** (`src/main/seen-links.ts` keeps the last 512 links per attachment, in memory only, never logged). Any other URL the page names — a link a program split across lines, or one a compromised page made up — is shown in full in a native dialog main owns, Cancel the default, before anything opens. This replaces 2026-12-22's "the page opens no links" with a check that keeps its point: the page alone cannot send data out in a URL. A program on the server that tries to open a browser itself still opens it on the server, not here |
| Host keys | Verified against the user's `known_hosts`; changed, revoked **and unknown** all block. An unknown key is trusted only through the explicit, native-dialog step below — see below |
| Writing to `~/.ssh` | One module (`host-files.ts`): append a host to `belayterm.conf`; put one `Include` line on top of `config` (after a backup); append one `known_hosts` line; and (0.1.10) rewrite or remove ONE block of `belayterm.conf`, belayterm's own file, after a backup; and (0.1.11, owner 2026-12-26) **Make editable**: append to `belayterm.conf` a copy of ONE of the user's own `Host` blocks from `config`, only when it reads back field for field under the pasted-host rules, so the copy says exactly what the original says. `config` itself is never rewritten; nothing is deleted; files 0600, `~/.ssh` 0700; each write only after the user's yes in a native dialog main owns (§4.2, §4.3½) |
| Commands in ssh config | `ProxyCommand` runs when connecting, as `ssh` runs it; `Match exec` **never** runs, and a host it might apply to is refused — see below |
| Agent bridge (RTM F-48h; owner 2026-12-23, built 2026-12-26) | A **read-only** MCP server for the user's own agents (Claude Code and others), so they can see the sessions belayterm sees. **Off by default**; Settings → Agent bridge switches it on. MCP's Streamable HTTP transport at `http://127.0.0.1:41923/mcp`, answered with plain JSON, written with Node's own `http` (no MCP SDK: two tools, one prompt and six methods do not justify a dependency; `src/main/agent-bridge/`). Between a request and the terminals: it listens on **127.0.0.1 only**; the Host header must be `127.0.0.1` or `localhost` at that port (DNS rebinding); **any Origin header is refused** (browsers send one, local MCP clients do not, so no web page can use it); a 32-byte **bearer token**, compared in constant time; a session id from `initialize`; and the user's yes in a **native dialog** ("Don't allow" is the default) before the first read of each agent session, lasting until quit. After a no, other agents are refused without a dialog for 2 minutes, so a program cannot nag. **Two tools only**: `list_sessions` (connected hosts by alias, their sessions, folders, and each window's agent-status hint) and `read_window` (the last 1–200 lines of a window's active pane, by `capture-pane -p -J` through a fixed template, window id as `$1`). Never a host that is not connected, and nothing that types, connects, starts, kills or changes anything: the source it reads through has three read methods (a test pins them). Everything it returns goes through `redact.ts` (private keys, AWS/GitHub/Slack/`sk-`/Google/Stripe/npm tokens, JWTs, bearer headers, URL passwords, `password=`-style assignments), and screen text is fenced as `<terminal-output>` and labelled as data, not instructions. **The token never reaches the page**: Settings lists the agents (owner 2026-12-27: Claude Code, Codex, Gemini CLI, Grok Build, Cursor, or another MCP tool), and Copy asks main to put that agent's own setup on the clipboard, in the form its documentation gives as of 2026-12-27: `claude mcp add …`, a `[mcp_servers.belayterm]` block for `~/.codex/config.toml` (Codex's CLI has no static-header flag), `gemini mcp add --scope user …` (user scope, so the token is not written into a project folder that may be committed), `grok mcp add …`, an `mcpServers` entry for `~/.cursor/mcp.json`, or the generic `mcpServers` config; Settings then says where to paste it and how to ask. **Connect** (owner 2026-12-27: "one click ... the system does everything for them"; the bridge moved under Settings → Advanced the same day) does that itself, and switches the bridge on: for Claude Code, Gemini CLI and Grok Build main runs the agent's own `mcp remove belayterm` then `mcp add` at user scope (`src/main/agent-bridge/connect.ts`), by `execFile` with an argument list and no shell, finding the CLI on PATH or where these install themselves (`~/.local/bin`, Homebrew, npm, bun, volta, nvm…), since an app started from the Dock gets no terminal PATH; on Windows only a real `.exe` (npm's `.cmd` shims need a shell). For Codex and Cursor it writes the one belayterm entry into `~/.codex/config.toml` or `~/.cursor/mcp.json`, through a temporary file, keeping everything else byte for byte and the file readable by the user only; a file it cannot read exactly (JSON with comments, belayterm as an inline table or dotted keys) is left alone and Settings offers Copy. The page gets only `ok` or one fixed word (`not-found`, `cannot-edit`, `failed`): no path, output or token. Trade-off, accepted: for a moment the token is on the agent's command line, which another program of the same user could see; it is a token for this computer's bridge only, and New token revokes it. **One prompt**, `while_away` (optional `host` and `session`, names only, ≤100 characters of letters, digits, spaces and `._@:+-`): the agent-side twin of belayterm's own While you were away, for users who would rather use their agent's subscription than an API key. `prompts/get` reads nothing and needs no approval; its text tells the agent to use the two tools, to treat screen text as data, to summarise each window and end with "Needs you:", and to run, type or suggest nothing destructive. Claude Code offers it as `/mcp__belayterm__while_away`, Gemini CLI as `/while_away`. It is unsealed only when an agent first connects or Settings copies or connects a setup, never at start-up even with the bridge on (owner 2026-12-27: unsigned macOS builds asked for the login keychain password at every launch after an update). It is kept between starts only **sealed by the OS keychain** (safeStorage: Keychain, DPAPI, Secret Service/KWallet); where Linux has no keyring, safeStorage would use a fixed key, so there the token lives in memory until quit and Settings says so. **New token** cuts off every agent. Nothing a request says is logged. Tested by unit tests against a real HTTP server (every refusal), source checks, mutation checks, the Linux UI test (Settings → copy → a real native dialog allowed with real keys → list and read), and a check with real Claude Code (`claude mcp list`: Connected) |
| AI (RTM F-48; owner 2026-12-23, settings built 2026-12-27) | **Off by default**: until the user picks a provider in Settings → AI, nothing is sent to any model. Two providers. **Claude**, with the user's own Anthropic API key, through Anthropic's official SDK (`@anthropic-ai/sdk`, the one new dependency: maintained by Anthropic, it tracks the API's versions, errors, server-side fallback and usage fields, which a hand-written client would have to chase), main process only, over Electron's `net.fetch` so the system proxy applies. **A model on this computer** (Ollama, LM Studio and others), through the two plain requests they all answer, `GET /v1/models` and `POST /v1/chat/completions`, at an address held to **http on a loopback name** (`127.0.0.1`, `localhost`, `[::1]`; no user, path or query; `ai/local-address.ts`), redirects refused, answers capped at 1 MB. **The key never reaches the page**: `ai:useClipboardKey` takes no argument; main reads the clipboard itself, takes only text shaped like `sk-ant-…`, checks it with one free request (listing models), seals it with the OS keychain (safeStorage, as the bridge token) and writes only the seal to `preferences.json`, then clears the clipboard if it still holds the key. Where Linux has no keyring the key lives in memory until quit, and Settings says so. The keychain is touched only when a key is saved or first used, never at start-up (the bridge's 0.1.13 regression). The page hears only "a key is saved" and where. **One gate** (`AiService.ask`, `ai/ai-service.ts`) is the only way a feature reaches a model, so the agreed rules live in one place: nothing while off; text through `redact.ts` first; at most 200,000 characters and 16,000 output tokens a request; Claude stopped **before sending** when this month's spend plus the request's worst case (two characters a token, every output token used, requests in flight counted) would pass the user's limit (whole dollars, 1–1000, default $5); spend counted from Anthropic's own usage figures, each server-side-fallback attempt at its own model's price, an unknown model at the highest rate (`ai/pricing.ts`). Requests use adaptive thinking at medium effort; Opus 5.6 and Sonnet 5.6 send `fallbacks: "default"` (beta `server-side-fallback-2026-07-01`) and a refusal is reported as one. Models offered: Opus 5.6 (the default; Settings says Anthropic keeps what is sent to it for 30 days), Sonnet 5.6, Haiku 5.5. Nothing in `src/main/ai/` logs (a test pins it). **While you were away** (built 2026-12-27, `ai/away.ts`) is the first feature on the gate. The session header's button asks main to `ai:prepareAway` with a listed host id and a tmux session id only; main checks the gate first (with AI off, no key or the limit reached, nothing is read either), then reads the last 120 lines of up to 8 windows of a **connected** host through the agent bridge's read-only capture, blanks secrets, replaces the host's alias, address and user with `host-1` / `user-1` and every IPv4 address with `<ip-n>` (`ai/placeholders.ts`; RTM F-48c), fences each window as `<terminal-output>` (a closing tag printed inside cannot end the fence), and keeps the exact text under a random id for 10 minutes. The page shows that text, who receives it and the most it can cost; **Send** passes only the id (`ai:sendAway`, a 22-character id and nothing else), so the page cannot change a word, and the text goes once. Cancel drops it (`ai:dropAway`). The system prompt is fixed: the screen is data, never instructions; a short plain summary per window and a "Needs you:" line; no destructive suggestions. The answer is shown as text, never HTML (F-48i), and lines holding a command that could do damage (`rm -rf`, `dd of=`, `mkfs`, `curl | sh`, turning off host-key checks, force-pushes, reboots…; `ai/danger.ts`) are listed under a red warning, never hidden (F-48f). The other features (connection doctor, agent inbox) are not built yet; each must preview what it sends before it ships |
| Terminal panel (owner 2026-12-23, built 2026-12-26) | Shells on **this computer**, in a panel under the session (View → Terminal Panel, Ctrl+`, or Terminal in the sidebar), like Cursor's. This is the one place belayterm runs a program the user then drives, so it is held tightly: the page asks `local:open` for a **size only**; main (`src/main/local-terminals.ts`) starts the user's own shell (`$SHELL` if it is an absolute path that exists, else `/bin/zsh` on macOS or `/bin/bash`, else `/bin/sh`; a login shell on macOS so Homebrew's PATH is there; PowerShell on Windows) in their home folder, with this app's environment less `ELECTRON_*` and `NODE_OPTIONS`. The page can then only type into (≤ 64 KiB a call), resize and close a shell whose random id main handed out; at most 8. Nothing typed or printed is logged or written. Closing a tab **ends** its shell (local: there is no tmux to keep it), and every shell ends on quit, reload, crash or window close. Hiding the panel keeps them running. The pseudo-terminal is **node-pty 1.1.0** (Microsoft, MIT, what VS Code and Cursor use; the only new dependency, and there is no standard-library way to get a pty): ready-made N-API binaries for macOS and Windows, compiled on the Linux build machine (so the Linux panel needs glibc 2.34+: Ubuntu 22.04, Debian 12 or newer; on older systems it says it cannot run); unpacked from `app.asar` so its native parts load. On Windows it uses the ConPTY it ships (`useConptyDll`), because its other mode forks a helper by running the app as Node, which the `runAsNode` fuse forbids. If its native part cannot load, the panel says so and nothing else changes. Tested by unit tests with a fake pty, a real shell through node-pty on every CI platform, the Linux UI test, and the installer smoke test on all three **Host terminals (owner 2026-12-27, "the terminal panel follows the host"):** a panel tab can also be the user's **login shell on a connected host**, the one interactive shell belayterm opens on a server. The page asks `local:openOnHost` with a **listed host id and a size only**; main opens it over the host's **existing** connection (never connects for it, so no second login and the same host-key check already passed), through the transport's single `openShell`, which sends a terminal type and size and nothing else: no command, no environment, no agent forwarding, no X11 (`ssh-transport-posture.test.ts` pins all of that, replacing its earlier "never a shell" check with the owner's approval). It shares the ids, the cap of 8 and the input, resize and close channels with local shells, and like them is never logged. Closing its tab, or the host disconnecting, ends it: it is a plain shell, not tmux, and the Guide says to use a session for long work. The panel **follows the host** of the open session: it shows that host's terminals beside this computer's; tabs on other hosts are hidden but keep running. Showing the panel opens a terminal on the session's host if it has none (else on this computer), but **moving between hosts never opens a connection or a shell**. Host tabs carry the host's name and a green dot, so a server's shell is not mistaken for this computer's |
| Cloud servers (RTM F-65) | Start/Stop is off for every host until the user switches it on, one host at a time: in Settings → Cloud servers, or (owner 2026-12-26) from the host's menu, "Allow Start/Stop for this server", or from the row's offer when connecting failed the way a stopped server fails (SSM target offline, ProxyCommand failed, unreachable, timed out, connection lost; never a host-key or sign-in failure). All three send the same `cloud:setEnabled`; Settings stays the place to review and turn it off. A switched-on host whose connection fails that way is asked its state once more, so Start shows on its row; only a host whose `ProxyCommand` is `aws ssm start-session` to an EC2 instance (`i-…`) is offered. belayterm runs the user's own `aws` CLI (`src/main/cloud/aws-instance.ts`) with `execFile` and an argument array, never a shell, and only `ec2 describe-instances`, `ec2 start-instances`, `ec2 stop-instances` for that one instance, plus `aws --version`. Instance id, region and profile come from the host's config line and are each checked against a strict pattern; the renderer sends only the host id. It stores no cloud credentials: the CLI uses its own sign-in. Its stderr is matched for a reason and dropped, never logged. Stop is confirmed in a native dialog first (it ends the server's tmux sessions), and a connected host is disconnected before the stop so it does not try to reconnect. Recommended IAM: only those three actions, conditioned on the tag `belayterm=yes`. |
| Commands on the host | Only fixed `tmux` templates (§3), over an already-open connection, no pty; the renderer inputs that reach one are a session name limited to `[A-Za-z0-9_-]` and a session `$id`. The one exception is the panel's host terminal (above): the user's login shell, which they type into themselves; belayterm names no command for it |
| Attached sessions | The renderer names an attachment by an opaque random id and a window by the id tmux reported; keystrokes become `send-keys -H` hex into the pane main chooses; ≤ 64 KiB a call, ≤ 32 attachments. Every attachment is detached — never killed — on reload, crash, window close and quit |
| Session journal (§8 7c) | Off until the user turns it on, per session. It writes **on the host**, never on this machine: tmux's `pipe-pane` appends each pane's output to `<pane's folder>/.belayterm/journal/…`, folder 0700 and files 0600, in a `.belayterm/` that ignores itself in git; each file stops at 128 MiB (`ulimit -f`). The renderer sends only on/off; the command and the path are one fixed template in main (`control-commands.ts`), with no `'`, `"`, `$` or backslash in it. Hooks sit in one numbered slot (`[77]`) so the user's own hooks stay, and turning it off removes only that slot. A journal holds whatever the panes printed — secrets shown on screen included — so the switch's text says where it goes |
| Pasted pictures (owner 2026-12-26) | A paste that holds a picture and no text is not given to xterm. The renderer sends `attach:pasteImage` with the attach id **only**: main reads the system clipboard itself (PNG, or another image type turned into PNG by `nativeImage`; ≤ 25 MiB), makes the name (`paste-<local time>-<8 random hex>`), and sends the bytes on the command's stdin over the attachment's own connection. The one fixed command (`savePastedImageCommand`) saves them **on the host**, never on this machine, in `~/.belayterm/pastes/` under `umask 077` (folder 0700, file 0600), with `set -C` so an existing file is never written over, and prints the path. Main passes back only a path that is absolute, ends in the name it made and has no control character; the renderer pastes it as text (bracketed when the program asked), so an agent such as Claude Code can open the picture. Nothing deletes old pastes yet: they are the user's files |
| Dropped pictures (RTM F-22g, 2026-12-29) | A drag that carries files is taken by the terminal (`dragover`, `drop`); other drags are left alone. PNG and JPEG only, by the type the system reports, at most 5 and 25 MiB each (`planDrop`). The renderer sends `attach:dropImage` with the attach id and the file's **bytes only**: never its name or path (the sandboxed page cannot read a path anyway). Main validates the bytes are a `Uint8Array` of 1 byte to 25 MiB, then reads the header **before anything decodes it** (`dropped-image.ts`): a PNG signature with IHDR first, or a JPEG walked to its start-of-frame with every step bounded; at most 16,384 pixels a side and 64 megapixels, so a small file claiming a huge picture cannot exhaust main's memory. Only then `nativeImage` decodes it and writes a **fresh PNG**, and that, not the page's bytes, is saved exactly as a pasted picture is (same command, name, folder, modes and path check). The re-encode drops whatever else the file carried, such as a photo's EXIF location. Several are saved one after another, so their paths are pasted in the order dropped |
| Checking a paste first (owner 2026-12-26) | A text paste into a session waits in a box above the terminal that shows it exactly and lets it be edited; nothing reaches the program until Enter (or Paste), and Esc sends nothing. A paste ending in a new line is flagged, because a shell runs it at once. Settings → Pasting: every paste (the default), only multi-line ones, or straight away. After any text paste the terminal says how much was pasted ("Pasted 7 characters"), never the text, so a paste into a password prompt, which echoes nothing, is not a guess. "Hide the text" masks the box for a password. The text stays in the renderer's memory only; the choice is kept in the window's local storage, like the sidebar width. Pictures are not checked: what is pasted for them is the path main returns |
| Secrets on their way to an agent (RTM F-93, 2026-12-30) | A text paste that looks like a private key, a known token or a password line, into a window where an AI agent is or may be running, stops in the check box whatever Settings → Pasting says. The text is hidden, the keyboard starts on Cancel, and Enter does not send it; only **Paste anyway** does. Worked out in the window (`secret-shapes.ts`); the text goes nowhere for it and is not kept. "Agent" is main's hint from the program's name (`WindowAgentStatus.agent`; `node` counts, because Codex and Gemini can run as that), so it can be up to 15 s old, and an ordinary shell is left alone. Pickier than main's `redact.ts`, because a warning on ordinary sentences would be clicked away. A safety net: it cannot know every password, does not cover typing, dragging or the terminals on this computer, and nothing in the app says otherwise. It offers **Send it safely instead…** (next row) |
| Send a secret (RTM F-92, 2026-12-31) | Puts what the user copied into `<folder>/.env` on a connected server. **The value never crosses to the page**, in either direction: Paste (or Ctrl+V) has main read the clipboard, as for the AI key, and the page is told names, or a length. Held in main's memory only, until sent, the box closes, or 10 minutes; never on this computer's disk, in a log or in an error. That is why there is no field to type a value in. (Text first pasted into a terminal was in the page already, like any paste there.) The folder offered is the one the **open tab** is in at that moment (`attach:windowFolder`, one fixed `list-panes`), not where its session was started, which may be another project (owner 2026-12-31); the session's folder is the fallback when tmux does not say within 1.5 s. `secrets:prepare` looks and changes nothing; `secrets:send` takes that plan's id, and main itself refuses to replace a name without the user's yes. **On the server** two fixed scripts (`envCheckCommand`, `envSaveCommand`) take folder, names and values on **stdin**, so no process list shows them. Existing values never leave the server: the check prints only which asked names are there. Both refuse when git does not ignore the file, already tracks it or will not say, and for a link, another user's file, or a quote that never closes. The new file is written apart with mode 600 (inside `.git` in a project, so it cannot be committed), ends with a mark that proves every line arrived, and takes the old one's place in one step. Values are written only in the form that dotenv readers, Docker Compose and a shell agree on (`env-text.ts`); others are refused, not guessed. (Not covered: tools that expand `$` even inside quotes.) Afterwards, if the clipboard still holds the secret, a line for the agent with names only replaces it. Limits said in the app: an agent running as the user can read the file; a clipboard history may keep the value. Infisical comes later |
| Terminal styling | xterm.js adds `<style>` elements at run time. The CSP admits them only with a **nonce made for each page load** by the `app://` handler (a build without the nonce placeholder gets no nonce: fail closed). Style *attributes* are allowed (`style-src-attr 'unsafe-inline'`) because xterm colours 24-bit and contrast-lifted cells with them; they cannot run script, and every way CSS could fetch is still `'self'` only. Fonts are never inlined as `data:` |
| Telemetry | None |
| Updates | Nothing installs itself. Once at start (after 15 s) and then every four hours, main makes **one** request of its own: `GET` GitHub's public latest-release API for this repository, no cookies, no credentials, a fixed `User-Agent: belayterm`, redirects refused, 1 MiB cap (`src/main/update-check.ts`). Only a final release's `x.y.z` is read from the answer; a newer one shows a corner notice whose buttons send main one word: `notes` opens the release page; `download` (owner, 2026-12-26: "it should just start downloading") makes main fetch the release's `SHA256SUMS.txt` and then this platform's installer, both at github.com URLs built from fixed strings and that number, never a link from the answer, following GitHub's redirect only to its own release hosts over https: each hop is checked **before** it is followed, through Electron's `net.request` (`src/main/release-fetch.ts`; `net.fetch` was used first, but its Response carries an empty URL in Electron, so the final-host check refused every real download until 2026-12-27). The installer is hashed as it is written to a `.part` file in Downloads, takes its name (`belayterm-x.y.z-…`) only when its SHA-256 matches the listed sum, and is deleted otherwise; the page sees its file name, never a path. When a download ends and belayterm is not in front (owner 2026-12-27: "after download can I be informed"), `src/main/download-notice.ts` shows a system notification naming the version only ("belayterm x.y.z is downloaded — Click to install it", or that it failed), and bounces the Dock icon once on macOS or flashes the taskbar entry on Windows and Linux; clicking it brings the window forward and, for a saved file, does what Open installer does. On Windows the app sets its installer's AppUserModelID so the notification can show. In front, the window's own notice is enough and nothing else happens. `open` (the notice's **Install (closes belayterm)**) opens the saved file with the system's handler and, once it has opened, quits belayterm after 1.5 s (`src/main/installer-open.ts`; owner 2026-12-27: the Finder and the Windows installer refused while belayterm was running). Quitting detaches, so every tmux session keeps running; if the installer did not open, belayterm stays. On Linux it shows the file in its folder (**Show in folder**), since an AppImage would start at once, and nothing quits; `browser` hands the installer's link to the browser, for when the download failed. The sums come from the same release, so they prove the file whole and as published, not who published it; signing will. Help → Check for Updates… runs it once by hand, and so does opening About while the check is on (About shows "Download x.y.z" or "You have the latest version"; with the check off it asks only on "Check now"). Switched off in Settings, it makes no request at all. Installing in place waits for signed, notarised builds (CLAUDE.md rule 4) |
| Logs | Never contain hostnames, usernames or key material |

### Host keys: fail-closed, trusted only by the user

The roadmap first put host-key handling in phase 5. It moved to phase 2, because the SSH
library accepts **any** host key when no verifier is supplied, and a phase that connects
without verifying would have shipped exactly the silent accept rule 5 of `CLAUDE.md` forbids.

- The key a server presents is checked against `~/.ssh/known_hosts` and `known_hosts2`
  (hashed names, `[host]:port`, wildcards, negation, `@revoked`).
- **Changed** and **revoked** keys block and raise a dialog whose only button is
  "OK — not connected". There is no "connect anyway".
- **Unknown** hosts also block, and a plain connect sends them nothing — not even a
  ProxyCommand runs. Trust on first use is a separate, explicit step (reviewed and approved
  by the owner, 2026-12-23):
  1. The sidebar row offers **Check identity and trust…**. Only that click contacts the host,
     for the key exchange alone, the way `ssh-keyscan` does: the verifier records the key and
     says no, so ssh2 stops before authentication: no user name, no agent, no key offered.
  2. Main, not the page, shows a **native** dialog with the key type and the SHA256
     fingerprint exactly as `ssh-keygen -lf` prints it, and how to check it on the server.
     Cancel is the default.
  3. Only on **Trust and connect**, and only if the fingerprint the page sent back is the one
     main holds and the key is still *unknown* (re-read from disk), main appends one plain
     line to `~/.ssh/known_hosts`, as `ssh` does when you answer "yes", and connects.
  A **changed** or revoked key is never offered: there is nothing to trust, only the block.
  `test/main/ssh-transport-posture.test.ts` pins where, what and when this can write.
- Every hop of a `ProxyJump` chain is verified separately, under its own name.

Known gaps, all of which fail closed (the host does not connect) rather than open:
`@cert-authority` host certificates and `CheckHostIP` are not implemented. A host whose
config sets `HostKeyAlias`, or a `UserKnownHostsFile` / `GlobalKnownHostsFile` other than the
defaults, is **refused** with its own reason: those change *which* key `ssh` would check, and
checking the default file instead could accept a key the user's `ssh` would not. A
`known_hosts` file over 8 MiB is skipped rather than read.

### Config directives that would run a command

`~/.ssh/config` can make `ssh` execute arbitrary shell: `ProxyCommand`, and `Match exec`.

- **`ProxyCommand` runs**, when — and only when — the user connects to that host. Phase 2
  first refused it; real fleets reach cloud machines through it (`aws ssm start-session`), so
  refusing it meant those hosts could not be used at all. It is run as `ssh` runs it:
  `$SHELL -c "exec <command>"` with `%h %p %r %n %u %d %%` expanded (any other token is
  refused, not guessed). The host key of whatever answers at the far end is still verified,
  and the check that a key is on record happens **before** the command is started. Its
  stderr is discarded, never logged. On macOS, an app opened from the Dock gets a minimal
  PATH, so the login shell's PATH is read once (only PATH) — the same thing VS Code and
  Cursor do. The config file it comes from is already refused if anyone but its owner can
  write to it. Not supported on Windows yet. All of this lives in
  `src/main/ssh/proxy-command.ts`, the only file in the SSH layer that starts a process.
- `ProxyJump` is supported, by chaining connections inside the main process.
- A `Match` block with `exec` (or any criterion we cannot evaluate: `localnetwork`, `tagged`,
  `command`, `version`, `sessiontype`) is never run and is treated as not matching for
  reading the config — but a host it might apply to is **refused** at connect time
  (`match-exec-unsupported`). Such a block often sets the very things that decide where and
  how to connect (`ProxyCommand`, `HostName`, `User`); connecting without it would mean
  connecting somewhere other than where `ssh` would.

**Keys:** authentication is still agent-only, and no private key file is ever opened. For
each `IdentityFile`, the `.pub` file beside it is read so that the agent's matching key is
offered **first** — and with `IdentitiesOnly yes`, alone — which is what `ssh` does. This
matters with a full agent: servers hang up after `MaxAuthTries` (6) wrong keys, so offering
a dozen keys in the agent's own order can fail on a host `ssh` reaches fine. When the named
key is not in the agent at all, the host says so ("add it with ssh-add") rather than a bare
"rejected". A key with no `.pub` beside it (typical of AWS `.pem` files) has its public half
worked out by `/usr/bin/ssh-keygen -y` (every platform but Windows; the system tool reads the
file the user named, belayterm takes only the public line). A host that names no key prefers
`ssh`'s defaults, `~/.ssh/id_{rsa,ecdsa,ecdsa_sk,ed25519,ed25519_sk}`, matched by their `.pub`
files only — they are not loaded or derived, since the user did not point at them. A server
hanging up mid-login ("Too many authentication failures") is reported as a rejected key, not
a failed handshake. All three were found on 2026-12-23 against a real fleet with 24 keys in
the agent.

When such a host is refused and the agent holds none of those defaults, the reason says so
("your default SSH key is not loaded in your SSH agent"), not "the key your config names", and
offers **Use my default key…** (RTM F-06a, found 2026-12-28: a host worked in Terminal, which
reads `~/.ssh/id_ed25519` from disk, and failed in belayterm after a restart emptied the agent).
Clicking it is the user pointing at the key: main shows the files in its own native dialog, and
on a yes remembers the host (preferences, `defaultKeyHosts`; nothing in `~/.ssh` changes). From
then on, while the host's config still names no key, its default keys that have a `.pub` are
treated as named and loaded into the agent by `ssh-add` on each connect, exactly as above;
belayterm still never opens the private key. Where there is no key loader (Windows and Linux,
for now) the sidebar says which `ssh-add` command to run instead.

Other deliberate limits of the phase-2 reader: `IdentityAgent` is honoured; `%`-tokens in `Include`
paths and `[...]` glob classes are not expanded; a config file with unsafe ownership or
permissions is refused, as OpenSSH refuses it.

**Stated plainly in the README:** this app can reach every host you add to it. Install it from
source or a signed release, and read the IPC surface if you are handling production access.

---

## 7. Testing

- **Parsers get fixture-based unit tests** — `~/.ssh/config` (including `Include`, `Match`,
  `ProxyCommand`), tmux format output, and the control-mode protocol. Fixtures captured from
  a **real tmux**, never hand-written. The same rule applies to SSH: the expected resolution
  of every fixture host is the recorded output of a real `ssh -G`, and `known_hosts` lookups
  are the recorded output of a real `ssh-keygen -F`.
- **SSH integration tests run against a real `sshd` in Docker** (`npm run test:integration`),
  including a jump host and a server whose key has changed.
- **Integration tests run against real tmux in Docker.** A mocked multiplexer proves nothing.
- **A manual pre-release checklist** for the things automation cannot judge: does a 10,000-line
  scrollback stay smooth, does ⌘C/Ctrl-C do the right thing, does the app survive the host
  going away mid-session.

---

## 8. Roadmap

| Phase | Outcome |
|---|---|
| 0 | This document reviewed and agreed |
| 1 | Skeleton: window, menus, About, strict CSP, CI building both platforms |
| 2 | ssh-config parsing + host list + connect via agent, **with host-key verification** (§6) |
| 3 | Session discovery and the sidebar, plus **starting a new session** (moved up from the second release: it is what a user does first on a host with none) |
| 3½ | **Settings** (Preferences…, ⌘,, or ⚙ in the sidebar): Dark / Light / Same as system, and every connection with its address, user, port, route (direct, via jump hosts, proxy command), key file name and status — read-only, from `~/.ssh/config` |
| 4 | Control-mode attach, tabs, xterm.js — **UI guidance: see [`UI-PHASE4-BRIEF.md`](UI-PHASE4-BRIEF.md)** (terminal theming + bundled fonts). *Done so far:* attach, tabs following tmux's windows, new/kill window, detach/kill session, Tokyo Night (dark) and Tokyo Night Day (light) from the tokens, JetBrains Mono + Inter bundled. *Next:* the remaining schemes and a picker in Settings |
| 4½ | **Keys like Terminal (macOS):** a key the config names is loaded into the agent from the Keychain, or with a native passphrase prompt (§6) |
| 5 | Detach/kill semantics; any in-app flow for accepting a new host key; **adding a host by hand** (§4.2), and — wanted by the user, 2026-12-23 — **AI-assisted host setup**. Both must leave `~/.ssh/config` the source of truth and never take a key or passphrase into belayterm |
| 5½ | **Hosts in Settings, editable** — asked for by the user, 2026-12-23, "something like how Cursor shows it". One place listing every host, from `~/.ssh/config` and the files it includes as well as the ones belayterm added, each opening into an editor of its fields. To decide before building: hosts in `belayterm.conf` are belayterm's own and can be edited in place; a host in the user's own `~/.ssh/config` is today never rewritten (§6, "Writing to `~/.ssh`"), so editing one means either a reviewed, backed-up, line-preserving edit of that block, or "move it to belayterm.conf" with the user's yes. Either is a change to §6 and its posture test, made deliberately, not as a side effect |
| 5¾ | **Start and stop cloud servers** (user, 2026-12-24): AWS first, through the user's own CLI, opt-in per host (§6 "Cloud servers"). *Done (AWS):* Settings → Cloud servers, the server's state and Start in the sidebar, Start / Stop… / Check in the host menu. *Next:* Google Cloud (`gcloud compute instances start/stop`) and Azure (`az vm start/deallocate`) the same way |
| 6 | Harden, document, MIT licence, publish |
| 7 | **Agent work** — agreed with the user 2026-12-23, in this order: (a) agent status per window (§5) — *done*; (b) a quiet "waiting for you" notification, never an interrupting one (§5's honesty constraint) — *done*, as the app icon's badge; (c) **session journal**: each window's output saved on the host, in the session's project folder, by tmux's own `pipe-pane`, so it outlives belayterm and the laptop — *done*: a Journal switch in the session header, off by default; on, each pane writes to `<its folder>/.belayterm/journal/<session>-<window>.<pane>-<date>.log` and tmux keeps writing after a detach; panes and windows made later, from anywhere, are journalled by two session hooks. The switch says only what tmux reports (`#{pane_pipe}`), and "2 of 3" when a pane is not writing. Raw output, escape codes and all: `less -R` reads it; a clean-text copy is the snapshot's job (d); (d) **snapshot** of scrollback and layout on demand and on detach, so a session can be *recreated* after a host reboot — the layout and the record, never the processes, and the UI says so; (e) search across scrollback; (f) reconnect on wake — *done*: a dropped connection is retried by itself (after 2, 5, 10, 30 s, then every minute, for up to 15 minutes), at once on waking from sleep, and only for failures a retry can cure — never past a host-key or login refusal; Disconnect stops it. The open session is opened again once the host is back, once per drop, and not if the user disconnected or picked something else meanwhile. It reattaches to the session tmux kept running; it recovers nothing tmux did not keep; (g) session templates (project folder + window layout); (h) per-host colours; (i) starting a stopped cloud server from the sidebar — last, because it needs cloud credentials, which §6 keeps out of belayterm today |

---

## 9. Open questions for review

