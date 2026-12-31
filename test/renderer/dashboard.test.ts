/**
 * The dashboard on screen (DESIGN §5, "The dashboard"): each card in its column with what is
 * known, nothing opened or finished without a click, and what waits for the user named on top.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentCard, Board, BoardLayout, Todo } from '../../src/renderer/board';
import { Dashboard } from '../../src/renderer/components/Dashboard';
import { clampLowHeight, SplitBar } from '../../src/renderer/components/SplitBar';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const mocks = { onOpen: vi.fn(), onDone: vi.fn(), onForget: vi.fn(), onNewTask: vi.fn(), onStartTodo: vi.fn(), onRemoveTodo: vi.fn(), onLayout: vi.fn() };

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  for (const mock of Object.values(mocks)) mock.mockReset();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const card = (name: string, over: Partial<AgentCard> = {}): AgentCard => ({
  key: `web ${name}`, hostId: 'web', target: {} as never, name, project: 'shop', place: 'web · ~/shop', title: null, task: null, column: 'working', silent: false, failed: false, text: 'Working', since: 0, ...over,
});
const todo: Todo = { id: 'later', brief: 'Update the help page.\nAll of it.', hostId: 'web', folder: '~/site', agent: 'codex' };
function show(cards: AgentCard[], over: { board?: Partial<Board>; todos?: Todo[]; layout?: BoardLayout; openKey?: string } = {}): void {
  act(() =>
    root.render(
      createElement(Dashboard, { board: { cards, idle: [], unreachable: 0, ...over.board }, todos: over.todos ?? [], openKey: over.openKey ?? null, layout: over.layout ?? 'both', now: 10 * 60_000, ...mocks }),
    ),
  );
}
const labels = (): (string | null)[] => [...container.querySelectorAll('[data-column]')].map((column) => column.getAttribute('aria-label'));
const button = (text: string): HTMLButtonElement => {
  const found = [...container.querySelectorAll('button')].find((each) => each.textContent.includes(text));
  if (found === undefined) throw new Error(`no button "${text}"`);
  return found;
};

describe('the dashboard', () => {
  it('has the five columns, with what is known about each agent', () => {
    show([card('lead', { title: 'Add VAT', since: 5 * 60_000 }), card('ask', { column: 'needs-you', text: 'Asks for your permission' }), card('docs', { column: 'check', text: 'Stopped' })], { todos: [todo] });
    expect(labels()).toEqual(['To do, 1', 'Working, 1', 'Needs you, 1', 'Ready to check, 1', 'Done, 0']);
    const working = container.querySelector('[data-column="working"]')?.textContent;
    expect(working).toContain('Add VAT');
    expect(working).toContain('5 min');
    // Not known when it stopped: no time, rather than a made-up one.
    expect(container.querySelector('[data-column="check"] .bt-dash__time')?.textContent).toBe('');
  });

  it('names who needs the user, one at a time, and opens only on a click', () => {
    show([card('a', { column: 'needs-you', text: 'Asks you a question', since: 1 }), card('b', { column: 'needs-you', text: 'May be waiting for you', since: 2 })]);
    const line = (): string => container.querySelector('.bt-dash__need')?.textContent ?? '';
    expect(line()).toContain('2 need you');
    expect(line()).toContain('a: Asks you a question');
    act(() => button('1 of 2').click());
    expect(line()).toContain('b: May be waiting for you');
    expect(mocks.onOpen).not.toHaveBeenCalled();
    act(() => button('Open').click());
    expect(mocks.onOpen.mock.calls[0]?.[0]).toMatchObject({ name: 'b' });
  });

  it('only the user marks done, and can move it back', () => {
    const docs = card('docs', { column: 'check' });
    show([docs]);
    act(() => button('Mark done').click());
    show([{ ...docs, column: 'done' }]);
    act(() => button('Move back').click());
    expect(mocks.onDone.mock.calls.map(([, done]) => done as boolean)).toEqual([true, false]);
    expect(mocks.onOpen).not.toHaveBeenCalled();
  });

  it('a task whose window is gone cannot be opened, and can leave the list', () => {
    show([card('gone', { column: 'check', target: null })]);
    expect(container.querySelector<HTMLButtonElement>('.bt-dash__open')?.disabled).toBe(true);
    act(() => button('Remove').click());
    expect(mocks.onForget).toHaveBeenCalledTimes(1);
  });

  it('keeps silent agents apart and out of the count, and idle ones behind a button', () => {
    show([card('lead'), card('audit', { silent: true, text: 'Silent' })], { board: { idle: [card('spare')], unreachable: 2 } });
    expect(labels()[1]).toBe('Working, 1');
    expect(container.querySelector('.bt-dash__quiet')?.textContent).toContain('audit');
    expect(container.textContent).not.toContain('spare');
    act(() => button('1 idle').click());
    expect(container.textContent).toContain('spare');
    expect(container.textContent).toContain('2 tasks are on a server that is not connected');
  });

  it('a task to do starts only through the box', () => {
    show([], { todos: [todo] });
    expect(container.querySelector('[data-column="todo"]')?.textContent).toContain('Update the help page');
    act(() => button('Start…').click());
    expect(mocks.onStartTodo).toHaveBeenCalledWith(todo);
  });

  it('marks the card whose window is open', () => {
    show([card('a'), card('b')], { openKey: 'web b' });
    expect([...container.querySelectorAll('[aria-current="true"]')].map((each) => each.querySelector('strong')?.textContent)).toEqual(['b']);
  });

  it('with the terminal at full size, still says who needs the user', () => {
    show([card('a', { column: 'needs-you', text: 'Asks you a question' })], { layout: 'terminal' });
    expect(labels()).toEqual([]);
    expect(container.textContent).toContain('1 needs you');
    act(() => button('Show agents').click());
    expect(mocks.onLayout).toHaveBeenCalledWith('both');
  });
});

describe('the bar above the terminal', () => {
  it('is sized by the keyboard too, and never leaves either side without room', () => {
    const onResize = vi.fn();
    act(() => root.render(createElement(SplitBar, { layout: 'both', height: 260, onResize, onLayout: mocks.onLayout })));
    const grip = container.querySelector('[role="separator"]')!;
    act(() => void grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true })));
    act(() => void grip.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true })));
    expect(onResize.mock.calls).toEqual([[284], [null]]);
    expect([clampLowHeight(5, 1000), clampLowHeight(5000, 1000)]).toEqual([120, 650]);
  });
});
