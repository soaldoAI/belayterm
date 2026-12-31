/**
 * The dashboard's rules (DESIGN §5, "The dashboard", RTM F-96): which windows are agents, which
 * column each is in, and since when. Built from the sessions belayterm already lists, so nothing
 * more is asked of a server. Dashboard.tsx draws it.
 *
 * Two things a listing cannot say are remembered on this computer, in the marks: that an agent
 * was seen working (so that one which stopped is told from one that was never given anything to
 * do), and that the user called its work done. belayterm itself never calls anything done.
 */
import type { AgentStatus, TaskAgent, TaskRecord, WindowAgentStatus } from '../shared/ipc';
import { kindLabel } from './attention';
import type { Host, TmuxSession } from './types';

export type BoardColumn = 'working' | 'needs-you' | 'check' | 'done';

export interface Mark {
  status: AgentStatus | null;
  /** When it got that status, by this computer's clock; 0 when belayterm did not see it happen. */
  at: number;
  worked: boolean;
  done: boolean;
}
export type Marks = Readonly<Record<string, Mark>>;

export interface AgentCard {
  key: string;
  hostId: string;
  /** What a click opens; null when there is no window any more. */
  target: { host: Host; session: TmuxSession; windowId: string } | null;
  name: string;
  /** The project's folder name, or null when the folder is not known. */
  project: string | null;
  place: string;
  /** What it was asked to do, for a task started here. Null: not known, and not guessed. */
  title: string | null;
  task: TaskRecord | null;
  column: BoardColumn;
  /** Nothing new for so long that it cannot be told whether it works. In Working, but apart. */
  silent: boolean;
  failed: boolean;
  text: string;
  since: number;
}

export interface Board {
  cards: AgentCard[];
  /** Agents that are open and were not seen working: named on request, never counted as work. */
  idle: AgentCard[];
  /** Tasks on servers that are not connected, about which nothing can be said. */
  unreachable: number;
}

/** Codex and others print nothing for a while when they think. Longer than this is silence. */
export const SILENT_AFTER_MS = 10 * 60_000;

const windowKey = (hostId: string, sessionId: string, createdAt: number | undefined, windowId: string): string =>
  `${hostId} ${sessionId} ${String(createdAt ?? 0)} ${windowId}`;

const listed = (host: Host): boolean => host.state === 'connected' && (host.sessionsStatus === 'ready' || host.sessions.length > 0);

/** `~/shop-tasks/add-vat`, a task's own copy, belongs to the project `shop`. */
function projectOf(folder: string | null): string | null {
  if (folder === null) return null;
  const parts = folder.replace(/-tasks\/[^/]+$/, '').split('/').filter((part) => part !== '');
  return parts.at(-1) ?? '/';
}

interface Found {
  key: string;
  host: Host;
  session: TmuxSession;
  window: WindowAgentStatus;
  number: number | null;
  task: TaskRecord | null;
}

/** Every window with an agent in it, and every window a task was started in, whatever it runs now. */
function findAgents(hosts: readonly Host[], tasks: readonly TaskRecord[]): Found[] {
  const found: Found[] = [];
  for (const host of hosts) {
    if (!listed(host)) continue;
    for (const session of host.sessions) {
      session.windowStatuses.forEach((window, index) => {
        const task =
          tasks.find(
            (each) =>
              each.hostId === host.id && each.sessionId === session.id && each.sessionCreatedAt === session.createdAt && each.windowId === window.windowId,
          ) ?? null;
        if (window.agent === true || task !== null) {
          found.push({
            key: windowKey(host.id, session.id, session.createdAt, window.windowId),
            host,
            session,
            window,
            number: session.windowStatuses.length > 1 ? index + 1 : null,
            task,
          });
        }
      });
    }
  }
  return found;
}

/**
 * The marks after a listing. `seen` holds the windows met since belayterm started: a change that
 * happened while it was closed has no known time. Returns `previous` itself when nothing changed.
 */
export function nextMarks(previous: Marks, hosts: readonly Host[], tasks: readonly TaskRecord[], seen: Set<string>, now: number): Marks {
  const next: Record<string, Mark> = {};
  const answered = hosts.filter((host) => host.state === 'connected' && host.sessionsStatus === 'ready').map((host) => `${host.id} `);
  // Kept while its server cannot be asked; dropped once the server says the window is gone.
  for (const [key, mark] of Object.entries(previous)) {
    if (!answered.some((prefix) => key.startsWith(prefix))) next[key] = mark;
  }
  for (const task of tasks) {
    const key = windowKey(task.hostId, task.sessionId, task.sessionCreatedAt, task.windowId);
    const mark = previous[key];
    if (mark !== undefined) next[key] = mark;
  }
  for (const { key, window } of findAgents(hosts, tasks)) {
    const before = previous[key];
    const { status } = window;
    const active = status === 'running' || status === 'awaiting-you';
    const changed = before?.status !== status;
    next[key] =
      before !== undefined && !changed
        ? before
        : {
            status,
            at: seen.has(key) ? now : 0,
            // A question counts only when the agent says it asks: a guess is often just its empty input line.
            worked: before?.worked === true || status === 'running' || (status === 'awaiting-you' && window.reported === true),
            done: before?.done === true && !active,
          };
    seen.add(key);
  }
  const keys = Object.keys(next);
  return keys.length === Object.keys(previous).length && keys.every((key) => next[key] === previous[key]) ? previous : next;
}

export function setDone(marks: Marks, key: string, done: boolean): Marks {
  const mark = marks[key] ?? { status: null, at: 0, worked: true, done: false };
  return { ...marks, [key]: { ...mark, worked: true, done } };
}

function placed(found: Found, mark: Mark | undefined, now: number): Pick<AgentCard, 'column' | 'silent' | 'failed' | 'text'> | null {
  const { window, task } = found;
  const put = (column: BoardColumn, text: string, more: { silent?: boolean; failed?: boolean } = {}) => ({ column, text, silent: false, failed: false, ...more });
  const ended = (text: string) => (mark?.done === true ? put('done', 'You marked it done') : put('check', text));
  if (window.ended === true) return ended('Ended. The server has not said how');
  switch (window.status) {
    case 'running':
      return put('working', 'Working');
    case 'awaiting-you':
      return put('needs-you', kindLabel('awaiting', window));
    case 'failed':
      return mark?.done === true ? ended('') : put('needs-you', 'Failed: its program ended with an error', { failed: true });
    case 'stopped':
      return mark?.worked === true || task !== null ? ended('Stopped') : null;
    case 'finished':
      return ended('Its program has ended');
    case 'idle-shell':
      return ended('The agent has closed');
    case null: {
      const silent = mark !== undefined && mark.at > 0 && now - mark.at >= SILENT_AFTER_MS;
      return put('working', silent ? 'Silent: can’t tell if it is working' : 'No new output', { silent });
    }
  }
}

export function buildBoard(hosts: readonly Host[], tasks: readonly TaskRecord[], marks: Marks, now: number): Board {
  const board: Board = { cards: [], idle: [], unreachable: 0 };
  const found = findAgents(hosts, tasks);
  for (const each of found) {
    const { key, host, session, window, number, task } = each;
    const folder = task?.folder ?? session.folder;
    const base = {
      key,
      hostId: host.id,
      target: { host, session, windowId: window.windowId },
      name: number === null ? session.name : `${session.name} · ${String(number)}`,
      project: projectOf(folder),
      place: `${host.alias}${folder === null ? '' : ` · ${folder}`}`,
      title: task?.title ?? null,
      task,
      since: marks[key]?.at ?? 0,
    };
    const where = placed(each, marks[key], now);
    if (where === null) {
      board.idle.push({ ...base, column: 'check', silent: false, failed: false, text: 'Idle' });
    } else {
      board.cards.push({ ...base, ...where });
    }
  }
  const keys = new Set(found.map((each) => each.key));
  for (const task of tasks) {
    const key = windowKey(task.hostId, task.sessionId, task.sessionCreatedAt, task.windowId);
    if (keys.has(key)) continue;
    const host = hosts.find((each) => each.id === task.hostId);
    // While a first listing is on its way, nothing can be said either.
    if (host === undefined || host.state !== 'connected' || host.sessionsStatus !== 'ready') {
      board.unreachable += 1;
      continue;
    }
    const done = marks[key]?.done === true;
    board.cards.push({
      key,
      hostId: task.hostId,
      target: null,
      name: task.sessionName,
      project: projectOf(task.folder),
      place: `${host.alias} · ${task.folder}`,
      title: task.title,
      task,
      column: done ? 'done' : 'check',
      silent: false,
      failed: false,
      text: done ? 'You marked it done' : 'Its window is closed. How it ended is not known',
      since: 0,
    });
  }
  return board;
}

/** The cards of one column in the order shown: what has waited longest first where someone has to act. */
export function inColumn(cards: readonly AgentCard[], column: BoardColumn): AgentCard[] {
  const own = cards.filter((card) => card.column === column && !card.silent);
  // Not known sorts last: it must not push away one that is known to have waited an hour.
  return column === 'needs-you' || column === 'check' ? own.sort((a, b) => (a.since || Infinity) - (b.since || Infinity) || 0) : own;
}

export function matches(card: Pick<AgentCard, 'name' | 'project' | 'title' | 'place'>, find: string): boolean {
  const wanted = find.trim().toLowerCase();
  return wanted === '' || `${card.name} ${card.project ?? ''} ${card.title ?? ''} ${card.place}`.toLowerCase().includes(wanted);
}

/** How long, for a card: `now`, `5 min`, `3 h`. Empty when it is not known. */
export function howLong(since: number, now: number): string {
  if (since === 0) return '';
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${String(minutes)} min`;
  const hours = Math.floor(minutes / 60);
  return hours < 48 ? `${String(hours)} h` : `${String(Math.floor(hours / 24))} days`;
}

/** Something to do later. Its text stays on this computer until the user starts it. */
export interface Todo {
  id: string;
  brief: string;
  hostId: string;
  folder: string;
  agent: TaskAgent;
}

const MARKS_KEY = 'belayterm.board';
const TODO_KEY = 'belayterm.todo';
const LAYOUT_KEY = 'belayterm.boardLayout';
const MAX_KEPT = 500;

/** Agents and terminal together, the terminal alone, or the agents alone. */
export type BoardLayout = 'both' | 'terminal' | 'agents';

function load(key: string): unknown {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? 'null') as unknown;
  } catch {
    return null;
  }
}

function save(key: string, value: unknown): void {
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Not remembered; the dashboard still works until belayterm closes.
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

export function loadMarks(): Marks {
  const stored = load(MARKS_KEY);
  const marks: Record<string, Mark> = {};
  if (!isRecord(stored)) return marks;
  for (const [key, value] of Object.entries(stored).slice(0, MAX_KEPT)) {
    if (isRecord(value) && typeof value['at'] === 'number') {
      marks[key] = {
        status: typeof value['status'] === 'string' ? (value['status'] as AgentStatus) : null,
        at: value['at'],
        worked: value['worked'] === true,
        done: value['done'] === true,
      };
    }
  }
  return marks;
}

export const saveMarks = (marks: Marks): void => save(MARKS_KEY, marks);

export function loadTodos(): Todo[] {
  const stored = load(TODO_KEY);
  if (!Array.isArray(stored)) return [];
  return (stored as unknown[])
    .filter((each): each is Record<string, unknown> => isRecord(each) && ['id', 'brief', 'hostId', 'folder', 'agent'].every((field) => typeof each[field] === 'string'))
    .slice(0, MAX_KEPT)
    .map((each) => each as unknown as Todo);
}

export const saveTodos = (todos: readonly Todo[]): void => save(TODO_KEY, todos);

export function loadBoardLayout(): BoardLayout {
  const stored = load(LAYOUT_KEY);
  return stored === 'terminal' || stored === 'agents' ? stored : 'both';
}

export const saveBoardLayout = (layout: BoardLayout): void => save(LAYOUT_KEY, layout);
