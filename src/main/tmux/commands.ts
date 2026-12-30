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
