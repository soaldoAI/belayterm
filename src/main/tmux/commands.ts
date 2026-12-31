/**
 * Every command belayterm runs on a remote host, and the only place one can be made.
 *
 * DESIGN §3 "Talking to tmux": discovery is plain commands over SSH. That makes this file the
 * remote counterpart of the rule that no command comes from a config file: nothing the
 * renderer sends, and nothing a server prints, is ever spliced into a command. Each command
 * is a fixed template; the one variable part, a new session's name, must first pass
 * `parseSessionName`, which admits letters, digits, `_` and `-` and nothing a shell or tmux
 * would read as syntax.
 *
 * `RemoteCommand` is a branded string so the transport's `run` cannot be handed anything
 * else: the only `as RemoteCommand` in the codebase is below, and a test holds it there.
 */
import type { TaskAgent } from '../../shared/ipc.js';
import { isTaskBrief } from '../../shared/task-brief.js';

declare const remoteCommandBrand: unique symbol;
/** A command built by this module. The transport runs these and nothing else. */
export type RemoteCommand = string & { readonly [remoteCommandBrand]: true };

declare const sessionNameBrand: unique symbol;
/** A session name that passed `parseSessionName`. */
export type SessionName = string & { readonly [sessionNameBrand]: true };

/** Long enough for any name a person types; short enough to fit the sidebar. */
export const MAX_SESSION_NAME_LENGTH = 64;

/*
 * Why so narrow: tmux 3.1 refuses `.` and `:` (they are target syntax), every version
 * escapes or mangles control characters and some versions `$`, and a leading `-` would read
 * as an option. A name is something a person types, so this costs nothing real.
 */
const SESSION_NAME = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

export function parseSessionName(value: unknown): SessionName | null {
  if (typeof value !== 'string' || value.length > MAX_SESSION_NAME_LENGTH || !SESSION_NAME.test(value)) {
    return null;
  }
  return value as SessionName;
}

/*
 * The fields read for each session. `|` and not a tab between them: every tmux version
 * captured (3.1c to 3.5a, test/fixtures/tmux) prints a tab in -F output as `_`. The name
 * goes LAST because it may itself contain `|`; the parser splits off the first five fields
 * and keeps the rest whole.
 */
export const SESSION_FIELDS = [
  '#{session_id}',
  '#{session_windows}',
  '#{session_attached}',
  '#{session_created}',
  '#{session_activity}',
  '#{session_name}',
] as const;
export const SESSION_FORMAT = SESSION_FIELDS.join('|');

/*
 * Each session's folder, for grouping the sidebar by project (RTM F-27). A second listing
 * rather than a seventh field, because a path, like a name, may contain `|`, and only one
 * free-text field can go last. The `@path|` mark sets these lines apart: a session line
 * always starts with `$`.
 *
 * `session_path` is where the session was started (`new-session -c`, or the shell's folder).
 * tmux 3.1c always prints it empty, so there it falls back to the folder of the session's
 * current pane (verified on 3.1c, 3.2a, 3.4 and 3.5a; test/fixtures/tmux).
 */
export const FOLDER_FORMAT = '@path|#{session_id}|#{?session_path,#{session_path},#{pane_current_path}}';

/*
 * Where tmux may be when it is not on PATH. An SSH command runs in a non-interactive shell,
 * which on macOS has only /usr/bin:/bin:/usr/sbin:/sbin — and Homebrew installs tmux in
 * /opt/homebrew/bin (Apple silicon) or /usr/local/bin (Intel). The search changes nothing in
 * the environment, so a session started this way inherits the same PATH an ssh login has.
 */
const TMUX_LOCATIONS = ['tmux', '/opt/homebrew/bin/tmux', '/usr/local/bin/tmux'];

/** What `run` reports when no tmux was found: the shell's own "command not found". */
export const TMUX_NOT_FOUND_EXIT = 127;

/**
 * Wraps a POSIX script for the remote login shell, whatever that shell is.
 *
 * The server runs the command through the user's own shell, which may be bash, zsh, fish or
 * tcsh. Handing all of them `sh -c '<script>'` and nothing else means only `sh` parses the
 * script. For that to hold the script may not contain a single quote, a backslash or a
 * newline — fish and tcsh read those differently inside quotes — and this refuses one that
 * does rather than trying to escape it.
 */
function forRemoteShell(script: string, parameters: readonly string[] = []): RemoteCommand {
  if (/['\\\n!]/.test(script)) {
    throw new Error('remote command template contains a character the remote shell may reinterpret');
  }
  /*
   * Positional parameters ride OUTSIDE the script, single-quoted, and the script reads them
   * as "$1". That is how a tmux session id (`$3`) reaches tmux intact: written into the script
   * it would be `sh`'s third positional parameter. Single quotes keep `$` literal in bash,
   * zsh, fish and tcsh alike; the shape check keeps everything else out — no quote, no `!`
   * (tcsh history), no space.
   */
  for (const parameter of parameters) {
    if (!/^[A-Za-z0-9$@%_-]{1,64}$/.test(parameter)) {
      throw new Error('remote command parameter has a character the remote shell may reinterpret');
    }
  }
  const tail = parameters.length === 0 ? '' : ` belayterm ${parameters.map((parameter) => `'${parameter}'`).join(' ')}`;
  return `sh -c '${script}'${tail}` as RemoteCommand;
}

function tmux(args: string, parameters: readonly string[] = []): RemoteCommand {
  const locations = TMUX_LOCATIONS.join(' ');
  return forRemoteShell(
    `for t in ${locations}; do if command -v "$t" >/dev/null 2>&1; then exec "$t" ${args}; fi; done; exit ${String(TMUX_NOT_FOUND_EXIT)}`,
    parameters,
  );
}

/*
 * The fields read for each pane, for agent status (DESIGN §5, "AI agent awareness"). The
 * command goes LAST because a program's name may contain `|`. `window_activity` is when the
 * window last printed anything, by the server's clock.
 */
export const PANE_FIELDS = [
  '#{session_id}',
  '#{window_id}',
  '#{pane_id}',
  '#{pane_active}',
  '#{pane_dead}',
  '#{pane_dead_status}',
  '#{window_activity}',
  '#{pane_current_command}',
] as const;
export const PANE_FORMAT = PANE_FIELDS.join('|');

/**
 * How many of a window's last non-blank lines are read. Four, because an agent's input line
 * is not its last: Claude Code draws a rule, the `❯` input line, a rule, then a status bar.
 */
export const LAST_LINES = 4;

/**
 * The agent-status script, exported so test/fixtures/tmux/capture-panes.sh can be checked
 * against it. In order: the server's clock (`@@now`), so "how long quiet" never depends on
 * two machines agreeing on the time; every pane; then, for the active pane of each window,
 * its last LAST_LINES non-blank lines (`@@last`), each prefixed by sed with the pane's id —
 * every line, so screen text cannot pass itself off as another pane's. That text is read in
 * main for the "awaiting you" guess and goes no further: not to the renderer, not to a log
 * (DESIGN §6).
 */
export const AGENT_STATUS_SCRIPT = [
  `T=; for t in ${TMUX_LOCATIONS.join(' ')}; do if command -v "$t" >/dev/null 2>&1; then T=$t; break; fi; done`,
  `if [ -z "$T" ]; then exit ${String(TMUX_NOT_FOUND_EXIT)}; fi`,
  'echo "@@now $(date +%s)"',
  `"$T" -u list-panes -a -F "${PANE_FORMAT}" || exit $?`,
  'echo "@@last"',
  `for p in $("$T" list-panes -a -F "#{pane_active}#{pane_id}" | sed -n "s/^1//p"); do "$T" -u capture-pane -p -J -t "$p" | sed "/^[[:space:]]*$/d" | tail -n ${String(LAST_LINES)} | sed "s/^/$p /"; done`,
].join('; ');

export function agentStatusCommand(): RemoteCommand {
  return forRemoteShell(AGENT_STATUS_SCRIPT);
}

/**
 * What Claude Code says about its own running sessions (DESIGN §5, "Asking the agent itself").
 * `claude agents --json` is its documented listing for scripts: it starts no agent, asks no
 * model and writes nothing. Versions without it answer "unknown option" and exit 1.
 *
 * Three parts. `@@tty`: each pane's terminal. `@@ps`: the terminal, id and state of every
 * process that has one. `@@claude`: the listing, which names processes. A pane and a Claude on the
 * same terminal belong together; that holds through wrapper scripts, and keeps a Claude inside a
 * container or another tmux from being matched to the wrong pane.
 *
 * The folders are where its installers put it: an SSH command's PATH has none of them, and
 * asking the login shell for its PATH every few seconds would run the user's startup files.
 */
export const CLAUDE_AGENTS_SCRIPT = [
  'C=; for c in claude "$HOME/.local/bin/claude" "$HOME/.claude/local/claude" /opt/homebrew/bin/claude /usr/local/bin/claude "$HOME/.npm-global/bin/claude" "$HOME"/.nvm/versions/node/*/bin/claude; do if command -v "$c" >/dev/null 2>&1; then C=$c; break; fi; done',
  'if [ -z "$C" ]; then exit 127; fi',
  `T=; for t in ${TMUX_LOCATIONS.join(' ')}; do if command -v "$t" >/dev/null 2>&1; then T=$t; break; fi; done`,
  `if [ -z "$T" ]; then exit ${String(TMUX_NOT_FOUND_EXIT)}; fi`,
  'echo "@@tty"',
  '"$T" list-panes -a -F "#{pane_id} #{pane_tty}" || exit $?',
  'echo "@@ps"',
  'ps -A -o tty= -o pid= -o stat= 2>/dev/null | grep "^[a-z]"',
  'echo "@@claude"',
  // An npm or nvm install starts through `env node`, which must then be beside it.
  'case "$C" in */*) PATH="${C%/*}:$PATH";; esac',
  '"$C" agents --json </dev/null 2>/dev/null',
].join('; ');

export function claudeAgentsCommand(): RemoteCommand {
  return forRemoteShell(CLAUDE_AGENTS_SCRIPT);
}

/** `-u`: print names as UTF-8. Without it a server whose ssh session has no UTF-8 locale prints `_` for every non-ASCII byte. */
export function listSessionsCommand(): RemoteCommand {
  return tmux(`-u list-sessions -F "${SESSION_FORMAT}" ";" list-sessions -F "${FOLDER_FORMAT}"`);
}

/** The most lines the agent bridge reads from one window at a time (DESIGN §6, Agent bridge). */
export const MAX_WINDOW_LINES = 200;

/**
 * The last lines of one window's active pane, for the agent bridge: plain text (no `-e`), wrapped
 * lines joined (`-J`), history included up to `lines`. The window is named by tmux's own id
 * (`@5`), passed as `$1` like a session id; `lines` is a whole number main chose.
 */
export function readWindowCommand(windowId: string, lines: number): RemoteCommand {
  if (!/^@\d{1,9}$/.test(windowId)) {
    throw new Error('refusing to read something that is not a tmux window id');
  }
  if (!Number.isInteger(lines) || lines < 1 || lines > MAX_WINDOW_LINES) {
    throw new Error('refusing to read an unreasonable number of lines');
  }
  return tmux(`-u capture-pane -p -J -t "$1" -S -${String(lines)}`, [windowId]);
}

/** The keys an approval card may press, as tmux `send-keys -H` hex: a digit 1–9, or Esc. */
const PROMPT_KEY_HEX: Readonly<Record<string, string>> = {
  '1': '31', '2': '32', '3': '33', '4': '34', '5': '35', '6': '36', '7': '37', '8': '38', '9': '39',
  escape: '1b',
};

/**
 * ONE key into one window's active pane, for an approval card (RTM F-71): a digit or Esc,
 * nothing else. The window is tmux's own id, passed as `$1`; the key comes from a fixed table,
 * so no text the screen or the page chose can reach `send-keys`.
 */
export function sendPromptKeyCommand(windowId: string, key: string): RemoteCommand {
  if (!/^@\d{1,9}$/.test(windowId)) {
    throw new Error('refusing to press a key in something that is not a tmux window id');
  }
  const hex = Object.hasOwn(PROMPT_KEY_HEX, key) ? PROMPT_KEY_HEX[key] : undefined;
  if (hex === undefined) {
    throw new Error('refusing to press a key that is not a digit or Esc');
  }
  return tmux(`send-keys -t "$1" -H ${hex}`, [windowId]);
}

/**
 * Attaches a CONTROL-MODE client (`-C`) to one session, by tmux's id (DESIGN §3, Attachment).
 *
 * `-C`, not iTerm2's `-CC`: `-CC` is for a client on a terminal and wraps the stream in a DCS
 * sequence; over an exec channel with no pty there is no terminal, and `-C` speaks the plain
 * line protocol (verified over pipes on tmux 3.1c–3.5a, test/fixtures/tmux/control-*.txt).
 * No `-f ignore-size` here: tmux 3.1 does not know `-f` and would refuse to attach. Whether
 * this client counts for the windows' size is decided once attached (attachment.ts, F-29).
 */
export function attachControlCommand(sessionId: string): RemoteCommand {
  if (!/^\$\d{1,9}$/.test(sessionId)) {
    throw new Error('refusing to attach to something that is not a tmux session id');
  }
  return tmux('-u -C attach-session -t "$1"', [sessionId]);
}

/**
 * Renames a session, named by tmux's id (`$N`) so two sessions can never be confused by a
 * name. The id is passed as `$1`, as attachControlCommand does; the name is held to
 * parseSessionName, which admits nothing a shell or tmux could read as syntax.
 */
export function sessionRenameCommand(sessionId: string, name: SessionName): RemoteCommand {
  if (!/^\$\d{1,9}$/.test(sessionId)) {
    throw new Error('refusing to rename something that is not a tmux session id');
  }
  if (parseSessionName(name) === null) {
    throw new Error('refusing to build rename-session for a name that did not pass parseSessionName');
  }
  return tmux(`rename-session -t "$1" ${name}`, [sessionId]);
}

/** Detached (`-d`): it is created on the server and nothing attaches to it until the user does. */
export function newSessionCommand(name: SessionName): RemoteCommand {
  // Re-checked here, not only trusted from the type: this is the line that would let a
  // renderer write to a shell, and a cast somewhere else must not be enough to reach it.
  if (parseSessionName(name) === null) {
    throw new Error('refusing to build new-session for a name that did not pass parseSessionName');
  }
  return tmux(`new-session -d -s ${name}`);
}

declare const sessionFolderBrand: unique symbol;
/** A folder to start a session in, that passed `parseSessionFolder`. */
export type SessionFolder = string & { readonly [sessionFolderBrand]: true };

/** Longer than any real project path. Matches what the sidebar shows (sessions.ts). */
export const MAX_SESSION_FOLDER_LENGTH = 1024;

/** What the new-session-in-a-folder script exits with when that folder cannot be entered. */
export const NO_SUCH_FOLDER_EXIT = 5;

/**
 * A folder for a new session (owner 2026-12-26): `~`, `~/…` or an absolute path, as the
 * sidebar shows them. It is never put into the command: it is sent on stdin, one line, so
 * spaces, quotes and `$` in it are only bytes. The checks keep that one line one line (no
 * control character at all, newline included) and refuse U+FFFD, which the sidebar shows in
 * place of a character it could not show, so it is not a folder's real name.
 */
export function parseSessionFolder(value: unknown): SessionFolder | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SESSION_FOLDER_LENGTH) {
    return null;
  }
  if (!(value === '~' || value.startsWith('~/') || value.startsWith('/'))) {
    return null;
  }
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0xfffd || code === 0x2028 || code === 0x2029) {
      return null;
    }
  }
  return value as SessionFolder;
}

/** What the folder command reads on stdin: the folder and one newline. */
export function sessionFolderInput(folder: SessionFolder): Buffer {
  if (parseSessionFolder(folder) === null) {
    throw new Error('refusing to send a folder that did not pass parseSessionFolder');
  }
  return Buffer.from(`${folder}\n`, 'utf8');
}

/**
 * A detached session started IN a folder. The folder arrives on stdin, never in the command.
 * The script enters it with `cd`, and tmux starts the session where its client is. It does not
 * use `new-session -c`, because tmux expands formats there, and `#(…)` in a folder's name would
 * run as a command. `~` means the remote user's home, as in the sidebar.
 */
export function newSessionInFolderCommand(name: SessionName): RemoteCommand {
  if (parseSessionName(name) === null) {
    throw new Error('refusing to build new-session for a name that did not pass parseSessionName');
  }
  const locations = TMUX_LOCATIONS.join(' ');
  return forRemoteShell(
    [
      `IFS= read -r d || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      'case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/${d#??}";; esac',
      `cd -- "$d" 2>/dev/null || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      `for t in ${locations}; do if command -v "$t" >/dev/null 2>&1; then exec "$t" new-session -d -s ${name}; fi; done`,
      `exit ${String(TMUX_NOT_FOUND_EXIT)}`,
    ].join('; '),
  );
}

/** What a folder search may look at: folders right inside one, its hidden ones too, or by name further down. */
export type FolderSearchKind = 'inside' | 'inside-hidden' | 'below';

/** The most folders the server names for one search. The page is shown fewer (folder-search.ts). */
export const MAX_FOLDERS_FOUND = 200;
const SEARCH_DEPTH = 4;

/**
 * Names folders on the server, for the Folder boxes (owner 2026-12-31: "search like we do in
 * linux"). Reads names only and changes nothing. Folder and pattern arrive on stdin, one line
 * each, never in the command.
 *
 * `[ -d ]` keeps links to folders and drops links to files; and since it is asked of each line,
 * a name with a newline in it, which arrives as two lines, is dropped too. Below: hidden folders
 * and node_modules are not entered, or a search of a home folder would be mostly those. Stopping
 * at the cap ends `find` as well, at its next line.
 */
export function findFoldersCommand(kind: FolderSearchKind): RemoteCommand {
  const find = {
    inside: 'find . -mindepth 1 -maxdepth 1 -name ".*" -prune -o -iname "$p" -print',
    'inside-hidden': 'find . -mindepth 1 -maxdepth 1 -iname "$p" -print',
    below: `find . -mindepth 1 -maxdepth ${String(SEARCH_DEPTH)} "(" -name ".*" -o -name node_modules ")" -prune -o -type d -iname "$p" -print`,
  }[kind];
  return forRemoteShell(
    [
      `IFS= read -r d || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      `IFS= read -r p || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      'case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/${d#??}";; esac',
      `cd -- "$d" 2>/dev/null || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      `${find} 2>/dev/null </dev/null | { n=0; while IFS= read -r f; do if [ -d "$f" ]; then printf "%s" "$f"; echo; n=$((n+1)); ` +
        `if [ "$n" -ge ${String(MAX_FOLDERS_FOUND)} ]; then break; fi; fi; done; }`,
    ].join('; '),
  );
}

/** What that command reads: the folder to look in, and a `find` pattern. */
export function findFoldersInput(folder: SessionFolder, pattern: string): Buffer {
  if (parseSessionFolder(folder) === null || /[\p{Cc}\u2028\u2029]/u.test(pattern)) {
    throw new Error('refusing to send a folder search that did not pass its checks');
  }
  return Buffer.from(`${folder}\n${pattern}\n`, 'utf8');
}

/** A pasted picture's name: local time, then `random` (8 hex digits, from main's crypto). */
export function pastedImageName(now: Date, random: string): string {
  const two = (value: number): string => String(value).padStart(2, '0');
  const day = `${String(now.getFullYear())}${two(now.getMonth() + 1)}${two(now.getDate())}`;
  const time = `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`;
  return `paste-${day}-${time}-${random}`;
}

/** What a pasted picture is called on the host: when it was pasted, and 8 random hex digits. */
export const PASTED_IMAGE_NAME = /^paste-\d{8}-\d{6}-[0-9a-f]{8}$/;

/**
 * Saves a pasted picture on the host (owner 2026-12-26: "I need to be able to paste pictures
 * inside belayterm"), so a program in the terminal, an AI agent most of all, can open it.
 *
 * The PNG arrives on stdin. It goes to `~/.belayterm/pastes/<name>.png`, a folder only the
 * user can open (umask 077), created new: `set -C` makes `>` refuse a file that is already
 * there. The script prints the absolute path, which is all the renderer is given back. The
 * name is made in main, held to PASTED_IMAGE_NAME, and passed as `$1`, never written in.
 */
export function savePastedImageCommand(name: string): RemoteCommand {
  if (!PASTED_IMAGE_NAME.test(name)) {
    throw new Error('refusing to save a pasted picture under a name main did not make');
  }
  return forRemoteShell(
    'umask 077; set -C; d="$HOME/.belayterm/pastes"; mkdir -p "$d" || exit 3; f="$d/$1.png"; cat >"$f" || exit 4; printf "%s" "$f"',
    [name],
  );
}

/*
 * Agent tasks (RTM F-70, F-72, F-87). Two fixed scripts: one that only looks, one that starts
 * the agent. As everywhere in this file, nothing the user typed and nothing the server printed
 * is written into either. The folder, the paths and the brief arrive on stdin; only the task's
 * name (parseSessionName) and the agent's program (AGENT_PROGRAMS) are parameters.
 */

/** The program each agent is started with. The page names the agent; it never names a program. */
export const AGENT_PROGRAMS: Readonly<Record<TaskAgent, string>> = {
  'claude-code': 'claude',
  codex: 'codex',
  gemini: 'gemini',
};

/** What each agent takes its first instructions as: checked against each one's own help. */
export const AGENT_PROMPT_FLAG: Readonly<Record<TaskAgent, string | null>> = {
  'claude-code': null,
  codex: null,
  gemini: '--prompt-interactive',
};

/** A folder, branch or session of that name is already there: nothing was started or changed. */
export const TASK_TAKEN_EXIT = 6;
/** git refused to make the branch and folder. Nothing was started. */
export const TASK_GIT_EXIT = 7;
/** tmux refused to start the session (after the branch was made, if one was asked for). */
export const TASK_START_EXIT = 8;

const FIND_TMUX = [
  `T=; for t in ${TMUX_LOCATIONS.join(' ')}; do if command -v "$t" >/dev/null 2>&1; then T=$t; break; fi; done`,
  `[ -n "$T" ] || exit ${String(TMUX_NOT_FOUND_EXIT)}`,
];

/*
 * The agent is looked for on the PATH of the user's own login shell, not this one's: an SSH
 * command's shell reads none of the files where `~/.local/bin` or nvm are added. `env` prints
 * it in every shell; only the PATH line is kept. TMUX is set because it will be when the agent
 * runs, and a startup file that opens tmux by itself is normally written to stop at that.
 */
const LOGIN_PATH = 'P=$(TMUX=belayterm "${SHELL:-/bin/sh}" -lic env </dev/null 2>/dev/null | sed -n "s/^PATH=//p" | tail -n 1)';

/**
 * Looks, and changes nothing: is the folder there, is it a git project with a commit, is the
 * agent installed, and which of `name`, `name-2` … `name-9` is free. stdin: the folder.
 */
export function taskCheckCommand(name: SessionName, agent: TaskAgent): RemoteCommand {
  if (parseSessionName(name) === null) {
    throw new Error('refusing to check a task whose name did not pass parseSessionName');
  }
  return forRemoteShell(
    [
      `IFS= read -r d || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      'case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/${d#??}";; esac',
      `cd -- "$d" 2>/dev/null || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      ...FIND_TMUX,
      LOGIN_PATH,
      'a=no; if (PATH="${P:-$PATH}"; command -v "$2") >/dev/null 2>&1; then a=yes; fi',
      'g=none; top=; sub=',
      'if command -v git >/dev/null 2>&1; then top=$(git rev-parse --show-toplevel 2>/dev/null); else g=missing; fi',
      'if [ -n "$top" ]; then if git rev-parse -q --verify HEAD >/dev/null 2>&1; then g=repo; sub=$(git rev-parse --show-prefix); else g=empty; fi; fi',
      'if [ -n "$sub" ]; then git cat-file -e "HEAD:$sub" 2>/dev/null || sub=; fi',
      'n=; for c in "$1" "$1-2" "$1-3" "$1-4" "$1-5" "$1-6" "$1-7" "$1-8" "$1-9"; do ' +
        'if "$T" has-session -t "=$c" 2>/dev/null; then continue; fi; ' +
        'if [ "$g" = repo ]; then if [ -e "$top-tasks/$c" ] || [ -L "$top-tasks/$c" ] || git show-ref -q --verify "refs/heads/task/$c"; then continue; fi; fi; ' +
        'n=$c; break; done',
      'for v in "@@task" "agent $a" "git $g" "name $n" "home $(cd && pwd -P)" "here $(pwd -P)" "top $top" "sub $sub"; do printf "%s" "$v"; echo; done',
    ].join('; '),
    [name, AGENT_PROGRAMS[agent]],
  );
}

/** What the start script reads. `worktree` is null to start in `folder` itself. */
export interface TaskStart {
  name: SessionName;
  agent: TaskAgent;
  /** The project's own folder: where git runs, and where the agent starts when `worktree` is null. */
  folder: SessionFolder;
  worktree: SessionFolder | null;
  /** The part of the project the user picked (`web/`), when they did not pick its top. */
  sub: string;
  brief: string;
}

/*
 * The two lines that run in the new window. Constants, sent on stdin beside the data because
 * a script handed to the remote shell may hold no quote they need (forRemoteShell).
 *
 * The brief is only ever the VALUE of a variable. The user's own login shell then starts the
 * agent, so it has the PATH and keys it has when they start it by hand; `"$NAME"` in double
 * quotes means the same, "exactly these bytes, one argument", in bash, zsh, fish and dash.
 * `env -u` keeps the variable from the agent and what it runs.
 */
const PANE_SCRIPT = 'BELAYTERM_BRIEF=${3%.}; export BELAYTERM_BRIEF; exec "$1" -lic "$2"';

export function agentLine(agent: TaskAgent): string {
  const flag = AGENT_PROMPT_FLAG[agent];
  return `exec env -u BELAYTERM_BRIEF ${AGENT_PROGRAMS[agent]}${flag === null ? '' : ` ${flag}`} "$BELAYTERM_BRIEF"`;
}

/**
 * Starts the agent in a session of its own. Never replaces anything: a session, folder or
 * branch of that name ends it before anything is made, and git and tmux refuse again on their
 * own. The window stays when the agent ends (`remain-on-exit`), so its last words can be read
 * and "finished" and "failed" are tmux's to report, not a guess.
 */
export function taskStartCommand(name: SessionName): RemoteCommand {
  if (parseSessionName(name) === null) {
    throw new Error('refusing to start a task whose name did not pass parseSessionName');
  }
  return forRemoteShell(
    [
      `{ IFS= read -r p && IFS= read -r l && IFS= read -r d && IFS= read -r w && IFS= read -r s; } || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      // The full stop keeps line breaks at the end, and keeps tmux from reading a last `;` as its own.
      'b=$(cat; echo .)',
      `cd -- "$d" 2>/dev/null || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
      ...FIND_TMUX,
      `if "$T" has-session -t "=$1" 2>/dev/null; then exit ${String(TASK_TAKEN_EXIT)}; fi`,
      'if [ -n "$w" ]; then ' +
        `if [ -e "$w" ] || [ -L "$w" ] || git show-ref -q --verify "refs/heads/task/$1"; then exit ${String(TASK_TAKEN_EXIT)}; fi; ` +
        `git worktree add -b "task/$1" -- "$w" HEAD </dev/null >/dev/null 2>&1 || exit ${String(TASK_GIT_EXIT)}; ` +
        `cd -- "$w/$s" || exit ${String(TASK_GIT_EXIT)}; fi`,
      `"$T" new-session -d -P -F "#{session_id}|#{session_created}|#{window_id}" -s "$1" sh -c "$p" belayterm "\${SHELL:-/bin/sh}" "$l" "$b" ";" set-option -w -t "=$1:" remain-on-exit on || exit ${String(TASK_START_EXIT)}`,
    ].join('; '),
    [name],
  );
}

export function taskStartInput(start: TaskStart): Buffer {
  const lines = [PANE_SCRIPT, agentLine(start.agent), start.folder, start.worktree ?? '', start.sub];
  if (lines.some((line) => /[\n\r\0]/.test(line)) || !isTaskBrief(start.brief)) {
    throw new Error('refusing to send a task that did not pass its checks');
  }
  return Buffer.from(`${lines.join('\n')}\n${start.brief}`, 'utf8');
}

/*
 * Send a secret (RTM F-92): two fixed scripts, one that only looks and one that saves lines
 * into a project's `.env`. The folder, the names and the values arrive on stdin and are never
 * in a command, so no process list shows them. Values already in the file never leave the
 * server: the check prints only which of the asked names are there.
 */

/** git would take `.env` along in a commit: it is not ignored. */
export const ENV_NOT_IGNORED_EXIT = 10;
/** `.env` is already part of the project's git history. */
export const ENV_TRACKED_EXIT = 11;
/** There is a git project, but git would not say (not installed, or it distrusts the folder). */
export const ENV_GIT_UNSURE_EXIT = 12;
/** `.env` is a link, a folder or something else that is not an ordinary file. */
export const ENV_NOT_A_FILE_EXIT = 13;
/** Not the user's own file, or it or the folder cannot be written. */
export const ENV_NO_ACCESS_EXIT = 14;
/** A quote in the file is never closed, so where one entry ends is a guess. */
export const ENV_UNREADABLE_EXIT = 15;
/** A name is in the file now that was not when the user was shown the plan. */
export const ENV_CHANGED_EXIT = 16;
/** The connection ended before every line arrived. Nothing was saved. */
export const ENV_CUT_SHORT_EXIT = 17;

/** A variable's name, as shells and every .env reader take it. */
export const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;

/*
 * awk, on one line and sent on stdin, because it needs quotes and backslashes that a command
 * may not hold (forRemoteShell). `name` reads the variable's name off a line; `opens` says
 * which quote a value leaves open, so the lines of a value that spans several are neither
 * taken for entries of their own nor left behind when it is replaced.
 */
const ENV_AWK_FUNCTIONS = [
  String.raw`function name(l) { sub(/^[ \t]*(export[ \t]+)?/, "", l); if (match(l, /^[A-Za-z_][A-Za-z0-9_.-]*[ \t]*=/)) { l = substr(l, 1, RLENGTH - 1); sub(/[ \t]+$/, "", l); return l } return "" }`,
  String.raw`function closes(l, c) { if (c == "\"") gsub(/\\./, "", l); return index(l, c) > 0 }`,
  "function opens(l, c) { sub(/^[^=]*=[ \\t]*/, \"\", l); c = substr(l, 1, 1); if (c != \"\\\"\" && c != \"'\" && c != \"`\") return \"\"; return closes(substr(l, 2), c) ? \"\" : c }",
].join(' ');

/** stdin: the asked names. Prints those that `.env` holds, and never a value. */
const ENV_NAMES_AWK = [
  ENV_AWK_FUNCTIONS,
  'NR == FNR { asked[$0] = 1; next }',
  'q != "" { if (closes($0, q)) q = ""; next }',
  '{ n = name($0); if (n == "") next; q = opens($0); if ((n in asked) && !(n in told)) { told[n] = 1; print "has " n } }',
  `END { if (q != "") exit ${String(ENV_UNREADABLE_EXIT)} }`,
].join(' ');

/**
 * stdin: `1 NAME=…` (may replace) or `0 NAME=…` (must be new) per line, then a full stop, which
 * is how a connection that dropped half way through a value is told from a complete list.
 * Prints the whole new file: every other line as it was, in its place.
 */
const ENV_MERGE_AWK = [
  ENV_AWK_FUNCTIONS,
  'NR == FNR { if ($0 == ".") { all = 1; next } n = name(substr($0, 3)); line[n] = substr($0, 3); may[n] = substr($0, 1, 1); order[++count] = n; next }',
  'q != "" { if (closes($0, q)) q = ""; if (!drop) print; next }',
  '{ n = name($0); drop = 0; if (n == "") { print; next } q = opens($0) }',
  '!(n in line) { print; next }',
  'may[n] != "1" { changed = 1; exit }',
  String.raw`{ drop = 1; if (!(n in put)) { put[n] = 1; print ($0 ~ /^[ \t]*export[ \t]/ ? "export " : "") line[n] } }`,
  `END { if (!all) exit ${String(ENV_CUT_SHORT_EXIT)}; if (changed) exit ${String(ENV_CHANGED_EXIT)}; if (q != "") exit ${String(ENV_UNREADABLE_EXIT)}; for (i = 1; i <= count; i++) if (!(order[i] in put)) print line[order[i]] }`,
].join(' ');

/*
 * Run by both scripts, so what was true when the user looked is checked again before saving.
 * `.git` is looked for by hand: git gives the same answer for "no project here" and "I will
 * not read this project", and only the first means nothing can be committed.
 */
const ENV_GUARDS = [
  `{ IFS= read -r p && IFS= read -r d; } || exit ${String(ENV_CUT_SHORT_EXIT)}`,
  'case "$d" in "~") d="$HOME";; "~/"*) d="$HOME/${d#??}";; esac',
  `cd -- "$d" 2>/dev/null || exit ${String(NO_SUCH_FOLDER_EXIT)}`,
  'g=none; r=$(pwd -P); while :; do if [ -e "$r/.git" ]; then g=ignored; break; fi; [ -n "$r" ] || break; r=${r%/*}; done',
  'if [ "$g" = ignored ]; then git check-ignore -q -- .env </dev/null >/dev/null 2>&1; c=$?; case $c in ' +
    `0) ;; 1) if git ls-files --error-unmatch -- .env </dev/null >/dev/null 2>&1; then exit ${String(ENV_TRACKED_EXIT)}; fi; exit ${String(ENV_NOT_IGNORED_EXIT)};; ` +
    `*) exit ${String(ENV_GIT_UNSURE_EXIT)};; esac; fi`,
  `if [ -L .env ]; then exit ${String(ENV_NOT_A_FILE_EXIT)}; fi`,
  'f=no; if [ -e .env ]; then f=yes; ' +
    `[ -f .env ] || exit ${String(ENV_NOT_A_FILE_EXIT)}; ` +
    `{ [ -O .env ] && [ -r .env ] && [ -w .env ]; } || exit ${String(ENV_NO_ACCESS_EXIT)}; fi`,
  `[ -w . ] || exit ${String(ENV_NO_ACCESS_EXIT)}`,
  'if [ "$f" = yes ]; then set -- .env; else set --; fi',
];

/** Looks, and changes nothing. stdin: `envCheckInput`. */
export function envCheckCommand(): RemoteCommand {
  return forRemoteShell(
    [
      ...ENV_GUARDS,
      'o=no; if [ "$f" = yes ]; then case $(ls -ld .env) in -r[w-]-------*) ;; *) o=yes;; esac; fi',
      'for v in "@@env" "git $g" "file $f" "open $o" "home $(cd && pwd -P)" "here $(pwd -P)"; do printf "%s" "$v"; echo; done',
      'LC_ALL=C awk "$p" - "$@"',
    ].join('; '),
  );
}

/**
 * Saves the lines. The new file is written beside the old one, readable by the user only, and
 * takes its place in one step, so a full disk or a dropped connection leaves the old `.env` as
 * it was. In a git project the unfinished copy sits in git's own folder, which git never commits.
 */
export function envSaveCommand(): RemoteCommand {
  const failed = `exit ${String(ENV_NO_ACCESS_EXIT)}`;
  return forRemoteShell(
    [
      'umask 077',
      ...ENV_GUARDS,
      `if [ "$g" = ignored ]; then t=$(git rev-parse --git-dir 2>/dev/null </dev/null)/belayterm-env.XXXXXX; else t=./.env.belayterm.XXXXXX; fi`,
      `t=$(mktemp "$t" 2>/dev/null) || ${failed}`,
      'z() { rm -f -- "$t"; }',
      'trap z EXIT',
      `trap "${failed}" HUP INT TERM`,
      'LC_ALL=C awk "$p" - "$@" >"$t" || exit $?',
      `mv -f -- "$t" .env 2>/dev/null || ${failed}`,
      'echo "@@saved"',
    ].join('; '),
  );
}

function envInput(program: string, folder: SessionFolder, lines: readonly string[]): Buffer {
  if (parseSessionFolder(folder) === null || lines.some((line) => /[\n\r\0]/.test(line))) {
    throw new Error('refusing to send .env lines that did not pass their checks');
  }
  return Buffer.from(`${[program, folder, ...lines].join('\n')}\n`, 'utf8');
}

export function envCheckInput(folder: SessionFolder, names: readonly string[]): Buffer {
  if (names.length === 0 || !names.every((name) => ENV_NAME.test(name))) {
    throw new Error('refusing to ask about something that is not a variable name');
  }
  return envInput(ENV_NAMES_AWK, folder, names);
}

/** `written` is the value as it stands in the file, quoted where it has to be (env-file.ts). */
export interface EnvLine {
  name: string;
  written: string;
  mayReplace: boolean;
}

export function envSaveInput(folder: SessionFolder, lines: readonly EnvLine[]): Buffer {
  if (lines.length === 0 || !lines.every((line) => ENV_NAME.test(line.name))) {
    throw new Error('refusing to save something that has no variable name');
  }
  return envInput(ENV_MERGE_AWK, folder, [...lines.map((line) => `${line.mayReplace ? '1' : '0'} ${line.name}=${line.written}`), '.']);
}
