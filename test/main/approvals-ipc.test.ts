/**
 * approvals:read and approvals:answer (RTM F-71) through the REAL handlers, approvals and host
 * service, over a stand-in connection that plays back the screen recorded from real Claude
 * Code 2.1.355 and records every command main sends the host.
 */
import { readFileSync } from 'node:fs';

import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ApprovalPrompt, ApprovalReadResult } from '@shared/ipc';

import { createApprovals } from '../../src/main/agents/approvals';
import { sendPromptKeyCommand } from '../../src/main/tmux/commands';
import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { ownPageEvent } from '../helpers/ipc-event';
import { repoPath } from '../helpers/source';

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

const fixture = (name: string): string => readFileSync(repoPath(`test/fixtures/agents/${name}`), 'utf8');
const PROMPT = fixture('claude-code-2.1.355-bash-prompt.txt');
const RESET = PROMPT.replace(' touch /tmp/belayterm-probe-yes\n', ' git reset --hard origin/main\n');

/** What the window shows now; every command main ran on the host. */
let screen = PROMPT;
const ran: string[] = [];
const confirmed: ApprovalPrompt[] = [];
let confirm = false;
const event = ownPageEvent();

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
        run: (command: string) => {
          ran.push(command);
          return Promise.resolve({ code: 0, stdout: command.includes('capture-pane') ? screen : '', stderr: '' });
        },
        runWithInput: () => Promise.reject(new Error('not used here')),
        openShell: () => Promise.reject(new Error('not used here')),
        openChannel: () => Promise.reject(new Error('not used here')),
      }),
  });
  const approvals = createApprovals({
    readWindow: (id, windowId, lines) => service.readWindow(id, windowId, lines),
    sendPromptKey: (id, windowId, key) => service.sendPromptKey(id, windowId, key),
    confirmDestructive: (prompt) => {
      confirmed.push(prompt);
      return Promise.resolve(confirm);
    },
  });
  registerIpcHandlers(service, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, approvals);
  await call('hosts:list');
  call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  screen = PROMPT;
  ran.length = 0;
  confirmed.length = 0;
  confirm = false;
});

const keysSent = (): string[] => ran.filter((command) => command.includes('send-keys'));

async function card(): Promise<ApprovalPrompt> {
  const read = (await call('approvals:read', 'web', '@1')) as ApprovalReadResult;
  if (!read.ok || read.prompt === null) throw new Error('no card');
  return read.prompt;
}

describe('approvals:read', () => {
  it('reads the window and answers the question on it, nothing more', async () => {
    const prompt = await card();
    expect(prompt).toMatchObject({ agent: 'Claude Code', command: 'touch /tmp/belayterm-probe-yes', risk: 'normal' });
    expect(Object.keys(prompt).sort()).toEqual(['agent', 'command', 'description', 'fingerprint', 'risk', 'riskLabel', 'riskReason', 'title']);
    expect(keysSent()).toEqual([]);
  });

  it.each([
    [['web'], 'takes exactly 2'],
    [['nowhere', '@1'], 'id of a host'],
    [['web', '1'], 'tmux window id'],
    [['web', '@1;kill-server'], 'tmux window id'],
  ])('refuses %j', async (args, message) => {
    await expect(Promise.resolve().then(() => call('approvals:read', ...args))).rejects.toThrow(message);
  });
});

describe('approvals:answer', () => {
  it('approve presses "1" in that window, after reading it again', async () => {
    const { fingerprint } = await card();
    ran.length = 0;
    expect(await call('approvals:answer', 'web', '@1', fingerprint, 'approve')).toEqual({ ok: true });
    expect(ran[0]).toContain('capture-pane');
    expect(keysSent()).toEqual([sendPromptKeyCommand('@1', '1')]);
  });

  it('deny presses Esc', async () => {
    const { fingerprint } = await card();
    expect(await call('approvals:answer', 'web', '@1', fingerprint, 'deny')).toEqual({ ok: true });
    expect(keysSent()).toEqual([sendPromptKeyCommand('@1', 'escape')]);
  });

  it('presses nothing once the screen shows another question', async () => {
    const { fingerprint } = await card();
    screen = fixture('claude-code-2.1.355-bash-prompt-2.txt');
    expect(await call('approvals:answer', 'web', '@1', fingerprint, 'approve')).toEqual({ ok: false, problem: 'changed' });
    expect(keysSent()).toEqual([]);
  });

  it('asks once more before approving a destructive command, and presses nothing on no', async () => {
    screen = RESET;
    const prompt = await card();
    expect(prompt.risk).toBe('destructive');
    expect(await call('approvals:answer', 'web', '@1', prompt.fingerprint, 'approve')).toEqual({ ok: false, problem: 'cancelled' });
    expect(confirmed.map((each) => each.command)).toEqual(['git reset --hard origin/main']);
    expect(keysSent()).toEqual([]);
  });

  it.each([
    [['web', '@1', 'f'.repeat(64)], 'takes exactly 4'],
    [['web', '@1', 'not-a-fingerprint', 'approve'], 'fingerprint'],
    [['web', '@1', 'F'.repeat(64), 'approve'], 'fingerprint'],
    [['web', '@1', 'f'.repeat(64), 'always'], '"approve" or "deny"'],
    [['web', '@1', 'f'.repeat(64), '1'], '"approve" or "deny"'],
  ])('refuses %j and presses nothing', async (args, message) => {
    await expect(Promise.resolve().then(() => call('approvals:answer', ...args))).rejects.toThrow(message);
    expect(keysSent()).toEqual([]);
  });
});

describe('the key command', () => {
  it('is a fixed send-keys line, with the window as a parameter', () => {
    expect(sendPromptKeyCommand('@12', '1')).toContain('send-keys -t "$1" -H 31');
    expect(sendPromptKeyCommand('@12', 'escape')).toContain('send-keys -t "$1" -H 1b');
    expect(sendPromptKeyCommand('@12', '1').endsWith(" '@12'")).toBe(true);
  });

  it.each([['@1', 'Enter'], ['@1', 'y'], ['@1', '0'], ['@1', 'constructor'], ['1', '1'], ['@1;x', '1']])('refuses window %s key %s', (windowId, key) => {
    expect(() => sendPromptKeyCommand(windowId, key)).toThrow();
  });
});
