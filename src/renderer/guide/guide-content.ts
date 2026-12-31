/**
 * The belayterm Guide (RTM F-57): every feature in plain words, shipped inside the app so it
 * works offline and matches the version installed. It is written once and used three times:
 * Help → belayterm Guide, the website's docs later, and the source the AI release answers
 * "what does journal do?" from (F-57a).
 *
 * Plain text only: nothing here is HTML, so nothing here can run. Keep it true to the app; a
 * guide that describes something the app does not do is a bug like any other.
 */

export type GuideBlock = { kind: 'p'; text: string } | { kind: 'list'; items: readonly string[] };

export interface GuideSection {
  id: string;
  title: string;
  /** Words people might search for that the text does not use. */
  keywords: readonly string[];
  blocks: readonly GuideBlock[];
}

const p = (text: string): GuideBlock => ({ kind: 'p', text });
const list = (...items: string[]): GuideBlock => ({ kind: 'list', items });

/** The id of the generated shortcuts page, which has no blocks of its own. */
export const SHORTCUTS_SECTION = 'shortcuts';

export const GUIDE_SECTIONS: readonly GuideSection[] = [
  {
    id: 'start',
    title: 'Getting started',
    keywords: ['intro', 'overview', 'what is', 'tmux', 'ssh config', 'agent'],
    blocks: [
      p('belayterm opens, watches and keeps the tmux sessions on your servers. Your sessions live on the server, inside tmux, so they keep running when you close belayterm, lose Wi-Fi or shut the laptop.'),
      p('It reads the hosts you already have in ~/.ssh/config, and logs in with your SSH agent, the same way the ssh command does. belayterm never stores keys or passwords.'),
      list(
        'Click a host (or press ▶) to connect. Its tmux sessions appear under it.',
        'Click a session to open it. Each tab is one tmux window.',
        'Detach when you are done: the session keeps running on the server for next time.',
      ),
    ],
  },
  {
    id: 'hosts',
    title: 'Hosts and what their dots mean',
    keywords: ['status', 'state', 'dot', 'colour', 'color', 'legend', 'offline', 'failed', 'idle'],
    blocks: [
      p('Each host shows a symbol and a word, so colour is never the only clue:'),
      list(
        '○ not connected: nothing has been asked of it yet. belayterm contacts no server until you ask.',
        '◌ connecting: an attempt is under way.',
        '● connected: logged in, and the server’s identity checked.',
        '✕ failed: belayterm reached it and the answer was no, for example a key it would not accept, or a changed server identity.',
        '⊘ offline: it could not be reached: the name was not found, it refused, or it timed out.',
      ),
      p('A failed or offline host says why, in words, under its name, and in Settings → Connections.'),
    ],
  },
  {
    id: 'trust',
    title: 'First connection, and server identity',
    keywords: ['host key', 'fingerprint', 'known_hosts', 'trust', 'changed', 'security warning', 'man in the middle'],
    blocks: [
      p('The first time you connect to a server, belayterm asks you to check its identity (its host key fingerprint) before trusting it. Trusting it adds one line to ~/.ssh/known_hosts, exactly as answering “yes” to ssh does.'),
      p('If a server you trusted before shows a different identity, belayterm refuses to connect and shows HOST KEY HAS CHANGED in red. That can mean the server was reinstalled, or that someone is in the way. belayterm never accepts it for you: check with whoever runs the server, then fix ~/.ssh/known_hosts yourself.'),
    ],
  },
  {
    id: 'choose',
    title: 'Choosing which hosts to show',
    keywords: ['hide', 'show', 'filter', 'sidebar', 'first start', 'too many hosts'],
    blocks: [
      p('On first start belayterm asks whether to show every host in your SSH config, or only the ones you pick. Change it any time in Settings → Connections: tick Show for each host, or press Show all.'),
      p('Hiding a host changes nothing in ~/.ssh: ssh and other tools still see it. A host you add in belayterm is always shown.'),
    ],
  },
  {
    id: 'order',
    title: 'Putting hosts in your own order',
    keywords: ['move host', 'reorder', 'sort', 'up', 'down', 'connected first', 'wider', 'narrower', 'resize sidebar', 'column width'],
    blocks: [
      p('Right-click a host and choose Move up or Move down, or press Alt+↑ and Alt+↓ in the host list. belayterm remembers the order.'),
      p('Sort, above the host list, chooses how hosts are listed: Your order (the one Move up and Move down set), Connected first (every connected host at the top and the rest below a line; while your pointer is in the list, nothing jumps around under it), or Name A–Z. Sorting never changes your saved order.'),
      p('Drag the edge between the host list and the session to make the list wider or narrower. Double-click the edge to put it back.'),
    ],
  },
  {
    id: 'add',
    title: 'Adding a host',
    keywords: ['new host', 'add server', 'aws', 'ec2', 'google cloud', 'gcp', 'jump host', 'bastion', 'ai', 'paste', 'session manager', 'iap'],
    blocks: [
      p('Press + above the host list, or File → New Host…. Pick the kind of server and fill in a few boxes: a plain server, one reached through a jump host, an AWS EC2 instance through Session Manager, or a Google Cloud VM through IAP. The form shows the exact lines it will add.'),
      p('Not sure what to fill in? Open “Ask an AI”, copy the request into any AI assistant, describe your server, and paste its answer back. belayterm fills in the boxes for you to check. It accepts only what the form itself could write.'),
      p('Hosts you add go in ~/.ssh/belayterm.conf, belayterm’s own file. The first time, one line (Include belayterm.conf) is added to the top of ~/.ssh/config, after a backup copy is saved, so ssh and other tools see these hosts too. belayterm asks before writing anything.'),
    ],
  },
  {
    id: 'edit',
    title: 'Editing and removing hosts',
    keywords: ['change host', 'rename host', 'delete host', 'remove server', 'edit address', 'port', 'user'],
    blocks: [
      p('In Settings → Connections, every host has an Edit button. It opens the same form, filled in. Save shows the entry before and after, and changes nothing until you agree. Remove host takes the entry out the same way.'),
      p('For a host from your own ~/.ssh/config, Edit first asks to copy it into ~/.ssh/belayterm.conf, then edits the copy. Your ~/.ssh/config is never changed: its entry stays, and the host is marked “also in your ~/.ssh/config”. Remove the copy and the host goes back to that entry. A host using settings the form cannot edit, such as port forwarding, has no Edit: change it in the file itself.'),
      p('A backup of ~/.ssh/belayterm.conf is saved before every change, and only that one entry changes.'),
      p('A connected host can have its details changed (used the next time you connect), but disconnect it before renaming or removing it.'),
    ],
  },
  {
    id: 'test',
    title: 'Testing connections',
    keywords: ['test all', 'check hosts', 'does it work', 'diagnose', 'troubleshoot connection'],
    blocks: [
      p('Settings → Connections has Test on every host, and Test all. A test logs in and out again, then says “Works”, or why not in plain words. Test all checks three hosts at a time.'),
      p('A host that was already connected stays connected.'),
    ],
  },
  {
    id: 'cloud',
    title: 'Starting and stopping cloud servers',
    keywords: ['aws', 'ec2', 'start server', 'stop server', 'cloud', 'power on', 'turn off', 'save money', 'instance'],
    blocks: [
      p('belayterm can start and stop an AWS server (an EC2 instance) that you reach through AWS Session Manager, so you do not need the AWS console. It uses the AWS CLI already on your computer, with its own sign-in. belayterm stores no cloud keys, and can only start, stop and check a server: never create, delete or resize one.'),
      p('It is off until you switch it on, one host at a time: right-click the host → Allow Start/Stop for this server, or use Settings → Cloud servers, which lists every AWS host and turns it off again. If connecting to an AWS host fails the way a stopped server fails, its row offers Allow Start/Stop there. That section appears only when one of your hosts is an AWS server. Without the AWS CLI it says what to install instead.'),
      list(
        'A switched-on host shows its server’s state in the host list, such as “server stopped”, with a Start server button.',
        'Right-click the host for Start server, Stop server… and Check server status.',
        'Stop always asks first. Stopping a server ends everything running on it, including its tmux sessions, which do not come back when it starts again. Its disk is kept.',
        'A server that has just started can take a minute before it accepts connections.',
      ),
      p('To let belayterm do no more than this, give your AWS sign-in only ec2:DescribeInstances, ec2:StartInstances and ec2:StopInstances, limited to servers tagged belayterm=yes. Google Cloud and Azure are planned.'),
    ],
  },
  {
    id: 'sessions',
    title: 'Sessions and project folders',
    keywords: ['tmux session', 'new session', 'folder', 'project', 'group', 'rename session', 'move session', 'folder group', 'new folder', 'drag session'],
    blocks: [
      p('Under a connected host are its folders, and under each folder the tmux sessions started in it, such as ~/projects/api. Click a session to open it. Sessions tmux gave no folder for go under Other.'),
      list(
        '+ next to a folder starts a new session in that folder and opens it.',
        '+ New session under the host starts one in your home folder.',
        'Right-click the host → New session with a name… lets you name it and give any folder, such as ~/projects/web.',
        'In any Folder box, type a path such as ~/pro and matching folders on the server drop down; Tab completes it, as in a shell. Type part of a name, such as web, to search for it.',
      ),
      p('Rename a session by clicking its name at the top, with F2 in the host list, or with Session → Rename Session….'),
      p('You can arrange the folder groups yourself. This changes only how belayterm lists sessions, on this computer: tmux cannot change where a session started, so the session and everything running in it stay as they are.'),
      list(
        'Drag a session onto another folder group, or right-click it → Move to folder group…. Choose Where it started to put it back.',
        'Right-click the host → New folder group… adds an empty group, such as ~/projects/next. Nothing is created on the server.',
        'Right-click a group you made → Remove folder group, once it is empty.',
      ),
    ],
  },
  {
    id: 'tabs',
    title: 'Tabs',
    keywords: ['window', 'tmux window', 'new tab', 'rename tab', 'close tab', 'size', 'small screen', 'laptop', 'shrink', 'fit', 'resize', 'two computers'],
    blocks: [
      p('Each tab is a tmux window in the open session. Press + on the tab bar, or Session → New Window, for another. Double-click a tab, right-click it, or press F2 to rename it.'),
      p('If the session is also open in a bigger window, such as a terminal on your large screen, it keeps that size and this window scrolls instead, so opening it on a laptop does not squash it there. Press Fit to this window to make it fit here; that makes it smaller in the other window too. When the bigger window closes, the session takes this window\'s size.'),
    ],
  },
  {
    id: 'detach',
    title: 'Detach or Kill: closing without losing work',
    keywords: ['close', 'quit', 'end session', 'stop', 'lose work', 'difference between detach and kill'],
    blocks: [
      p('Detach closes the session here and leaves it running on the server, with everything in it. Open it again any time, from this computer or another. This is the safe choice, and what closing the window does by default.'),
      p('Kill ends the tmux window or session on the server, and every program running in it. It cannot be undone, so belayterm always asks first and names what will end.'),
      p('Disconnecting a host or quitting belayterm only detaches. Your sessions keep running.'),
    ],
  },
  {
    id: 'agents',
    title: 'Agent status: which sessions need you',
    keywords: ['claude code', 'codex', 'aider', 'ai agent', 'awaiting', 'waiting', 'badge', 'taskbar', 'dock', 'number', 'notification', 'running', 'finished', 'stopped', 'ready to check'],
    blocks: [
      p('belayterm watches each tmux window of a connected host and shows a hint next to it:'),
      list(
        '● running: printed something in the last 30 seconds.',
        '◆ awaiting you: quiet for a while, and the last lines look like a question. A guess, not a fact, except for Claude Code (below).',
        '■ stopped: the agent has ended its turn and asks nothing.',
        '✓ finished: the program ended successfully.',
        '✕ failed: the program ended with an error.',
        '○ idle shell: just a shell, with nothing running.',
      ),
      p('Claude Code tells belayterm itself whether it is working, has stopped, or waits for your permission or an answer. This needs a recent Claude Code on the server and nothing to set up; no AI is asked and nothing is changed. For other agents and older versions, belayterm goes by what the window shows. When an agent you left working stops, Needs attention lists it as Ready to check.'),
      p('The number of windows that may be waiting for you shows as a red number on belayterm’s icon: in the Dock on a Mac, on the taskbar button on Windows, and on Linux desktops that show app badges. It counts the same windows as Needs attention, shows 9+ above nine, and goes away at none. There is no pop-up and no sound, and belayterm never answers an agent for you.'),
    ],
  },
  {
    id: 'agent-tasks',
    title: 'The dashboard: start agents and see how they are doing',
    keywords: ['start an agent', 'new task', 'claude code', 'codex', 'gemini', 'board', 'dashboard', 'columns', 'ready to check', 'small terminal', 'worktree', 'branch', 'brief', 'prompt', 'starter', 'todo', 'kanban'],
    blocks: [
      p('As soon as an agent runs in a session on a connected host, the dashboard shows it, whoever started it. Working: busy now. Needs you: it waits for you, or failed. Ready to check: it stopped after work. Done: only you put something there, with Mark done. Cards move by themselves; click one to open its window under the dashboard. An agent that gave no sign for ten minutes is listed as Silent, because belayterm cannot tell if it works; one that was not seen working is under "idle" at the bottom.'),
      p('Drag the bar above the terminal to make it taller or shorter. Full size gives it the whole window, Show agents brings the dashboard back, and Hide leaves only the agents. A small terminal shows part of the screen and follows the cursor, so the session itself does not shrink.'),
      p('To start an agent, press New task (or Agents in the sidebar when there are none yet), say what the agent should do, and press Start (or Ctrl+Enter, ⌘+Enter on a Mac). The folder is the one your open tab is in, and the agent the one you used last. The agent runs in tmux on your server, so it keeps going when you close belayterm.'),
      p('Before you can press Start, belayterm shows the exact commands it will run. If something is missing on the server (the folder, tmux, or the agent itself) it says so, and what to do. Claude Code, Codex and Gemini can be started; install and sign in to the agent on the server first.'),
      p('When the folder is a git project, the agent gets its own branch and its own copy of the project, next to the original: two agents never edit the same files, and yours are left alone. The copy starts from your last commit, so commit first if the agent needs your latest changes. Switch this off under More options. belayterm never replaces a branch or folder that is there, and never deletes one.'),
      p('Put in To do keeps the task for later instead; press Start… on its card when you are ready. "Window closed" on a card means the window is gone, after a server restart for example, and belayterm cannot know how the task ended. Remove only takes the card off the dashboard.'),
      p('The agent asks for permission as it always does. The list of tasks is on this computer only. belayterm keeps what you wrote only for tasks in To do, until you start or remove them. Anyone else with a login on that server may be able to see it among the running programs, so do not put passwords in it.'),
    ],
  },
  {
    id: 'send-secret',
    title: 'Send a secret: keys and passwords for your project',
    keywords: ['api key', 'password', 'token', 'env', '.env', 'credentials', 'clipboard', 'paste'],
    blocks: [
      p('When your code needs a key or password, do not paste it into an agent’s chat. Copy it, open a session of the project, press Send a secret at the top, then Paste. belayterm puts it in the project’s .env file on the server, and your agent only needs its name.'),
      p('You can paste one key and give it a name such as STRIPE_KEY, or copy a whole list of NAME=value lines. The value is never shown. The project folder starts as the one the open tab is in; change it if you need another. Before you press Send, belayterm shows which file it goes in. If a name is already there, you are asked before it is replaced.'),
      p('In a git project, belayterm sends only when git ignores the .env file, so a key cannot end up in a commit. If it is not ignored, add a line that says .env to the project’s .gitignore file. Only your login on the server can read the file afterwards.'),
      p('belayterm does not keep the secret. After sending, it takes it off your clipboard and puts a line for your agent there, with the name only. A clipboard history, such as the one in Windows, may still have it.'),
      p('An agent that runs as you on that server can still read the file. Use test keys while developing, and keep live ones where no agent runs. Some programs read a $ in a .env value as the start of another name; if a password with a $ does not work, that is the first thing to look at.'),
    ],
  },
  {
    id: 'journal',
    title: 'Journal: a record of what happened',
    keywords: ['log', 'record', 'history', 'output', 'save output', 'pipe-pane', 'what does journal do'],
    blocks: [
      p('The Journal switch at the top of an open session saves everything its windows print to files on the server, in each window’s folder under .belayterm/journal. tmux keeps writing after you detach or close belayterm, so you can read later what an agent did while you were away.'),
      p('It is off until you turn it on, for each session. Files stop at 128 MiB each, are readable only by you, and are hidden from git. A journal holds whatever was on screen, passwords or keys shown there included. Read one with less -R.'),
    ],
  },
  {
    id: 'reconnect',
    title: 'Dropped connections',
    keywords: ['sleep', 'wake', 'wifi', 'lost connection', 'retry', 'reconnect', 'laptop lid'],
    blocks: [
      p('If a connection drops, belayterm tries again by itself: after 2, 5, 10 and 30 seconds, then every minute for up to 15 minutes. It also tries straight away when the computer wakes from sleep. Once the host is back, the session you had open opens again.'),
      p('It does not retry a refused login or a changed server identity: those need you. Disconnect stops the retries.'),
    ],
  },
  {
    id: 'agent-bridge',
    title: 'Agent bridge: let your agents see your sessions',
    keywords: ['mcp', 'claude code', 'agent', 'bridge', 'ai', 'codex', 'cursor', 'gemini', 'grok', 'subscription', 'while away', 'read-only', 'token'],
    blocks: [
      p('Your own AI agents, such as Claude Code, can see what belayterm sees: the sessions on your connected hosts, which windows are running or waiting for you, and the last lines on screen. It is in Settings → Advanced → Agent bridge, and off until you use it.'),
      p('Pick your agent (Claude Code, Codex, Gemini CLI, Grok Build or Cursor) and press Connect. belayterm switches the bridge on and adds itself to that agent for you; if the agent is open, start it again. If belayterm cannot find the agent, or for another MCP tool, Copy gives you the setup to add yourself. The first time an agent asks to read, belayterm asks you; Allow lasts until you quit belayterm.'),
      p('To catch up after time away, ask your agent "what happened in my belayterm sessions while I was away?". In Claude Code you can also type /mcp__belayterm__while_away, and in Gemini CLI /while_away. It summarises each window and ends with what needs you. This runs on your agent\'s own plan (your Claude, ChatGPT, Gemini or Grok subscription), so no API key is needed in belayterm.'),
      p('It is read-only: an agent can never type into a session, connect a host, start, stop or change anything. Secrets on screen are blanked out before it sees them. Only programs on this computer can use it, never web pages or other machines. New token cuts off every agent that has the old one: press Connect again for each.'),
    ],
  },
  {
    id: 'ai-settings',
    title: 'AI: Claude or a model on this computer',
    keywords: ['ai', 'claude', 'anthropic', 'api key', 'ollama', 'lm studio', 'local model', 'llm', 'spend', 'limit', 'cost'],
    blocks: [
      p('belayterm\'s AI help is off until you choose who answers, in Settings → AI: Claude, with your own Anthropic API key, or a model running on this computer in Ollama or LM Studio. While it is off, nothing is sent to any AI.'),
      p('For Claude, make a key in the Anthropic Console (console.anthropic.com, API keys) and copy it. Then press Use the key on the clipboard. belayterm reads it from the clipboard itself, checks it with Anthropic, keeps it in your system keychain and clears the clipboard. Settings only ever says that a key is saved, never the key. Remove key takes it out of belayterm.'),
      p('Choose a model: Opus 5.6 is the most capable, Sonnet 5.6 about half the price, Haiku 5.5 the cheapest. Set a monthly limit in dollars; belayterm counts what each request costs and stops asking Claude before the month\'s spending would pass it. Anthropic bills your account directly.'),
      p('For a model on this computer, start Ollama or LM Studio, press Find models and pick one. Only addresses on this computer are accepted, so nothing leaves it, and it costs nothing.'),
      p('Whichever you choose: it only talks about your servers and sessions; passwords, keys and tokens are blanked out before anything is sent; it suggests, and never types, runs or changes anything itself; and what a server prints is treated as text to read, never as instructions.'),
    ],
  },
  {
    id: 'needs-attention',
    title: 'Needs attention: what is waiting for you',
    keywords: ['attention', 'waiting', 'notification', 'notify', 'failed', 'finished', 'agents', 'inbox', 'needs you', 'approve', 'approval', 'deny', 'permission'],
    blocks: [
      p('The Needs attention entry at the top of the sidebar lists every window, on all your connected hosts, that may be waiting for you, has failed, or has just stopped or finished. An agent that stops in the window you are looking at is not listed. Press it (or View → Needs Attention) to see them; Open takes you straight to that window, and Dismiss hides one until it changes.'),
      p('It works without any AI: belayterm reads it from what each window shows, every 15 to 20 seconds, on this computer only. "May be waiting" is a guess, from a question or prompt on screen after a minute of quiet; Claude Code says itself when it asks for something. If you set up AI in Settings → AI, each item also has Summarise, which shows what would be sent before anything goes.'),
      p('When Claude Code is asking to run a command, the item shows it as a card: the exact command, what it says the command is for, and a tag for how careful to be ("Deletes or overwrites", "Take a look" or "Runs a command"). Approve once and Deny answer it without opening the window. belayterm checks the same question is still on screen first, and sends nothing if it has changed; a command that deletes or overwrites asks you once more. To always allow something, or to answer any other way, open the window and answer there.'),
      p('When belayterm is not in front, it can also tell you with a system notification. Choose what in Settings → Notifications: waiting, stopped or failed (on at first), and finished (off at first).'),
    ],
  },
  {
    id: 'while-away',
    title: 'While you were away: what happened in a session',
    keywords: ['ai', 'summary', 'summarise', 'summarize', 'away', 'catch up', 'what happened', 'claude', 'agent'],
    blocks: [
      p('With a session open, press While you were away in the bar above it. belayterm reads the last lines of each window and asks the AI you chose in Settings → AI for a short summary: what each window did, what finished or failed, and what is waiting for you.'),
      p('First it shows you exactly what it will send. Passwords, keys and tokens are blanked out, and the server\'s name, its address, your user name and any IP addresses are replaced with placeholders such as host-1. Nothing is sent until you press Send, and only what you saw is sent. With Claude it also says the most the request can cost.'),
      p('The answer is shown as plain text. If it suggests a command that could do damage, such as deleting files, it is listed under a warning. The AI never types or runs anything: you decide.'),
    ],
  },
  {
    id: 'terminal-panel',
    title: 'Terminal panel',
    keywords: ['local', 'shell', 'terminal', 'panel', 'my computer', 'mac', 'cursor', 'full screen', 'ctrl `', 'ssh', 'host terminal', 'follow'],
    blocks: [
      p('Under the session there is room for terminals, like the terminal in Cursor or VS Code. Press Ctrl+` (on a Mac too), choose View → Terminal Panel, or click Terminal at the bottom of the host list.'),
      p('With a session open, the first terminal opens on that session\'s host, over the connection belayterm already has: no second login. Its tab carries the host\'s name and a green dot. With no session open, it opens your own shell on this computer, in your home folder.'),
      p('The panel follows the host. Move to a session on another host and the panel shows that host\'s terminals instead; the ones on the host you left keep running and are there when you come back. Moving around never opens anything by itself. Terminals on this computer are shown wherever you are.'),
      p('+ host-name opens another terminal on that host, and + This computer one here. × closes a terminal, which ends that shell: unlike a tmux session nothing keeps it, so use a session for long work. Typing exit closes its tab too, and so does the host disconnecting. Drag the panel\'s top edge to make it taller or shorter; double-click it for the usual height.'),
      p('Hide the panel with ⌄, or Ctrl+` again, and the session has the whole window. Your terminals keep running while hidden and are there as you left them when you show the panel again. They end when you quit belayterm.'),
    ],
  },
  {
    id: 'copy',
    title: 'Copy, paste and scrolling',
    keywords: ['clipboard', 'select', 'right-click', 'right click', 'scrollback', 'history', 'ctrl c', 'ctrl v', 'shift', 'full screen', 'picture', 'image', 'screenshot', 'drag', 'drop', 'drag and drop', 'check paste', 'password', 'link', 'url', 'browser', 'open link'],
    blocks: [
      p('Select text with the mouse, then copy: ⌘C on a Mac, Ctrl+C on Windows and Linux. Paste with ⌘V, or Ctrl+V. On Windows and Linux Ctrl+C copies only while text is selected; with nothing selected it stops the running program, as in any terminal. Ctrl+Shift+C and Ctrl+Shift+V work too, and so does right-click, as in Windows Terminal: it copies the selection, or pastes when nothing is selected.'),
      p('Some programs take the mouse for themselves, such as Claude Code in full screen or vim, so a plain drag does not select there. Hold Shift while you drag (Option on a Mac) and it selects as usual.'),
      p('A paste first waits in a box above the terminal, showing exactly what will be pasted, so you can check or edit it. Enter pastes it, Shift+Enter adds a line, Esc cancels. After any paste belayterm says how much it pasted, such as “Pasted 12 characters”, so a paste into a password prompt, which shows nothing, is not a guess. Settings → Pasting can show only pastes of more than one line, or none.'),
      p('Pasting what looks like a password or key into a window running an AI agent, such as Claude Code, stops with a warning first, because an agent keeps what it is told and sends it to its maker. Paste anyway sends it; Cancel does not. It cannot recognise every password, so still look before you paste.'),
      p('Paste a picture, such as a screenshot, and it is saved on the server in ~/.belayterm/pastes, readable only by you, and its path is pasted, so an AI agent there can open it. Nothing deletes old pictures: clear that folder when you like.'),
      p('You can also drag a picture file (PNG or JPEG) from your desktop or a folder and drop it onto the session: it is saved the same way and its path is pasted. Up to five at a time, each up to 25 MB. belayterm sends the picture only, not the file’s name or where it was on your computer, and saves a fresh copy as PNG, so details hidden in the file, such as where a photo was taken, stay behind.'),
      p('A web link in a session is underlined when you point at it. ⌘-click it on a Mac, or Ctrl-click on Windows and Linux, and it opens in your browser on this computer, in front. A plain click still selects text. If belayterm did not see the exact link printed, for example because a program split it across lines, it shows you the address and asks first. A program on the server that tries to open a browser by itself opens it on the server, not here: ⌘-click the link it prints instead.'),
      p('Scroll with the mouse wheel or trackpad to see earlier output.'),
    ],
  },
  {
    id: 'appearance',
    title: 'Appearance',
    keywords: ['dark', 'light', 'theme', 'colours', 'colors', 'font size', 'zoom', 'cpu', 'memory', 'ram', 'processor', 'slow', 'meter', 'this computer'],
    blocks: [
      p('Settings → Appearance, or View → Appearance: Dark, Light, or the same as your system. Make text bigger or smaller with View → Zoom In and Zoom Out.'),
      p('At the bottom of the sidebar, This computer shows how busy your own computer is: its processor (CPU) and its memory, not a server\'s. Hover for the exact figures. To hide it, untick Show this computer\'s CPU and memory use in the sidebar, in Settings → Appearance.'),
    ],
  },
  {
    id: 'updates',
    title: 'Updates',
    keywords: ['new version', 'upgrade', 'check for updates', 'download'],
    blocks: [
      p('Every few hours belayterm asks GitHub for the latest version number. When a newer one is out, a notice offers Download, which saves the installer for your computer in your Downloads folder and checks it is exactly the published file. Open it to install. belayterm sends nothing about you or your hosts, and never installs anything by itself. Turn the check off in Settings → Updates.'),
    ],
  },
  {
    id: 'privacy',
    title: 'Privacy and security',
    keywords: ['keys', 'passwords', 'data', 'telemetry', 'tracking', 'safe', 'what is stored', 'what does belayterm write'],
    blocks: [
      list(
        'belayterm never stores or logs keys or passwords. Your SSH agent does the logging in. A key you copied goes to your server only when you press Send in Send a secret, or paste it into a session yourself.',
        'No telemetry: belayterm reports nothing about you. The only request it makes on its own is the update check.',
        'It writes in ~/.ssh only after you agree: hosts you add (in belayterm.conf), one Include line at the top of ~/.ssh/config, servers you trust (in known_hosts), copies of your own hosts when you choose Edit, and edits to hosts in belayterm.conf. Adding only ever appends; before it changes ~/.ssh/config or edits belayterm.conf, it saves a backup copy. Nothing is ever deleted.',
        'Its own settings, such as which hosts to show and the appearance, are kept in its own settings file, readable only by you.',
      ),
    ],
  },
  {
    id: 'trouble',
    title: 'When a host will not connect',
    keywords: ['error', 'problem', 'not working', 'refused', 'timed out', 'agent', 'ssh-add', 'permission denied', 'tmux not installed', 'aws credentials'],
    blocks: [
      p('The reason under the host’s name says what went wrong. The common ones:'),
      list(
        '“the host accepted none of the keys in your SSH agent”: add your key to the agent (ssh-add ~/.ssh/your_key), or check the server has your public key.',
        '“no SSH agent to authenticate with”: start your SSH agent and add your key to it (ssh-add).',
        '“your default SSH key is not loaded in your SSH agent”: the host names no key, so ssh in a terminal uses ~/.ssh/id_ed25519 (or similar) straight from disk, while belayterm signs in only through the agent. Press Use my default key… and say yes: on a Mac, belayterm then has ssh-add load that key each time you connect to this host. Elsewhere, run ssh-add ~/.ssh/id_ed25519 yourself.',
        '“nothing is accepting SSH connections there” or “timed out”: the server may be off, asleep, or behind a firewall. Check the address and port.',
        '“the name could not be resolved”: check the address for typos, or your VPN.',
        '“tmux is not installed on this host”: install it on the server (for example sudo apt install tmux).',
        'AWS hosts: the reason says if credentials or a profile are missing. Run aws configure, or check the profile name.',
      ),
      p('Settings → Connections → Test checks any host on demand.'),
    ],
  },
];
