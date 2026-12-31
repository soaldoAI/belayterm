<p align="center"><img src="docs/images/icon.png" width="128" height="128" alt="belayterm icon: a climbing carabiner around a terminal prompt"></p>

<h1 align="center">belayterm</h1>

<p align="center"><strong><em>Every session, safely on belay.</em></strong></p>

**Your tmux sessions on every SSH host, in one window — built for long-running AI coding agents.**

## What is belayterm?

A desktop app for people who run work, and AI coding agents, in **tmux on remote servers**.

- **Every server in one window.** It reads the hosts in your `~/.ssh/config` and lists the
  tmux sessions on each one, grouped by project folder.
- **One click to open any session** in a real terminal, with a tab for each tmux window.
  Closing a tab only detaches: your work keeps running on the server.
- **Knows what your agents are doing.** Claude Code, Codex, Aider and others: which are
  working, which finished, which failed, and which have **stopped to wait for you**. With
  optional AI, it can also summarise what happened while you were away.
- **Starts agents for you.** Say what you want done, and Claude Code, Codex or Gemini starts on
  your server, in its own branch if it is a git project, with a board that shows how it is going.
- **Keeps keys out of the chat.** Send an API key straight to your project's `.env` on the
  server, instead of pasting it to an agent.
- **Security first.** It never stores your passwords or private keys, sends nothing about you
  anywhere, and refuses to connect to a server whose identity has changed.
- **Free and open source** (MIT), for macOS, Windows and Linux.

![belayterm: AI agents as cards in the columns To do, Working, Needs you, Ready to check and Done, with the open session in a terminal under them](docs/images/main-window.png)

## ⬇ Install belayterm

| Your computer | Download | |
|---|---|---|
| **Mac** with an Apple chip (M1 or later) | [**belayterm for Mac (Apple silicon)**](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-mac-arm64.dmg) | Open it, drag belayterm to Applications |
| **Mac** with an Intel chip | [**belayterm for Mac (Intel)**](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-mac-x64.dmg) | The same |
| **Windows** 10 or 11 | [**belayterm for Windows**](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-windows-setup.exe) | Run it; if Windows warns, **More info → Run anyway** |
| **Linux** (Ubuntu, Debian) | [**belayterm .deb**](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-linux-amd64.deb) | `sudo apt install ./belayterm-linux-amd64.deb` |
| **Linux** (any) | [**belayterm AppImage**](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-linux-x86_64.AppImage) | Make it executable and run it |

Not sure which Mac you have? Apple menu → **About This Mac**: "Chip: Apple M…" means Apple
silicon. The first time a Mac opens it, macOS says it "could not verify" the app: click
**Done**, then **System Settings → Privacy & Security → Open Anyway** ([why](#install)).
Free and open source. [All releases](https://github.com/soaldoAI/belayterm/releases) ·
[full install guide](#install).

### ✨ New in 0.1.28

- **A dashboard of all your agents:** each agent on your connected servers is a card in To do,
  Working, Needs you, Ready to check or Done. Cards move by themselves; only you mark work done.
- **A smaller terminal under it:** drag it taller, give it the whole window, or hide it.
- **To do:** write a task down now and start it later.

Recently added: belayterm asks Claude Code itself whether it needs you, instead of guessing
(0.1.27), finding any folder on the server as you type (0.1.26), and
[Send a secret](#for-ai-coding-agents), which puts a key in your project's `.env` without it
passing through an AI agent's chat (0.1.25).
[All release notes](https://github.com/soaldoAI/belayterm/releases).

tmux keeps your work alive on the server when your laptop sleeps. belayterm is about *seeing*
and *reaching* that work.

### 🔒 Why you can trust it with your servers

| | belayterm |
|---|---|
| **Your keys and passwords** | SSH keys and passwords are never stored and never logged. Logins go through your own SSH agent and `~/.ssh/config`, exactly as `ssh` does. If you switch on Claude for AI help, its API key is kept in your system keychain. |
| **A server that changed its identity** | A loud, blocking stop — never a silent "accept". New servers are trusted only after you see and approve their fingerprint. |
| **Telemetry, accounts, cloud** | None. No sign-up, no tracking, no sync. The one request it makes by itself is to GitHub, to see whether there is a newer version — and you can switch that off. AI help is off until you set it up. |
| **Code that runs** | Only what ships in the app. No scripts from the internet, a strict Content Security Policy, and the window that draws your terminal has no access to your files or system. |
| **What it does on your servers** | Lists and opens tmux sessions, and does what you press a button for, such as starting an agent. Closing a tab *detaches* by default, so your work keeps running; anything destructive asks first. |
| **Can you check all this?** | Yes. It is MIT-licensed open source, and every one of these rules is enforced by automated tests on every build. See [Security](#security). |

> **Status: early (0.1).** Remote sessions, local terminals, agent status, agent tasks,
> journals, reconnect, and adding hosts from inside the app work today. See
> [What's coming](#whats-coming) for what is next.

---

## Contents

- [Why belayterm](#why-belayterm)
- [Features](#features)
- [Install](#install)
- [Before you connect: what your hosts need](#before-you-connect-what-your-hosts-need)
- [Adding a host](#adding-a-host)
- [Getting started](#getting-started)
- [Troubleshooting](#troubleshooting)
- [Security](#security)
- [Build from source](#build-from-source)
- [What's coming](#whats-coming)
- [Contributing](#contributing)
- [Support the project](#support-the-project)
- [About the author](#about-the-author)
- [Licence](#licence)

---

## Why belayterm

If you run coding agents on remote machines, you probably live like this: several servers,
several tmux sessions on each, an agent in some of the windows — and no way to know which
agent is busy and which has been sitting at a question for twenty minutes, short of attaching
to each one and looking.

In December 2026 we looked for a desktop app that solves this and found none that is
maintained. The dedicated tmux GUIs were days old or archived. iTerm2's excellent tmux
integration is macOS-only and talks to one server at a time. belayterm aims to be the
maintained, cross-platform, auditable one.

## Features

### Hosts and connections
- **Zero setup.** Every host in your `~/.ssh/config` appears in the sidebar, in the same order,
  with its jump hosts, proxy commands and port settings honoured.
- **Edit any host in Settings.** Edit a host from your own `~/.ssh/config` and belayterm first asks to
  copy it into its own file, `~/.ssh/belayterm.conf`, then edits that copy. Your `~/.ssh/config` is not changed.
- **Your own order.** Move a host up or down from its right-click menu (or Alt+↑ / Alt+↓),
  or use **Sort** at the top of the list: your order, connected hosts first, or by name A–Z. Drag the edge of the
  Hosts column to make it wider when names are cut off. Your `~/.ssh/config` is never touched.
- **Add a host in a few clicks** — a plain server, a jump host, AWS Session Manager or Google
  Cloud IAP — or paste in what an AI assistant wrote for you. It is written as ordinary SSH
  config, so `ssh` and your other tools see it too. [More](#adding-a-host).
- **Your SSH agent does the authentication.** belayterm never stores keys or passwords.
  On macOS, if a host's key is not in the agent yet, belayterm asks the system's own `ssh-add`
  to load it — from your Keychain, or with the macOS passphrase dialog — exactly as Terminal
  would.
- **Show all your hosts, or only the ones you pick.** On first start belayterm asks; change it
  any time in Settings. Hiding a host changes nothing in `~/.ssh`.

  <img src="docs/images/host-choice.png" width="520" alt="First start: show all hosts, or choose">

- **Test any host, or all of them, from Settings.** Each test logs in and out again and says
  *Works*, or why not, in plain words.
- **Edit and remove hosts you added**, from Settings. Each change shows the entry before and
  after, and a backup is saved first. Your own `~/.ssh/config` is never rewritten.

  ![Settings → Connections: Show, Test and the reason a host fails, in words](docs/images/settings-connections.png)

- **Clear connection states** — connected, connecting, not connected, failed, offline — each
  with a symbol *and* a word, and a plain-language reason when something goes wrong.
- **Reconnects by itself.** A dropped connection is retried (after 2, 5, 10, 30 seconds, then
  every minute, for up to 15 minutes), straight away when your computer wakes from sleep, and
  the session you had open is opened again once the host is back. It never retries past a
  refused login or a host-key problem.

### tmux sessions
- **Every session on every connected host, in one sidebar.** Offline hosts stay listed rather
  than disappearing.
- **Grouped by project folder.** Sessions started in different folders are listed under each
  folder (`~/projects/api`, `~/projects/web`), so twenty agent sessions stay findable.
- **Start a new session** on any host from the sidebar or the host's right-click menu.
- **Open a session in a real terminal**, using tmux's own control mode: each tmux window is a
  tab. Add, close and rename tabs (double-click a tab); the tabs follow what tmux does, even
  when you change things from another terminal.
- **Keeps a shared session's size.** Opening a session on a laptop does not shrink it in the bigger
  window where it is already open; one click fits it to this window instead.
- **Sessions by folder.** Each host lists its folders, then the sessions started in each. The **+**
  on a folder starts a new session there; **New session with a name…** takes any folder, and finds it on
  the server as you type. Drag a
  session to another folder group, or add an empty group of your own: only the list changes, on
  this computer, never the session on the server.
- **See a paste before it is sent.** Pasted text waits in a small box, where you can check and edit
  it; Enter sends it. belayterm then says how much it pasted, so a paste into a password prompt is
  not a guess. Settings → Pasting turns it down to multi-line pastes only, or off.
- **Paste pictures** into a session (⌘V, or Ctrl+V), or **drag and drop** a PNG or JPEG onto
  it. The picture is saved on the server, in `~/.belayterm/pastes/` where only you can read
  it, and its path is pasted where you are typing, so an AI agent like Claude Code running
  there can look at it. A dropped file's name and location on your computer are not sent.
- **Links open on your computer.** ⌘-click a link a session prints (Ctrl-click on Windows and
  Linux) and it opens in your own browser, in front — a sign-in link from a tool on the server,
  say. Only web links; one belayterm did not see printed asks you first.
- **Detach and Kill are never confused.** Closing, quitting, reloading or a crash always
  *detaches* — your session keeps running on the server. Killing a session is a separate,
  confirmed action.
- **Tokyo Night** colour scheme in dark and light, with JetBrains Mono and Inter bundled.
  Dark, Light or Same as system, in Settings.
- **This computer's CPU and memory** at the bottom of the sidebar, so a slow laptop is not
  mistaken for a slow server. Switch it off in Settings.

- **A terminal panel that follows the host**, under the session, like Cursor's. Press Ctrl+\`
  (or Terminal in the sidebar): with a session open you get a shell on that session's host,
  over the connection belayterm already has; with none, your own shell on this computer. Move
  to another host and the panel shows that host's terminals, keeping the others running;
  moving never opens anything by itself. **+ host** or **+ This computer** for more, drag its
  top edge to resize. Hide it and the session gets the full height again. Closing a terminal
  tab ends that shell: it is a plain shell, not a tmux session.

### Cloud servers
- **Start and stop your AWS servers from the sidebar**, without the AWS console. A stopped
  server shows **Start server**; right-click for **Stop server…** and **Check server status**.
- Uses the **AWS CLI you already have**, with its own sign-in. belayterm stores no cloud keys,
  and can only start, stop and check a server: never create, delete or resize one.
- **Off until you switch it on**, one host at a time: right-click the host → Allow Start/Stop,
  or Settings → Cloud servers. When a connection fails because the server looks stopped, the
  host's row offers it too. Stop always asks first, because it ends the server's tmux sessions.
- To limit it further, give your AWS sign-in only `ec2:DescribeInstances`,
  `ec2:StartInstances` and `ec2:StopInstances`, for servers tagged `belayterm=yes`.
  Google Cloud and Azure are next.

### For AI coding agents
- **Agent status for every window**, shown in the sidebar:

  | | |
  |---|---|
  | ● running | printed something in the last 30 seconds |
  | ◆ awaiting you | Claude Code says it asks you something; for others, a guess: quiet for a minute with a question or input prompt on screen |
  | ■ stopped | Claude Code says it has ended its turn and asks nothing |
  | ✓ finished | the program exited successfully |
  | ✕ failed | the program exited with an error |
  | ○ idle shell | just a shell prompt |

  It is a hint, not a certainty, and the app says so: it never interrupts you and never answers
  an agent for you.
- **"Waiting for you" badge.** The number of windows awaiting you, across all connected hosts,
  is shown on the app icon (the Dock on macOS). No pop-ups, no sounds.
- **Session journal.** One switch records everything each pane prints to a file **on the
  server**, inside the project folder (`.belayterm/journal/`, ignored by git, private to your
  user, capped at 128 MiB a file). tmux keeps writing after you detach or close your laptop,
  so you can read later what an agent did overnight. Off by default.
- **Agent bridge (MCP), read-only.** Let your own agents (Claude Code, Codex, Gemini CLI, Grok
  Build, Cursor or any MCP tool) see your sessions: which windows are running or waiting for
  you, and the last lines on screen, with secrets blanked out. In **Settings → Advanced →
  Agent bridge**, pick your agent and press **Connect**: belayterm adds itself to it. Then ask
  your agent "what happened while I was away?" (or use its `while_away` prompt): it runs on your
  agent's own subscription, no API key needed. It is for programs on this computer
  only (127.0.0.1, with a token, and never for web pages), belayterm asks you before each new
  agent reads anything, and it can never type, connect, start, stop or change anything. Off by
  default.
- **AI settings: Claude or a model on this computer.** Choose who answers belayterm's AI help
  in **Settings → AI**: Claude with your own Anthropic API key, or a model in Ollama or LM
  Studio on this computer (nothing leaves it). belayterm reads the key from the clipboard
  itself, checks it, keeps it in your system keychain and clears the clipboard; the window
  never sees it. Pick Opus 5.6, Sonnet 5.6 or Haiku 5.5, and a monthly spend limit that
  belayterm enforces before each request. Secrets are blanked out before anything is sent,
  and AI only ever suggests: it never types, runs or changes anything. Off by default.
- **A dashboard of all your agents.** Every AI agent running in tmux on your connected servers is a
  card: Working, Needs you, Ready to check, Done. Cards move by themselves, and a click opens the
  agent's window in the terminal below, which you can resize, hide or give the whole window. Only
  you mark work done. What belayterm cannot know, it says: an agent that has gone quiet is "Silent",
  not "working".

- **Start a coding agent from one box.** Press **New task**, say what to do, press **Start**: Claude
  Code, Codex or Gemini runs in tmux on your server, in its own git branch and folder so two
  agents never edit the same files. The exact commands are shown first. Or **Put in To do** and
  start it later. belayterm adds no option that skips an agent's own permission questions. Don't
  put passwords in a task: they can be seen in the server's list of running programs.

- **Send a secret: keep keys out of the chat.** Copy an API key or password, press **Send a
  secret**, **Paste**, then **Send**. It goes over your SSH connection into the project's `.env`,
  readable only by your login, and is refused where git would commit it. belayterm never shows, saves or
  logs the value, and asks before replacing one that is there. Your clipboard then holds a line
  with only the key's name, to paste to your agent. An agent running as you can still read the
  file, so use test keys while developing.

  ![Send a secret: the name and where it goes are shown, never the value](docs/images/send-secret.png)

- **A warning before you paste a password or key to an agent.** belayterm stops, hides the text,
  and offers to send it safely instead. The check happens on your computer. It cannot recognise
  every password.
- **Needs attention.** One list of every window, on all your connected hosts, that may be
  waiting for you, has failed, or has just stopped or finished, with Open to go straight there. No AI
  needed. With belayterm in the background, a notification tells you (Settings →
  Notifications).
- **While you were away.** One button above a session asks your AI what happened in it: what
  each window did, what finished or failed, and what is waiting for you. You first see exactly
  what will be sent, with secrets blanked and server names, addresses and user names replaced;
  nothing goes until you press Send. Risky commands in the answer are flagged.

### Safety first
- **Host keys are always checked** against your `known_hosts`. A new server is trusted only
  after you have seen its fingerprint and clicked **Trust**. A changed key is a loud,
  blocking error with no "connect anyway" button:

  ![The changed-host-key warning](docs/images/host-key-changed.png)

- See [Security](#security) for the full list.

### Help built in
- **Help → belayterm Guide** explains every feature in plain words: Detach vs Kill, the
  journal, agent status, what to do when a host won't connect. It is searchable and works
  offline. **Help → Keyboard Shortcuts** lists every shortcut as your keyboard writes it.

  ![The belayterm Guide, searched for "journal"](docs/images/guide.png)

## Install

Click the download for your computer. These links always fetch the latest version;
older versions are on the **[Releases page](https://github.com/soaldoAI/belayterm/releases)**.

| Your computer | Download |
|---|---|
| Mac with Apple silicon (M1, M2, M3, M4 …) | **[belayterm-mac-arm64.dmg](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-mac-arm64.dmg)** |
| Mac with an Intel processor | **[belayterm-mac-x64.dmg](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-mac-x64.dmg)** |
| Windows 10 or 11 | **[belayterm-windows-setup.exe](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-windows-setup.exe)** |
| Linux — Debian, Ubuntu and derivatives | **[belayterm-linux-amd64.deb](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-linux-amd64.deb)** |
| Linux — any distribution | **[belayterm-linux-x86_64.AppImage](https://github.com/soaldoAI/belayterm/releases/latest/download/belayterm-linux-x86_64.AppImage)** |

Not sure which Mac you have? Apple menu → **About This Mac**: "Chip: Apple M…" means Apple
silicon; "Processor: Intel" means Intel.

### macOS

1. Open the `.dmg` you downloaded.
2. Drag **belayterm** into the **Applications** folder.
3. The first time only, macOS will say *"Apple could not verify 'belayterm' is free of
   malware…"*. That is because the app is not yet notarised by Apple
   (see [why](#why-the-installers-show-a-warning)). Click **Done**, then open
   **System Settings → Privacy & Security**, scroll to the bottom, click **Open Anyway** next to
   *"belayterm" was blocked*, and confirm. After that it opens normally.

   Or, in Terminal, once: `xattr -dr com.apple.quarantine /Applications/belayterm.app`

### Windows

1. Run `belayterm-windows-setup.exe`. It installs for your user only — no administrator
   rights needed — and adds belayterm to the Start menu.
2. If **Windows protected your PC** (SmartScreen) appears, click **More info → Run anyway**.
3. Make sure the **OpenSSH Authentication Agent** is running and holds your key — see
   [what your hosts need](#before-you-connect-what-your-hosts-need).

To uninstall: **Settings → Apps → belayterm → Uninstall**.

### Linux

**Debian / Ubuntu**

```sh
sudo apt install ./belayterm-linux-amd64.deb
```

Then start **belayterm** from your applications menu, or run `belayterm`.

**AppImage (any distribution)**

```sh
chmod +x belayterm-linux-x86_64.AppImage
./belayterm-linux-x86_64.AppImage
```

### Why the installers show a warning

The installers are not yet signed with a paid Apple or Microsoft certificate, and the Mac app
is not notarised by Apple, so your system cannot tell you who made them and asks you to
confirm. What *is* done:

- The macOS app carries an ad-hoc seal, so macOS can tell whether it has been altered.
- Every installer on the Releases page was built by GitHub Actions from the public source,
  then **installed, started and checked** on a real macOS, Windows and Linux machine before it
  was uploaded.
- Signing keys are never stored in GitHub. If you prefer, [build it yourself](#build-from-source).

## Before you connect: what your hosts need

belayterm uses what you already use for `ssh`. If `ssh yourhost` works in a terminal and
`tmux` is installed on the host, belayterm will work too. In detail:

1. **The host is in your SSH config.** belayterm lists every `Host` in `~/.ssh/config`
   (and the files it `Include`s). Add one with the **+** button in belayterm (see
   [Adding a host](#adding-a-host) below), or write it yourself:

   ```
   Host devbox
       HostName devbox.example.com
       User alice
   ```

2. **You trust the server's identity.** The first time, belayterm says it *has not seen this
   server before*. Click **Check identity and trust…**: belayterm shows the server's
   fingerprint, the same one `ssh` would show, and adds it to `~/.ssh/known_hosts` only when
   you click **Trust and connect**. (Or run `ssh devbox` once in a terminal and answer
   **yes**.) A server whose identity has **changed** is always refused, and never offered
   for trust.

3. **Your key is in an SSH agent.**
   - **macOS:** the agent runs by default. belayterm loads a key your config names with
     `IdentityFile` when it is needed. You can also add it yourself: `ssh-add ~/.ssh/id_ed25519`.
   - **Linux:** most desktops start an agent. Check with `ssh-add -l`; add your key with
     `ssh-add`.
   - **Windows:** in an administrator PowerShell, once:
     ```powershell
     Get-Service ssh-agent | Set-Service -StartupType Automatic
     Start-Service ssh-agent
     ```
     then, as yourself: `ssh-add $HOME\.ssh\id_ed25519`.

4. **tmux is installed on the host.** Tested against tmux 3.1c, 3.2a, 3.4 and 3.5a.
   (`sudo apt install tmux`, `brew install tmux`, `sudo dnf install tmux`, …)

## Adding a host

Click **+** at the top of the host list, **File → New Host…**, or **Add your first host**. Pick the kind of server,
fill in a few boxes, and belayterm shows the exact lines it will write before it writes them.

| Kind | Use it for | You fill in |
|---|---|---|
| **Server** | Anything with an address: a VPS, a home server, an Azure or Google Cloud VM with a public IP, a [Tailscale](https://tailscale.com) machine | Name, address, user, and optionally key file and port |
| **Via jump host** | A server you reach through another one (a bastion) | The same, plus the jump host |
| **AWS** | An EC2 instance through Session Manager, with no SSH port open | Instance id, region, AWS profile (optional), user |
| **Google Cloud** | A Compute Engine VM through IAP, with no public address | Instance name, project, zone, user |

What it writes is ordinary OpenSSH config, so the host also works in `ssh`, VS Code, Cursor
and every other SSH tool:

- New hosts go in **`~/.ssh/belayterm.conf`**, belayterm's own file. Your own
  `~/.ssh/config` is never edited, except that the first time belayterm adds one line at the
  top of it, `Include belayterm.conf`, after saving a backup copy beside it.
- belayterm asks you once more, in its own window, before writing anything.
- Keys are only *named* (for example `~/.ssh/id_ed25519`). belayterm never stores a key,
  passphrase or password.

**Not sure what to fill in? Ask an AI.** In the Add host window, open *Ask an AI*, copy the
request into Claude, ChatGPT or any assistant, and describe your server in your own words.
Paste its answer back, and belayterm fills in the boxes for you to check. It only accepts
what the templates above can express, so a pasted answer can't add anything a typed one
couldn't.

**Examples**, if you prefer to write `~/.ssh/config` yourself:

```
# A server with an address
Host web1
    HostName 10.0.0.42
    User alice
    IdentityFile ~/.ssh/id_ed25519

# Through a jump host
Host db1
    HostName 10.0.0.50
    User alice
    ProxyJump bastion

# AWS EC2 through Session Manager (works the same on macOS, Windows and Linux)
Host my-ec2
    HostName i-0123456789abcdef0
    User ubuntu
    ProxyCommand aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p --region ap-southeast-2 --profile my-profile

# Google Cloud through IAP
Host my-gce
    HostName my-instance
    User alice
    ProxyCommand gcloud compute start-iap-tunnel %h %p --listen-on-stdin --project=my-project-123 --zone=australia-southeast1-a
```

AWS hosts need the AWS CLI and Amazon's
[Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html)
on your computer; Google Cloud hosts need the `gcloud` CLI. On Windows, don't wrap a
ProxyCommand in `sh -c "…"`: Windows has no `sh`.

Passwords are not supported — keys through an agent only.

## Getting started

1. **Open belayterm.** Your hosts from `~/.ssh/config` are listed on the left, all
   "not connected". Nothing is contacted until you ask. No hosts yet? Click
   **Add your first host**.
2. **Connect:** click a host, or press its **▶** button. The dot turns green and the host's
   tmux sessions appear under it, each with its agent status.
3. **Open a session:** click it. It opens on the right, one tab per tmux window. Type as in any
   terminal. Scroll back with the mouse wheel. To copy, select with the mouse and press ⌘C on a
   Mac, or **Ctrl+C** on Windows and Linux; paste with ⌘V or **Ctrl+V**. Ctrl+C copies only
   while text is selected; with nothing selected it still stops the running program, as in any
   terminal. Ctrl+Shift+C / Ctrl+Shift+V and **right-click** work too: right-click copies the
   selection, or pastes when nothing is selected. In a program that takes the mouse (Claude
   Code in full screen, vim), hold **Shift** while you drag to select (**Option** on a Mac).
4. **Start a session:** **+ New session** under a connected host starts one straight away
   (`session-1`, `session-2`, …) and opens it. To name it, click its name in the header, or
   right-click it in the list → **Rename…**. To give the name first: right-click the host →
   **New session with a name…**. Names may use letters, digits, `_` and `-`.
   Tabs (tmux windows) rename the same way: double-click or right-click the tab.
5. **Record it (optional):** turn on **Journal** in the session's header to keep a log of
   everything printed, on the server.
6. **Leave it:** **Detach** closes it here and leaves it running on the server. **Kill…** ends
   it on the server, after asking you. Closing the window or quitting the app always detaches.
7. **Settings** (bottom of the sidebar, or ⌘, / Ctrl+,): appearance, update checks, and every
   connection: which to show, **Test**, and **Edit** for hosts you added.
8. **Stuck?** **Help → belayterm Guide** (or **Guide** at the bottom of the sidebar) explains
   every feature.

## Troubleshooting

| What you see | What to do |
|---|---|
| **Has not seen this server before** | Click **Check identity and trust…** under the host, compare the fingerprint if you can, and click **Trust and connect**. |
| **HOST KEY HAS CHANGED** | Do not work around it. Check with whoever runs the server. If the change is genuine (for example the server was reinstalled), run `ssh-keygen -R <host>`, connect once with `ssh` to accept the new key, then try again. |
| **No key in the agent / login refused** | `ssh-add -l` should list your key. If not, `ssh-add <path to key>`. On Windows, make sure the ssh-agent service is running (see above). |
| **tmux not installed** | Install tmux on the host. |
| **ProxyCommand: AWS credentials, profile or Session Manager plugin** | belayterm reads why the ProxyCommand stopped and says so. Install the [Session Manager plugin](https://docs.aws.amazon.com/systems-manager/latest/userguide/session-manager-working-with-install-plugin.html), and check `aws sts get-caller-identity --profile <profile>` works in a terminal. |
| **ProxyCommand: program not found** | The command your ProxyCommand runs (often `aws`) is not installed, or not on your PATH. |
| **Offline** | The host could not be reached (name, network, VPN, firewall). belayterm keeps retrying for 15 minutes after a dropped connection. |
| **A host I expected is missing** | Only `Host` entries with a plain name are listed (not wildcards like `Host *`). |
| **macOS: "Apple could not verify 'belayterm' is free of malware"** | Click Done, then System Settings → Privacy & Security → **Open Anyway**. Or run `xattr -dr com.apple.quarantine /Applications/belayterm.app` once. |

## Security

**belayterm can reach every host you give it.** It is built with that as the primary risk:

- **No stored secrets.** It uses your SSH agent. It never writes a key, passphrase or password
  to disk or to a log. SSH password logins are not supported at all. (An API key for AI help, if
  you add one, is kept in your system keychain.)
- **Send a secret** puts a key you copied into a project's `.env` on your server, so it need not go
  through an AI agent's chat. It goes over SSH, is never saved or logged by belayterm, and is refused
  where git would commit it.
- **Host keys are verified** against your `known_hosts`. Changed, revoked and unknown keys
  all block the connection. An unknown key is added only after you check its fingerprint in a
  system dialog and click **Trust and connect**; a changed one is never offered.
- **Writes to `~/.ssh` are few and shown first.** Adding a host appends to
  `~/.ssh/belayterm.conf` (and, once, adds an `Include` line to `~/.ssh/config` after a
  backup); trusting a server appends one line to `~/.ssh/known_hosts`. Each is shown to you in
  a system dialog the window itself cannot click. Nothing is ever deleted or rewritten.
- **A sandboxed window.** The interface has no Node.js and no file access
  (`sandbox`, `contextIsolation`, no `nodeIntegration`). Everything privileged happens in the
  main process, behind a small, enumerated set of channels (`src/shared/ipc.ts`), and every
  channel validates its input.
- **Only fixed commands on your hosts:** belayterm runs a small set of fixed command templates, and those it
  runs over SSH are all in one file you can read ([`src/main/tmux/commands.ts`](src/main/tmux/commands.ts)). Most are
  `tmux`; the rest save a pasted picture, start an agent task or write a `.env`. The only text
  placed in a command is checked first, such as a session name (letters, digits, `_`, `-`);
  folders, task text and secrets are sent as data, never as part of the command.
- **Config commands handled conservatively.** A host's `ProxyCommand` runs only when you
  connect to that host, as `ssh` would. `Match exec` is never run, and a host it might affect
  is refused rather than guessed at.
- **Hardened app.** Served from its own `app://` origin with a strict Content Security Policy;
  no remote code; Electron's run-as-Node, `NODE_OPTIONS` and debugger switches fused off; the
  app loads only its own integrity-checked archive.
- **No telemetry. No accounts. No cloud.** Logs never contain hostnames, usernames or IPs.
- **One update check, and you can turn it off.** Every four hours belayterm asks GitHub for the
  number of the latest release, sending nothing about you or your hosts. If there is a newer
  one, a notice offers **Download**: belayterm saves that release's installer for your system
  in your Downloads folder, checks it against the release's published SHA-256 sums, and deletes
  it if it does not match. Nothing installs by itself: **Install** is your click (on macOS and Windows it opens the installer and closes belayterm so it can be replaced; your sessions keep running on the servers). About
  shows whether you are up to date. Switch it off in
  **Settings → Updates**, or check by hand with **Help → Check for Updates…**.

Found a security problem? Please report it privately through GitHub's
**[Report a vulnerability](https://github.com/soaldoAI/belayterm/security/advisories/new)**
rather than in a public issue.

The full threat model is in [`docs/DESIGN.md`](docs/DESIGN.md) §6.

## Build from source

You need [Node.js](https://nodejs.org) 22 and git.

```sh
git clone https://github.com/soaldoAI/belayterm.git
cd belayterm
npm install
npm run build
npm start
```

| Command | What it does |
|---|---|
| `npm run dev` | Development mode with live rebuilds |
| `npm test` | Unit tests (about 2,600) |
| `npm run test:integration` | Against a real OpenSSH server and real tmux, in Docker |
| `npm run test:e2e` | The UI test: the built app in a real window, driven like a user would |
| `npm run lint`, `npm run typecheck` | Static checks |
| `npm run package` | Build installers for your own platform into `release/` |
| `npm run check-host -- <host>` | Diagnose one host from your config (connection, key, tmux) |

Built with Electron, TypeScript, React, [ssh2](https://github.com/mscdex/ssh2) and
[xterm.js](https://xtermjs.org). Every dependency has to justify itself; see `package.json`.

## What's coming

| Next | |
|---|---|
| Who's doing what | Every agent in one list: working, quiet, may need you, or finished |
| Agent activity | What each agent is doing now, and the commands it has used |
| Plan limits | How much of your agent's 5-hour and weekly limit is used, with a notice at 80% |
| Changes panel | The branch, changed files and diff beside the terminal |
| Snapshots | Save a session's layout and scrollback, to recreate it after a server reboot (the layout and the record, not the running programs) |
| Search | Across scrollback and journals |
| Connection doctor | Optional AI help with why a host won't connect |
| Session templates | A project folder and window layout, started in one click |
| More colour schemes, per-host colours | A picker in Settings, and a way to tell production from staging at a glance |
| Google Cloud and Azure servers | Start and stop them the same way as AWS servers, with `gcloud` and `az` |

The full roadmap is in [`docs/DESIGN.md`](docs/DESIGN.md) §8.

## Contributing

Issues and pull requests are welcome. Before writing code, please read
[`docs/DESIGN.md`](docs/DESIGN.md) — it holds the feature set, the wireframes and the security
model — and [`CLAUDE.md`](CLAUDE.md), the project's working agreement. In short:

- TypeScript strict; the window gets no Node; every IPC handler validates its input.
- Anything that parses (ssh config, tmux output) is tested against **real** captured output.
- Integration tests run against a real tmux and sshd, never a mock.
- Every bug fix comes with a test named after the symptom.
- No real hostnames, IPs or usernames in code or tests — use `example.com`, `10.0.0.x`, `alice`.

## Support the project

belayterm is free and always will be — no paid tiers, no accounts. If it saves you time, a
donation helps keep it maintained. A donation link is coming soon; until then, a star on
GitHub and a bug report are the best support.

## About the author

belayterm is built and maintained by **Sohan Domingo** ([@soaldoAI](https://github.com/soaldoAI)), founder, CEO and VP of Software Development. He has deep experience in solution and technical architecture, founding companies and leading teams, and now builds tools for AI-assisted software development.

## Licence

[MIT](LICENSE)
