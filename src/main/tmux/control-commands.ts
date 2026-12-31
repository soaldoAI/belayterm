/**
 * Every line belayterm writes to a tmux control-mode client, and the only place one is made.
 *
 * The control-mode counterpart of commands.ts. A line written to `tmux -C` is a tmux command
 * with the client's full authority over the server, so the same rule holds: nothing the
 * renderer sends and nothing a server prints is spliced into one. Each line is a fixed
 * template whose only variable parts are
 *
 *  - tmux ids (`$3`, `@5`, `%7`), which must match their exact shape (control.ts) first;
 *  - a size, which must be a whole number in range;
 *  - keystrokes, which travel as HEX BYTES (`send-keys -H 61 62`). Hex has no quoting, no
 *    escapes and no separators to get wrong: whatever the user types — or a compromised
 *    renderer claims they typed — reaches the pane as bytes and never as tmux syntax.
 *
 * Session ids go in single quotes because tmux's own parser expands `$NAME`; inside single
 * quotes it does not. Verified on 3.1c–3.5a (test/fixtures/tmux/control-*.txt).
 */
import { isPaneId, isSessionId, isWindowId } from './control.js';

declare const controlCommandBrand: unique symbol;
/** A line built by this module. The attachment writes these and nothing else. */
export type ControlCommand = string & { readonly [controlCommandBrand]: true };

function line(text: string): ControlCommand {
  // One command per line: a newline inside one would be a second command.
  if (/[\r\n]/.test(text)) {
    throw new Error('control command contains a line break');
  }
  return text as ControlCommand;
}

function windowTarget(windowId: string): string {
  if (!isWindowId(windowId)) {
    throw new Error('not a tmux window id');
  }
  return windowId;
}

function paneTarget(paneId: string): string {
  if (!isPaneId(paneId)) {
    throw new Error('not a tmux pane id');
  }
  return paneId;
}

function sessionTarget(sessionId: string): string {
  if (!isSessionId(sessionId)) {
    throw new Error('not a tmux session id');
  }
  return `'${sessionId}'`;
}

/** Smallest and largest terminal belayterm will ask tmux for. */
export const MIN_COLUMNS = 2;
export const MIN_ROWS = 2;
export const MAX_COLUMNS = 1000;
export const MAX_ROWS = 500;

export function isTerminalSize(columns: unknown, rows: unknown): boolean {
  return (
    Number.isInteger(columns) &&
    Number.isInteger(rows) &&
    (columns as number) >= MIN_COLUMNS &&
    (columns as number) <= MAX_COLUMNS &&
    (rows as number) >= MIN_ROWS &&
    (rows as number) <= MAX_ROWS
  );
}

/** The size this client's terminal is. `WxH` is understood by every version captured, 3.1c included. */
export function refreshClientSize(columns: number, rows: number): ControlCommand {
  if (!isTerminalSize(columns, rows)) {
    throw new Error('terminal size out of range');
  }
  return line(`refresh-client -C ${String(columns)}x${String(rows)}`);
}

/**
 * Whether tmux leaves THIS client out when it works out how big the windows are (RTM F-29).
 * A flag of our own client, gone when it leaves: nothing on the server or session is set.
 * tmux 3.1 does not know `-f` and answers with an error (test/fixtures/tmux/sizes-*.txt).
 */
export function refreshIgnoreSize(ignore: boolean): ControlCommand {
  return line(`refresh-client -f ${ignore ? '' : '!'}ignore-size`);
}

/** One line per client. A control client's height is empty from 3.2 on; 3.1c has no flags. */
export const CLIENT_FORMAT = '#{client_name}|#{client_width}|#{client_height}|#{client_flags}';

/** This client's own name, then every client on the session, itself included: two replies. */
export function sessionClients(sessionId: string): ControlCommand {
  return line(`display-message -p "#{client_name}" ; list-clients -t ${sessionTarget(sessionId)} -F "${CLIENT_FORMAT}"`);
}
export const SESSION_CLIENTS_REPLIES = 2;

/*
 * One line per window. `#{pane_*}` here is the window's ACTIVE pane, which is the one a tab
 * shows. The name goes last because it may contain `|`.
 */
export const WINDOW_FIELDS = [
  '#{window_id}',
  '#{window_index}',
  '#{window_active}',
  '#{window_panes}',
  '#{pane_id}',
  '#{pane_width}',
  '#{pane_height}',
  '#{window_name}',
] as const;
export const WINDOW_FORMAT = WINDOW_FIELDS.join('|');

export function listWindows(sessionId: string): ControlCommand {
  return line(`list-windows -t ${sessionTarget(sessionId)} -F "${WINDOW_FORMAT}"`);
}

/**
 * The folder each pane of a window is in now, for the boxes that start from the open tab's
 * folder. `list-panes` and not `display-message`, which also runs strftime over what it prints.
 * The folder goes last because it may contain `|`.
 */
export const PANE_FOLDER_FORMAT = '#{pane_active}|#{pane_current_path}';

export function windowPaneFolders(windowId: string): ControlCommand {
  return line(`list-panes -t ${windowTarget(windowId)} -F "${PANE_FOLDER_FORMAT}"`);
}

export const CURSOR_FORMAT = '#{cursor_x}|#{cursor_y}|#{pane_width}|#{pane_height}';

/**
 * How many lines of a pane's history a new tab starts with, so it can be scrolled back
 * (owner, testing 0.1.6 on a Mac: a session opened with only its last screen, and nothing to
 * scroll to). tmux's default history-limit is 2000; the terminal keeps 5000. Bounded, because
 * a pane with `history-limit 100000` must not become a reply the parser refuses
 * (control.ts MAX_REPLY_LINES).
 */
export const SNAPSHOT_HISTORY_LINES = 2000;

/**
 * Where the cursor is, then the pane's history and screen — ONE line, so tmux runs both
 * before it does anything else. `-S -N` prints up to N history lines and then every screen
 * row, blank ones included, so the screen is always the last pane_height lines and the
 * cursor row still counts from its top (3.1c–3.5a, test/fixtures/tmux/control-*.txt).
 * Sent as two lines, pane output could land between the answers and the
 * cursor would be put back in the wrong place. Two replies come back, adjacent (verified on
 * 3.1c–3.5a, test/fixtures/tmux/control-*.txt).
 *
 * `-J`: a line tmux wrapped comes back as ONE line, which the terminal wraps again at the same
 * width, marking the rows as one. Without it each wrapped row arrived as a line of its own, so
 * a long URL copied out of a reopened tab came out in pieces (issue #40). The screen is the
 * same rows either way, so the cursor still lands where tmux had it.
 */
export function paneSnapshot(paneId: string): ControlCommand {
  const target = paneTarget(paneId);
  return line(
    `display-message -p -t ${target} "${CURSOR_FORMAT}" ; capture-pane -p -e -J -S -${String(SNAPSHOT_HISTORY_LINES)} -t ${target}`,
  );
}
export const PANE_SNAPSHOT_REPLIES = 2;

/**
 * Bytes per `send-keys` line. A paste of a few KiB becomes a few lines rather than one very
 * long one; tmux handles either, but its command parser is not built for megabyte lines.
 */
export const SEND_KEYS_CHUNK_BYTES = 256;

/** Keystrokes for one pane, as hex. Empty input sends nothing. */
export function sendKeys(paneId: string, bytes: Uint8Array): ControlCommand[] {
  const target = paneTarget(paneId);
  const commands: ControlCommand[] = [];
  for (let start = 0; start < bytes.length; start += SEND_KEYS_CHUNK_BYTES) {
    const hex = Array.from(bytes.subarray(start, start + SEND_KEYS_CHUNK_BYTES), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join(' ');
    commands.push(line(`send-keys -t ${target} -H ${hex}`));
  }
  return commands;
}

export function selectWindow(windowId: string): ControlCommand {
  return line(`select-window -t ${windowTarget(windowId)}`);
}

export function newWindow(sessionId: string): ControlCommand {
  return line(`new-window -t ${sessionTarget(sessionId)}`);
}

/** The longest window name belayterm will set. */
export const MAX_WINDOW_NAME_LENGTH = 64;

/**
 * A window name belayterm will hand tmux. It goes single-quoted, where tmux 3.x reads nothing
 * but the closing quote — `'a;b'` names a window `a;b` on 3.1c, 3.2a, 3.4 and 3.5a, checked —
 * so `'` is what must be kept out; the rest keeps names plain. The renderer's copy
 * (`isValidWindowName`) is held to this one by test/main/tmux-control.test.ts.
 */
export function isWindowName(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_WINDOW_NAME_LENGTH &&
    /^[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$/.test(value)
  );
}

/**
 * Names a window, which also turns off tmux's automatic renaming for it — so the name stays
 * instead of following whatever program runs next. Single-quoted: tmux 3.x reads nothing
 * inside but the closing quote, and `isWindowName` keeps quotes out.
 */
export function renameWindow(windowId: string, name: string): ControlCommand {
  if (!isWindowName(name)) {
    throw new Error('refusing a window name tmux might read as more than a name');
  }
  return line(`rename-window -t ${windowTarget(windowId)} '${name}'`);
}

/** Ends the window and everything running in it. Only ever sent after the user chose Kill. */
export function killWindow(windowId: string): ControlCommand {
  return line(`kill-window -t ${windowTarget(windowId)}`);
}

/** Ends the session. Only ever sent after the user chose Kill. */
export function killSession(sessionId: string): ControlCommand {
  return line(`kill-session -t ${sessionTarget(sessionId)}`);
}

/*
 * The session journal (DESIGN §8 phase 7c): each pane's output appended, by tmux's own
 * `pipe-pane`, to a file on the host, in the folder the pane is working in, so the record
 * outlives belayterm, the connection and the laptop. tmux keeps writing after a detach.
 *
 * Where: `<pane's folder>/.belayterm/journal/<session>-<window>.<pane>-<date>.log`, the folder
 * made 0700 and the files 0600 (umask), with a `.belayterm/.gitignore` of `*` so a journal in
 * a project never ends up in a commit. Each start of a pipe is a new dated file.
 *
 * How it is built, every part checked on 3.1c, 3.2a, 3.4 and 3.5a (test/fixtures/tmux/
 * journal-tmux-*.txt, test/integration):
 *  - tmux expands formats in the command when it starts the pipe: `#{q:...}` shell-quotes the
 *    folder, and `#{s/.../_/:session_name}` keeps the name to characters safe in a file name.
 *  - tmux also runs the command through strftime, which is where the date comes from; a `%`
 *    of our own would have to be `%%`. There is none.
 *  - The command holds no `'`, `"`, `$` or backslash. It travels inside one quoted string for
 *    `pipe-pane` and inside two for a hook, and tmux reads `$NAME` in double quotes as its own
 *    environment: a quote or a `$` in here would be read by tmux, not by the shell. `set -f`
 *    is what lets `echo *` be written without quotes.
 *  - The writer is plain `cat`, which writes what it reads at once everywhere. `head -c` was
 *    tried first and lost output: GNU head buffers (the file stayed EMPTY on Debian and
 *    Ubuntu) and BusyBox head kept the typed command but not what it printed.
 *  - The size cap is the kernel's: `ulimit -f` (POSIX, in 512-byte blocks for /bin/sh, which
 *    is what tmux runs this with). At the cap `cat` is stopped, the file stays at exactly the
 *    cap, the pane runs on, and tmux reports the pane as not writing from its next output.
 */
export const JOURNAL_CAP_BYTES = 128 * 1024 * 1024;
const JOURNAL_CAP_BLOCKS = JOURNAL_CAP_BYTES / 512;
const JOURNAL_DIR = '#{q:pane_current_path}/.belayterm';
const JOURNAL_FILE = `${JOURNAL_DIR}/journal/#{s/[^A-Za-z0-9._-]/_/:session_name}-#{window_index}.#{pane_index}-%Y%m%d-%H%M%S.log`;
export const JOURNAL_SHELL_COMMAND =
  `set -f; umask 077; ulimit -f ${String(JOURNAL_CAP_BLOCKS)}; mkdir -p ${JOURNAL_DIR}/journal && ` +
  `(test -e ${JOURNAL_DIR}/.gitignore || echo * > ${JOURNAL_DIR}/.gitignore) && exec cat >> ${JOURNAL_FILE}`;

if (/['"$\\\n]/.test(JOURNAL_SHELL_COMMAND)) {
  throw new Error('the journal command must not contain a quote, a $, a backslash or a newline');
}

/**
 * The hook slot belayterm uses. An indexed slot, so the user's own hooks on the same event
 * stay, and turning the journal off removes only this one (checked on every version).
 */
export const JOURNAL_HOOK_INDEX = 77;
const JOURNAL_HOOKS = ['after-new-window', 'after-split-window'] as const;

/** A session option saying belayterm's journal is on: it lives as long as the session. */
export const JOURNAL_OPTION = '@belayterm-journal';

/** Starts the journal of one pane; `-o` leaves a pane that already has a pipe alone. */
export function journalPane(paneId: string): ControlCommand {
  return line(`pipe-pane -o -t ${paneTarget(paneId)} '${JOURNAL_SHELL_COMMAND}'`);
}

/** Stops whatever pipe one pane has. */
export function closePanePipe(paneId: string): ControlCommand {
  return line(`pipe-pane -t ${paneTarget(paneId)}`);
}

/**
 * Turns the journal on for the session: windows and panes made later, by anyone, while
 * belayterm is closed too, are journalled by the hooks; the option marks the session.
 */
export function journalOn(sessionId: string): ControlCommand[] {
  const target = sessionTarget(sessionId);
  return [
    ...JOURNAL_HOOKS.map((hook) =>
      line(`set-hook -t ${target} '${hook}[${String(JOURNAL_HOOK_INDEX)}]' "pipe-pane -o '${JOURNAL_SHELL_COMMAND}'"`),
    ),
    line(`set-option -t ${target} ${JOURNAL_OPTION} on`),
  ];
}

/** Removes belayterm's hooks and the mark; the user's own hooks are other slots. */
export function journalOff(sessionId: string): ControlCommand[] {
  const target = sessionTarget(sessionId);
  return [
    ...JOURNAL_HOOKS.map((hook) => line(`set-hook -u -t ${target} '${hook}[${String(JOURNAL_HOOK_INDEX)}]'`)),
    line(`set-option -u -t ${target} ${JOURNAL_OPTION}`),
  ];
}

/**
 * Whether the journal is on, and which panes are writing: the mark (empty when unset), then
 * one `%id|0/1` line per pane of the session. One line, two replies, adjacent.
 */
export function journalStatus(sessionId: string): ControlCommand {
  const target = sessionTarget(sessionId);
  return line(`display-message -p -t ${target} "#{${JOURNAL_OPTION}}" ; list-panes -s -t ${target} -F "#{pane_id}|#{pane_pipe}"`);
}
export const JOURNAL_STATUS_REPLIES = 2;
