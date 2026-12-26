/**
 * Reading what tmux printed. Tested against output captured from real tmux 3.1c–3.5a
 * (test/fixtures/tmux), never against strings written by hand.
 *
 * Nothing tmux prints on stderr leaves this file. It is read to tell "no server yet" from a
 * real failure, and then reduced to a code: a tmux error message names the socket path, which
 * contains the remote user's uid and sometimes their username (DESIGN §6).
 */
import type { SessionProblem, TmuxSessionSummary } from '../../shared/ipc.js';
import { NO_SUCH_FOLDER_EXIT, TMUX_NOT_FOUND_EXIT } from './commands.js';

/** What came back from a remote command. Produced by the transport's `run`. */
export interface RemoteResult {
  /** Null when the command ended on a signal or the server sent no exit status. */
  code: number | null;
  stdout: string;
  stderr: string;
}

const FIELD_COUNT_BEFORE_NAME = 5;
const SESSION_ID = /^\$\d+$/;
const COUNT = /^\d+$/;

/** Far more than anyone runs; a list longer than this is a server misbehaving. */
export const MAX_SESSIONS = 1000;
/** Names past this are cut, visibly: the sidebar has room for a fraction of it anyway. */
export const MAX_DISPLAY_NAME_LENGTH = 128;

/*
 * Characters that change how text LOOKS without being visible: bidi overrides and isolates
 * (U+202A–202E, U+2066–2069), zero-width joiners and spaces, and every other Unicode "format"
 * character (\p{Cf}), plus the line and paragraph separators. tmux escapes control characters
 * but passes these through, so a server could name a session to read as another one — `prod`
 * reversed behind U+202E — in the sidebar and the tooltip. They are replaced with a visible
 * mark, never silently dropped, so a name that tried it still looks wrong.
 * (Security review, 2026-12-22.)
 */
const INVISIBLE = /[\p{Cf}\u2028\u2029]/gu;

/** A server-chosen name, made safe to show: no invisible characters, bounded length. */
export function displayName(raw: string): string {
  const visible = raw.replace(INVISIBLE, '\uFFFD');
  const characters = [...visible];
  return characters.length > MAX_DISPLAY_NAME_LENGTH
    ? `${characters.slice(0, MAX_DISPLAY_NAME_LENGTH - 1).join('')}…`
    : visible;
}

/**
 * One `list-sessions -F SESSION_FORMAT` line, or null if it is not one.
 *
 * Split on the first five `|` only: the name is last because it may contain `|` itself.
 */
function parseLine(line: string): TmuxSessionSummary | null {
  const parts = line.split('|');
  if (parts.length <= FIELD_COUNT_BEFORE_NAME) {
    return null;
  }
  const [id, windows, attached, created, activity] = parts;
  const name = parts.slice(FIELD_COUNT_BEFORE_NAME).join('|');
  if (
    id === undefined ||
    !SESSION_ID.test(id) ||
    ![windows, attached, created, activity].every((field) => field !== undefined && COUNT.test(field)) ||
    name === ''
  ) {
    return null;
  }
  return {
    id,
    name: displayName(name),
    windows: Number(windows),
    attachedClients: Number(attached),
    createdAt: Number(created),
    lastActivityAt: Number(activity),
    // Filled in from the `@path|` lines that follow; none until then.
    folder: null,
    // Filled in by agent-status.ts from a separate report; none until then.
    agentStatus: null,
    windowStatuses: [],
  };
}

/**
 * The sessions in `list-sessions` output, in the order tmux printed them (by name).
 *
 * Null if ANY line fails to parse. A line we cannot read means the output is not what this
 * parser was written against — an unknown tmux, or something printing from a shell startup
 * file — and showing the lines we could read would present a partial list as the whole one.
 */
export function parseSessionList(stdout: string): TmuxSessionSummary[] | null {
  const sessions: TmuxSessionSummary[] = [];
  const folders = new Map<string, string | null>();
  let lastFolderOf: string | null = null;
  // Only the newline that ends the output is dropped: an empty line inside the folder lines
  // is part of a folder name, and must count as one.
  const body = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  for (const line of body.split('\n')) {
    if (line.startsWith(FOLDER_MARK)) {
      const rest = line.slice(FOLDER_MARK.length);
      const bar = rest.indexOf('|');
      const id = bar < 0 ? '' : rest.slice(0, bar);
      if (!SESSION_ID.test(id)) {
        return null;
      }
      folders.set(id, displayFolder(rest.slice(bar + 1)));
      lastFolderOf = id;
      continue;
    }
    if (lastFolderOf !== null) {
      // Past the first folder line, anything else is the rest of a folder name that held a
      // newline. Which line belongs to what is then guesswork, so that folder is not shown.
      folders.set(lastFolderOf, null);
      continue;
    }
    if (line === '') {
      continue;
    }
    const session = parseLine(line);
    if (session === null) {
      return null;
    }
    sessions.push(session);
    if (sessions.length > MAX_SESSIONS) {
      return null;
    }
  }
  return sessions.map((session) => ({ ...session, folder: folders.get(session.id) ?? null }));
}

const FOLDER_MARK = '@path|';
/** Control characters (C0, DEL, C1): a path may hold them, a sidebar row must not. */
const CONTROL = /\p{Cc}/gu;
/** Longer than any real project path; past it, the line is not shown as a folder. */
export const MAX_FOLDER_LENGTH = 1024;
/** A home folder at the start, shown as `~`: shorter, and the username need not be on screen. */
const HOME = /^(\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/;

/** A server-reported folder, made safe to show, or null if it is not an absolute path. */
export function displayFolder(raw: string): string | null {
  if (!raw.startsWith('/') || raw.length > MAX_FOLDER_LENGTH) {
    return null;
  }
  const visible = raw.replace(INVISIBLE, '\uFFFD').replace(CONTROL, '\uFFFD');
  const shortened = visible.replace(HOME, '~');
  // A trailing slash would make `~/app` and `~/app/` two groups.
  return shortened.length > 1 ? shortened.replace(/\/+$/, '') : shortened;
}

/*
 * What tmux says when there is no server to ask, which just means no sessions yet. The
 * wording differs by whether the socket directory exists, not by version: "error connecting
 * to …" when it does not (every captured version), "no server running on …" when it does.
 */
const NO_SERVER = /^(no server running on |error connecting to )/m;
const DUPLICATE = /^duplicate session: /m;

export type ListOutcome = { ok: true; sessions: TmuxSessionSummary[] } | { ok: false; problem: SessionProblem };

export function readListResult(result: RemoteResult): ListOutcome {
  if (result.code === null) {
    // The channel closed with no exit status: the connection went, or tmux was killed.
    return { ok: false, problem: 'connection-lost' };
  }
  if (result.code === 0) {
    const sessions = parseSessionList(result.stdout);
    return sessions === null ? { ok: false, problem: 'unreadable-output' } : { ok: true, sessions };
  }
  if (result.code === TMUX_NOT_FOUND_EXIT) {
    return { ok: false, problem: 'tmux-not-installed' };
  }
  if (result.code === 1 && NO_SERVER.test(result.stderr)) {
    return { ok: true, sessions: [] };
  }
  return { ok: false, problem: 'tmux-failed' };
}

export type WindowTextOutcome = { ok: true; lines: string[] } | { ok: false; problem: SessionProblem };

/**
 * What `readWindowCommand` printed, as its last `lines` lines with trailing blank ones (the
 * empty rest of the screen) dropped. tmux exits 1 for a window that is gone.
 */
export function readWindowText(result: RemoteResult, lines: number): WindowTextOutcome {
  if (result.code === null) {
    return { ok: false, problem: 'connection-lost' };
  }
  if (result.code === TMUX_NOT_FOUND_EXIT) {
    return { ok: false, problem: 'tmux-not-installed' };
  }
  if (result.code !== 0) {
    return { ok: false, problem: 'tmux-failed' };
  }
  const all = result.stdout.split('\n').map((line) => line.replace(/\s+$/, ''));
  while (all.length > 0 && all[all.length - 1] === '') {
    all.pop();
  }
  return { ok: true, lines: all.slice(-lines) };
}

export type CreateOutcome = { ok: true } | { ok: false; problem: SessionProblem };

export function readCreateResult(result: RemoteResult): CreateOutcome {
  if (result.code === null) {
    // The channel closed with no exit status: the connection went, or tmux was killed.
    return { ok: false, problem: 'connection-lost' };
  }
  if (result.code === 0) {
    return { ok: true };
  }
  if (result.code === TMUX_NOT_FOUND_EXIT) {
    return { ok: false, problem: 'tmux-not-installed' };
  }
  if (result.code === NO_SUCH_FOLDER_EXIT) {
    return { ok: false, problem: 'no-such-folder' };
  }
  if (result.code === 1 && DUPLICATE.test(result.stderr)) {
    return { ok: false, problem: 'session-exists' };
  }
  return { ok: false, problem: 'tmux-failed' };
}
