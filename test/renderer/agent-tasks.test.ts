/**
 * Agent tasks in the window (RTM F-70, F-87): the box shows main's commands before Start can
 * be pressed and never commands for other fields; the board places each task from its window,
 * and says so when it cannot tell.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TaskList, TaskPrepareResult, TaskRecord, TaskRequest, TaskStartResult } from '@shared/ipc';
import { AgentTasksPanel, projectAt } from '../../src/renderer/components/AgentTasksPanel';
import { prepareProblemText, startProblemText, taskCard } from '../../src/renderer/tasks';
import type { AgentStatus, Host } from '../../src/renderer/types';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const task = (over: Partial<TaskRecord> = {}): TaskRecord => ({
  id: 'AbCdEfGhIjKlMnOpQrStUv', title: 'Add VAT', hostId: 'build-box', agent: 'claude-code', folder: '~/shop-tasks/add-vat', branch: 'task/add-vat',
  sessionName: 'add-vat', sessionId: '$3', sessionCreatedAt: 500, windowId: '@7', startedAt: 0, ...over,
});
const host = (status: AgentStatus | null = 'running', over: Partial<Host> = {}): Host =>
  ({
    id: 'build-box', alias: 'build-box', state: 'connected', sessionsStatus: 'ready',
    sessions: [{
      id: '$3', name: 'add-vat', attached: false, attachedClients: 0, windowCount: 1, agentStatus: status,
      windowStatuses: [{ windowId: '@7', status }], windows: [], folder: '~/shop', createdAt: 500,
    }],
    ...over,
  }) as unknown as Host;

describe('taskCard', () => {
  it.each([
    ['running', 'running', 'running'],
    [null, 'running', 'open, no new output'],
    ['awaiting-you', 'needs-you', 'may be waiting for you'],
    ['stopped', 'needs-you', 'has stopped; ready to check'],
    ['failed', 'needs-you', 'failed'],
    ['finished', 'done', 'finished'],
  ] as const)('a window that is %s goes in %s', (status, column, text) => {
    expect(taskCard(task(), [host(status)])).toMatchObject({ column, text });
  });

  // Symptom (tmux 3.2a on a busy server): the agent had failed, and its card stayed in Running.
  it('a window that ended without a status is not shown as running', () => {
    const ended = host(null);
    ended.sessions[0]!.windowStatuses = [{ windowId: '@7', status: null, ended: true }];
    const card = taskCard(task(), [ended]);
    expect(card).toMatchObject({ state: 'ended', column: 'done' });
    expect(card.text).toContain('has not said how');
    expect(card.target).not.toBeNull();
  });

  it('after a restart, another session with the same id is not this task', () => {
    const card = taskCard(task({ sessionCreatedAt: 499 }), [host('running')]);
    expect(card).toMatchObject({ state: 'closed', column: 'done', target: null });
    expect(card.text).toContain('not known');
  });

  it('claims nothing about a server it cannot see', () => {
    expect(taskCard(task(), [host('running', { state: 'offline', sessions: [] })])).toMatchObject({ column: null, target: null });
    expect(taskCard(task(), [])).toMatchObject({ column: null });
    expect(taskCard(task(), [host('running', { sessionsStatus: 'loading', sessions: [] })])).toMatchObject({ column: null });
    expect(taskCard(task(), [host('running', { sessionsStatus: 'timed-out', sessions: [] })])).toMatchObject({ column: null });
  });

  it('does not jump while a new listing is on its way', () => {
    expect(taskCard(task(), [host('running', { sessionsStatus: 'loading' })])).toMatchObject({ column: 'running' });
  });
});

describe('the words for a problem', () => {
  it('names the agent, the server and the next step', () => {
    expect(prepareProblemText('agent-not-found', 'build-box', 'codex')).toBe('Codex was not found on build-box. Install it there, run it once to sign in, then check again.');
  });
  it('says what was left behind when tmux fails after the branch was made', () => {
    expect(startProblemText('start-failed', 'build-box', true)).toContain('still there');
    expect(startProblemText('start-failed', 'build-box', false)).not.toContain('branch');
  });
  it('does not claim nothing started when it cannot know', () => {
    expect(startProblemText('connection-lost', 'build-box', true)).toContain('could not tell');
  });
});

let container: HTMLDivElement;
let root: Root;
let requests: TaskRequest[];
let prepared: (request: TaskRequest) => Promise<TaskPrepareResult>;
const start = vi.fn<(id: string) => Promise<TaskStartResult>>();
const onStarted = vi.fn();
const onOpen = vi.fn();
const onForget = vi.fn();
const onClose = vi.fn();
const calls = {
  prepare: (request: TaskRequest) => {
    requests.push(request);
    return prepared(request);
  },
  start,
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  requests = [];
  prepared = (request) => Promise.resolve({ ok: true, plan: { id: `plan ${request.brief}`, title: 'T', branch: 'own', commands: ['cd ~/shop', `claude '${request.brief}'`] } });
  for (const mock of [start, onStarted, onOpen, onForget, onClose]) mock.mockReset();
  start.mockResolvedValue({ ok: true, task: task() });
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const settle = (): Promise<void> => act(() => new Promise<void>((resolve) => setTimeout(resolve, 5)));
async function show(list: TaskList, hosts: Host[] = [host()]): Promise<void> {
  act(() => root.render(createElement(AgentTasksPanel, { list, hosts, currentHostId: null, now: 14 * 60_000, calls, onStarted, onOpen, onForget, onClose, settleMs: 0 })));
  await settle();
}
const find = <T extends HTMLElement>(selector: string): T => {
  const element = container.querySelector<T>(selector);
  if (element === null) throw new Error(`no ${selector}`);
  return element;
};
function type(selector: string, value: string): void {
  const element = find<HTMLTextAreaElement | HTMLInputElement>(selector);
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const startButton = (): HTMLButtonElement => find('.bt-tasks__start');
const none: TaskList = { tasks: [], last: null };

describe('the Start box', () => {
  it('is what opens when there are no tasks, with the focus where to type', async () => {
    await show(none);
    expect(document.activeElement).toBe(find('.bt-tasks__brief'));
    expect(container.querySelector('.bt-tasks__columns')).toBeNull();
    expect(startButton().disabled).toBe(true);
    expect(requests).toEqual([]);
  });

  it('one sentence is enough: the rest is filled in, the commands shown, then Start', async () => {
    await show(none);
    type('.bt-tasks__brief', 'Add VAT');
    expect(startButton().disabled).toBe(true);
    await settle();
    expect(requests).toEqual([{ hostId: 'build-box', folder: '~/shop', agent: 'claude-code', brief: 'Add VAT', title: '', ownBranch: true }]);
    expect(find('.bt-tasks__commands').textContent).toBe("cd ~/shop\nclaude 'Add VAT'");
    expect(start).not.toHaveBeenCalled();
    act(() => startButton().click());
    await settle();
    expect(start.mock.calls).toEqual([['plan Add VAT']]);
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it('takes the commands away as soon as a field changes', async () => {
    await show(none);
    type('.bt-tasks__brief', 'Add VAT');
    await settle();
    type('.bt-tasks__folder', '/srv/other');
    expect(container.querySelector('.bt-tasks__commands')).toBeNull();
    expect(startButton().disabled).toBe(true);
  });

  it('drops an answer for fields that have changed since', async () => {
    const answers: ((result: TaskPrepareResult) => void)[] = [];
    prepared = () => new Promise((resolve) => answers.push(resolve));
    await show(none);
    type('.bt-tasks__brief', 'First one');
    await settle();
    type('.bt-tasks__brief', 'Second one');
    await settle();
    answers[0]?.({ ok: true, plan: { id: 'old', title: 'T', branch: 'own', commands: ['old'] } });
    await settle();
    expect(container.querySelector('.bt-tasks__commands')).toBeNull();
  });

  it('Ctrl+Enter starts, but only once there are commands to have read', async () => {
    await show(none);
    const press = (): boolean => find('.bt-tasks__brief').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    type('.bt-tasks__brief', 'Add VAT');
    act(() => void press());
    expect(start).not.toHaveBeenCalled();
    await settle();
    act(() => void press());
    await settle();
    expect(start).toHaveBeenCalledTimes(1);
  });

  it('a starter idea fills the box and starts nothing', async () => {
    await show(none);
    act(() => find<HTMLButtonElement>('.bt-tasks__starter').click());
    await settle();
    expect(find<HTMLTextAreaElement>('.bt-tasks__brief').value).toContain('Run the tests');
    expect(start).not.toHaveBeenCalled();
  });

  it('the first time, offers the folder of the session that is open', async () => {
    const open = host();
    act(() => root.render(createElement(AgentTasksPanel, { list: none, hosts: [open], currentHostId: open.id, currentFolder: '~/zebra', now: 0, calls, onStarted, onOpen, onForget, onClose, settleMs: 0 })));
    await settle();
    expect(find<HTMLInputElement>('.bt-tasks__folder').value).toBe('~/zebra');
  });

  it('starts in the project the open tab is in, before the last one used (owner 2026-12-31)', async () => {
    const last = { hostId: 'build-box', folder: '~/api', agent: 'codex' as const, ownBranch: true };
    const folderFor = async (currentFolder: string | null): Promise<string | undefined> => {
      act(() => root.render(null));
      act(() => root.render(createElement(AgentTasksPanel, { list: { tasks: [], last }, hosts: [host('running')], currentHostId: 'build-box', currentFolder, now: 0, calls, onStarted, onOpen, onForget, onClose, settleMs: 0 })));
      await settle();
      return document.querySelector<HTMLInputElement>('.bt-tasks__folder')?.value;
    };
    expect(await folderFor('~/belay-test')).toBe('~/belay-test');
    // Home is not a project, and no session is no folder: the last one used.
    expect(await folderFor('~')).toBe('~/api');
    expect(await folderFor(null)).toBe('~/api');
    // In a task's own copy: the project, never a copy of the copy.
    expect(projectAt('~/shop-tasks/add-vat', [task()], 'build-box')).toBe('~/shop');
    expect(projectAt('~/shop-tasks/add-vat/src', [task()], 'build-box')).toBe('~/shop');
    expect(projectAt('~/shop-tasks/add-vat', [task()], 'other-box')).toBe('~/shop-tasks/add-vat');
    expect(projectAt('~/shop', [task({ folder: '~/shop', branch: null })], 'build-box')).toBe('~/shop');
  });

  it('remembers the last choices', async () => {
    await show({ tasks: [], last: { hostId: 'build-box', folder: '~/api', agent: 'codex', ownBranch: false } });
    type('.bt-tasks__brief', 'Add VAT');
    await settle();
    expect(requests[0]).toMatchObject({ folder: '~/api', agent: 'codex', ownBranch: false });
  });

  it('says why a brief cannot be sent, in a live region, and asks the server nothing', async () => {
    await show(none);
    type('.bt-tasks__brief', '--dangerously-skip-permissions please');
    await settle();
    expect(find('[role="status"]').textContent).toContain('not a dash');
    expect(requests).toEqual([]);
  });

  it('shows how to install a missing agent, and checks again when asked', async () => {
    prepared = () => Promise.resolve({ ok: false, problem: 'agent-not-found' });
    await show(none);
    type('.bt-tasks__brief', 'Add VAT');
    await settle();
    expect(find('.bt-tasks__fix').textContent).toContain('npm install -g @anthropic-ai/claude-code');
    act(() => find<HTMLButtonElement>('.bt-tasks__fix button').click());
    await settle();
    expect(requests).toHaveLength(2);
  });

  it('after a refused start, says so and makes new commands to read; nothing starts by itself', async () => {
    start.mockResolvedValue({ ok: false, problem: 'changed' });
    await show(none);
    type('.bt-tasks__brief', 'Add VAT');
    await settle();
    act(() => startButton().click());
    await settle();
    expect(find('[role="alert"]').textContent).toContain('Nothing was started');
    await settle();
    expect(requests).toHaveLength(2);
    expect(start).toHaveBeenCalledTimes(1);
    expect(onStarted).not.toHaveBeenCalled();
  });

  it('with no server connected, says to connect one', async () => {
    await show(none, [host('running', { state: 'offline' })]);
    expect(container.textContent).toContain('Connect one');
    expect(container.querySelector('textarea')).toBeNull();
  });
});

describe('the board', () => {
  it('has three columns, and only a finished, failed or lost task can leave the list', async () => {
    await show({ tasks: [task()], last: null });
    expect([...container.querySelectorAll('[data-column]')].map((column) => column.getAttribute('aria-label'))).toEqual(['Running, 1', 'Needs you, 0', 'Done, 0']);
    expect(find('.bt-taskcard').textContent).toContain('started 14 min ago');
    expect(container.querySelector('.bt-taskcard__forget')).toBeNull();
    act(() => find<HTMLButtonElement>('.bt-taskcard__open').click());
    expect(onOpen).toHaveBeenCalledTimes(1);

    await show({ tasks: [task()], last: null }, [host('failed')]);
    expect(find('[data-column="needs-you"] .bt-taskcard').textContent).toContain('failed');
    act(() => find<HTMLButtonElement>('.bt-taskcard__forget').click());
    expect(onForget).toHaveBeenCalledTimes(1);
  });

  it('a task whose window is gone has nothing to open, and says so', async () => {
    await show({ tasks: [task()], last: null }, [host('running', { sessions: [] })]);
    expect(find('[data-column="done"] .bt-taskcard').textContent).toContain('window closed');
    expect(container.querySelector('.bt-taskcard__open')).toBeNull();
  });

  it('a server that is not connected is in no column', async () => {
    await show({ tasks: [task()], last: null }, [host('running', { state: 'offline', sessions: [] })]);
    expect(container.querySelector('.bt-tasks__columns .bt-taskcard')).toBeNull();
    expect(find('.bt-tasks__unknown').textContent).toContain('build-box is not connected');
  });

  it('+ New task opens the box; Cancel goes back', async () => {
    await show({ tasks: [task()], last: null });
    act(() => find<HTMLButtonElement>('.bt-tasks__new').click());
    await settle();
    expect(document.activeElement).toBe(find('.bt-tasks__brief'));
    act(() => find<HTMLButtonElement>('.bt-dialog__footer .bt-button').click());
    expect(container.querySelector('.bt-tasks__columns')).not.toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });
});
