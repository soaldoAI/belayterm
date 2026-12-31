/**
 * The dashboard's rules (DESIGN §5, "The dashboard"): a card says only what is known, a stopped
 * agent is for the user to check, and only the user calls work done.
 */
import { beforeEach, describe, expect, it } from 'vitest';

import type { TaskRecord, WindowAgentStatus } from '@shared/ipc';
import { buildBoard, howLong, inColumn, loadMarks, loadTodos, matches, nextMarks, saveMarks, setDone, SILENT_AFTER_MS, type Marks } from '../../src/renderer/board';
import type { Host } from '../../src/renderer/types';

type Window = Partial<WindowAgentStatus>;
const host = (windows: Window[], over: Partial<Host> = {}): Host =>
  ({
    id: 'web', alias: 'web', state: 'connected', sessionsStatus: 'ready',
    sessions: windows.map((window, i) => ({
      id: `$${String(i)}`, name: `s${String(i)}`, attached: false, attachedClients: 0, windowCount: 1, agentStatus: null, windows: [], folder: '~/code/shop', createdAt: 500,
      windowStatuses: [{ windowId: `@${String(i)}`, status: null, agent: true, ...window }],
    })),
    ...over,
  }) as unknown as Host;
const task = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 't', title: 'Add VAT', hostId: 'web', agent: 'claude-code', folder: '~/code/shop-tasks/add-vat', branch: 'task/add-vat',
  sessionName: 'add-vat', sessionId: '$0', sessionCreatedAt: 500, windowId: '@0', startedAt: 0, ...over,
});

/** Lists the same windows with these statuses, a minute apart, and returns the last board. */
function after(steps: Window[], tasks: TaskRecord[] = []): { board: ReturnType<typeof buildBoard>; marks: Marks } {
  const seen = new Set<string>();
  let marks: Marks = {};
  let now = 0;
  for (const window of steps) {
    now += 60_000;
    marks = nextMarks(marks, [host([window])], tasks, seen, now);
  }
  return { board: buildBoard([host([steps.at(-1)!])], tasks, marks, now), marks };
}

describe('which column', () => {
  it.each([
    [{ status: 'running' }, 'working', 'Working'],
    [{ status: null }, 'working', 'No new output'],
    [{ status: 'awaiting-you' }, 'needs-you', 'May be waiting for you'],
    [{ status: 'awaiting-you', reported: true, asks: 'permission' }, 'needs-you', 'Asks for your permission'],
    [{ status: 'failed' }, 'needs-you', 'Failed: its program ended with an error'],
    [{ status: 'finished' }, 'check', 'Its program has ended'],
    [{ status: null, ended: true }, 'check', 'Ended. The server has not said how'],
  ] as [Window, string, string][])('%o is in %s', (window, column, text) => {
    expect(after([window]).board.cards).toMatchObject([{ column, text }]);
  });

  it('an agent that stopped after work is to check; one that was never seen working is idle', () => {
    expect(after([{ status: 'running' }, { status: 'stopped' }]).board.cards).toMatchObject([{ column: 'check', text: 'Stopped', since: 120_000 }]);
    const { board } = after([{ status: 'stopped' }]);
    expect(board.cards).toEqual([]);
    expect(board.idle.map((card) => card.name)).toEqual(['s0']);
    // A task was given to it, whether or not belayterm saw it at work.
    expect(after([{ status: 'stopped' }], [task()]).board.cards).toMatchObject([{ column: 'check', title: 'Add VAT', project: 'shop' }]);
  });

  it('a guessed "waiting" is no proof of work: Codex at its empty prompt', () => {
    expect(after([{ status: 'awaiting-you' }]).marks['web $0 500 @0']?.worked).toBe(false);
  });

  it('other programs are not agents', () => {
    const plain = host([{ status: 'running' }]);
    delete plain.sessions[0]!.windowStatuses[0]!.agent;
    expect(buildBoard([plain], [], {}, 0).cards).toEqual([]);
  });

  it('nothing new for ten minutes is silent, and apart from the working ones', () => {
    const seen = new Set(['web $0 500 @0']);
    const marks = nextMarks({}, [host([{ status: null }])], [], seen, 1000);
    const at = (now: number) => buildBoard([host([{ status: null }])], [], marks, now).cards;
    expect(at(1000 + SILENT_AFTER_MS - 1)[0]?.silent).toBe(false);
    expect(at(1000 + SILENT_AFTER_MS)[0]?.silent).toBe(true);
    expect(inColumn(at(1000 + SILENT_AFTER_MS), 'working')).toEqual([]);
  });
});

describe('done is the user’s word', () => {
  it('stays through later listings, can be taken back, and ends when the agent works again', () => {
    const { marks } = after([{ status: 'running' }, { status: 'stopped' }]);
    const key = Object.keys(marks)[0]!;
    const stopped = [host([{ status: 'stopped' }])];
    const done = setDone(marks, key, true);
    expect(nextMarks(done, stopped, [], new Set([key]), 9e6)).toBe(done);
    expect(buildBoard(stopped, [], done, 0).cards).toMatchObject([{ column: 'done' }]);
    expect(buildBoard(stopped, [], setDone(done, key, false), 0).cards).toMatchObject([{ column: 'check' }]);
    const again = nextMarks(done, [host([{ status: 'running' }])], [], new Set([key]), 9e6);
    expect(nextMarks(again, stopped, [], new Set([key]), 9e6)[key]?.done).toBe(false);
  });
});

describe('what is not known is not made up', () => {
  it('a change while belayterm was closed has no time', () => {
    const { marks } = after([{ status: 'running' }, { status: 'running' }]);
    const next = nextMarks(marks, [host([{ status: 'stopped' }])], [], new Set(), 9e6);
    expect(buildBoard([host([{ status: 'stopped' }])], [], next, 9e6).cards).toMatchObject([{ column: 'check', since: 0 }]);
    expect(howLong(0, 9e6)).toBe('');
  });

  it('a server that is not connected keeps its marks, and its tasks are only counted', () => {
    const { marks } = after([{ status: 'running' }]);
    const away = [host([], { state: 'offline', sessionsStatus: 'not-asked' })];
    expect(nextMarks(marks, away, [], new Set(), 0)).toBe(marks);
    expect(buildBoard(away, [task()], marks, 0)).toEqual({ cards: [], idle: [], unreachable: 1 });
  });

  it('does not jump while a new listing is on its way, and claims nothing before the first one', () => {
    const { marks } = after([{ status: 'running' }], [task()]);
    expect(buildBoard([host([{ status: 'running' }], { sessionsStatus: 'loading' })], [task()], marks, 0).cards).toMatchObject([{ column: 'working' }]);
    for (const sessionsStatus of ['loading', 'timed-out'] as const) {
      expect(buildBoard([host([], { sessionsStatus })], [task()], marks, 0)).toMatchObject({ cards: [], unreachable: 1 });
    }
  });

  it('a window that is gone loses its mark; a task whose window is gone says so', () => {
    const { marks } = after([{ status: 'running' }]);
    expect(nextMarks(marks, [host([])], [], new Set(), 0)).toEqual({});
    const { cards } = buildBoard([host([])], [task()], {}, 0);
    expect(cards).toMatchObject([{ column: 'check', target: null, text: 'Its window is closed. How it ended is not known' }]);
  });

  it('after a restart, another session with the same id is not this task', () => {
    const { cards } = buildBoard([host([{ status: 'running' }])], [task({ sessionCreatedAt: 499 })], {}, 0);
    expect(cards.map((card) => [card.name, card.title, card.column])).toEqual([
      ['s0', null, 'working'],
      ['add-vat', 'Add VAT', 'check'],
    ]);
  });
});

it('oldest first where someone has to act, unknown times last; listing order elsewhere', () => {
  const card = (name: string, column: string, since: number) => ({ name, column, since, silent: false }) as never;
  const cards = [card('new', 'needs-you', 50), card('unknown', 'needs-you', 0), card('old', 'needs-you', 10), card('b', 'working', 9), card('a', 'working', 3)];
  expect(inColumn(cards, 'needs-you').map((each) => each.name)).toEqual(['old', 'new', 'unknown']);
  expect(inColumn(cards, 'working').map((each) => each.name)).toEqual(['b', 'a']);
});

it('finds by name, project, task and server', () => {
  const card = { name: 'add-vat', project: 'shop', title: 'VAT on invoices', place: 'web · ~/shop' };
  for (const find of ['', 'vat', 'SHOP', 'invoice', 'web']) expect(matches(card, find)).toBe(true);
  expect(matches(card, 'login')).toBe(false);
});

describe('what is kept on this computer', () => {
  beforeEach(() => window.localStorage.clear());
  it('comes back, and rubbish is dropped', () => {
    const { marks } = after([{ status: 'running' }]);
    saveMarks(marks);
    expect(loadMarks()).toEqual(marks);
    for (const bad of ['{', '[]', '{"a":1}', 'null']) {
      window.localStorage.setItem('belayterm.board', bad);
      expect(loadMarks()).toEqual({});
    }
    window.localStorage.setItem('belayterm.todo', '[{"id":"1"},3]');
    expect(loadTodos()).toEqual([]);
  });
});
