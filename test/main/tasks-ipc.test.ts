/**
 * tasks:get, prepare, start and forget (RTM F-70) through the REAL handlers and host service,
 * over a stand-in connection that records every command and what went to its stdin.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { TaskList, TaskPrepareResult } from '@shared/ipc';

import { createTasks } from '../../src/main/agents/tasks';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { ownPageEvent } from '../helpers/ipc-event';

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;
const recorder = vi.hoisted(() => ({ invoke: new Map<string, IpcHandler>() }));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const base = electronMock();
  const BrowserWindow = Object.assign(function BrowserWindowStub() {}, {
    fromWebContents: () => ({}),
    getAllWindows: () => [],
    getFocusedWindow: () => null,
  });
  return {
    ...base,
    BrowserWindow,
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => recorder.invoke.set(channel, handler),
      on: () => undefined,
    },
  };
});

const CHECKED = '@@task\nagent yes\ngit repo\nname add-vat\nhome /home/alice\nhere /home/alice/shop\ntop /home/alice/shop\nsub \n';
const ran: { command: string; input: string }[] = [];
const event = ownPageEvent();
let list: TaskList = { tasks: [], last: null };

function call(channel: string, ...args: unknown[]): unknown {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return handler(event, ...args);
}

beforeAll(async () => {
  const { registerIpcHandlers } = await import('../../src/main/ipc/handlers');
  const { createHostService } = await import('../../src/main/ssh/host-service');
  const service = createHostService({
    files: fixtureFiles,
    environment: fixtureEnvironment(),
    connector: () =>
      Promise.resolve({
        close: () => undefined,
        onLost: () => undefined,
        run: () => Promise.resolve({ code: 0, stdout: '', stderr: '' }),
        runWithInput: (command: string, input: Buffer) => {
          ran.push({ command, input: input.toString('utf8') });
          return Promise.resolve({ code: 0, stdout: command.includes('new-session') ? '$3|1735550000|@7\n' : CHECKED, stderr: '' });
        },
        openShell: () => Promise.reject(new Error('not used here')),
        openChannel: () => Promise.reject(new Error('not used here')),
      }),
  });
  const tasks = createTasks(service, { load: () => list, save: (next) => { list = next; } });
  registerIpcHandlers(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, tasks);
  await call('hosts:list');
  call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  ran.length = 0;
  list = { tasks: [], last: null };
});

const good = { hostId: 'web', folder: '~/shop', agent: 'claude-code', brief: 'Add VAT', title: '', ownBranch: true };

describe('tasks:prepare', () => {
  it('looks at the server, sends it no brief, and starts nothing', async () => {
    expect(await call('tasks:prepare', { ...good, brief: 'Add VAT\r\nplease ' })).toMatchObject({ ok: true });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.command).not.toContain('new-session');
    expect(ran[0]?.command).not.toContain('worktree add');
    expect(ran[0]?.input).toBe('~/shop\n');
  });

  it.each([
    [{ ...good, hostId: 'nowhere' }, 'id of a host'],
    [{ ...good, folder: 'shop' }, 'a folder'],
    [{ ...good, folder: '~/x\nkill-server' }, 'a folder'],
    [{ ...good, agent: 'bash' }, 'one of claude-code'],
    [{ ...good, agent: '__proto__' }, 'one of claude-code'],
    [{ ...good, brief: '--dangerously-skip-permissions go' }, 'a brief'],
    [{ ...good, brief: 'x '.repeat(500_000) }, 'reasonable length'],
    [{ ...good, brief: 7 }, 'a brief'],
    [{ ...good, title: 'two\nlines' }, 'a title'],
    [{ ...good, title: 'x'.repeat(81) }, 'a title'],
    [{ ...good, ownBranch: 'yes' }, 'ownBranch'],
    [{ ...good, command: 'rm -rf ~' }, 'exactly'],
    [{ hostId: 'web' }, 'exactly'],
    [null, 'one request object'],
    [[good], 'one request object'],
  ])('refuses %#, and asks the server nothing', async (value, message) => {
    await expect(Promise.resolve().then(() => call('tasks:prepare', value))).rejects.toThrow(message);
    expect(ran).toEqual([]);
  });
});

describe('tasks:start', () => {
  it('runs the plan main holds, with the brief on stdin only', async () => {
    const prepared = (await call('tasks:prepare', good)) as TaskPrepareResult;
    if (!prepared.ok) throw new Error(prepared.problem);
    ran.length = 0;
    expect(await call('tasks:start', prepared.plan.id)).toMatchObject({ ok: true, task: { hostId: 'web', windowId: '@7' } });
    expect(ran).toHaveLength(1);
    expect(ran[0]?.command).not.toContain('Add VAT');
    expect(ran[0]?.input.endsWith('\nAdd VAT')).toBe(true);
    expect(((await call('tasks:get')) as TaskList).tasks).toHaveLength(1);
  });

  it('has no plan for an id it never gave out', async () => {
    expect(await call('tasks:start', 'A'.repeat(22))).toEqual({ ok: false, problem: 'expired' });
    expect(ran).toEqual([]);
  });

  it.each([[[]], [['short']], [[{ ...good }]], [['A'.repeat(22), 'rm -rf ~']], [["A'; ls #aaaaaaaaaaaaaaa"]]])('refuses %j', async (args) => {
    await expect(Promise.resolve().then(() => call('tasks:start', ...args))).rejects.toThrow('tasks:start');
    await expect(Promise.resolve().then(() => call('tasks:forget', ...args))).rejects.toThrow('tasks:forget');
    expect(ran).toEqual([]);
  });
});
