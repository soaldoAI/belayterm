/**
 * attach:openLink (owner 2026-12-26: links in a session open on this computer), through the
 * REAL handler and registry, with output fed in as real tmux 3.5a control mode sends it.
 *
 * The 2026-12-22 security review gave the window no way to open links. This channel keeps
 * that review's point: main opens at once only a link the session printed; anything else the
 * window names is shown to the user in main's own dialog first; and only http(s) at all.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttachOpenResult, OpenLinkResult } from '@shared/ipc';

import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { ownPageEvent } from '../helpers/ipc-event';
import { controlCaptures, section } from '../helpers/tmux-fixtures';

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

const STREAM = section(controlCaptures().find((each) => each.version === 'tmux 3.5a')!, 'control stream').output.split('\n');
const feeds: ((text: string) => void)[] = [];
/** What main's browser opener was asked: the URL and whether the session printed it. */
const asked: { url: string; seen: boolean }[] = [];
let answer: OpenLinkResult = 'opened';
const event = ownPageEvent();

function call(channel: string, ...args: unknown[]): unknown {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return handler(event, ...args);
}

beforeAll(async () => {
  const { registerIpcHandlers } = await import('../../src/main/ipc/handlers');
  const { createHostService } = await import('../../src/main/ssh/host-service');
  const { AttachmentRegistry } = await import('../../src/main/attachments');
  const service = createHostService({
    files: fixtureFiles,
    environment: fixtureEnvironment(),
    connector: () =>
      Promise.resolve({
        close: () => undefined,
        onLost: () => undefined,
        run: () => Promise.resolve({ code: 0, stdout: '$0|1|1|1|1|work\n', stderr: '' }),
        runWithInput: () => Promise.reject(new Error('not used here')),
        openShell: () => Promise.reject(new Error('not used here')),
        openChannel: (_command, handlers) => {
          feeds.push((text) => handlers.onData(Buffer.from(text)));
          return Promise.resolve({ write: () => undefined, close: () => undefined });
        },
      }),
  });
  registerIpcHandlers(service, undefined, new AttachmentRegistry(service, () => undefined), undefined, undefined, undefined, (url, seen) => {
    asked.push({ url: url.toString(), seen });
    return Promise.resolve(answer);
  });
  await call('hosts:list');
  call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  asked.length = 0;
  answer = 'opened';
});

/** A session on `web`, attached, with real tmux's handshake and window list played in. */
async function attached(): Promise<{ attachId: string; print: (line: string) => void }> {
  const opened = (await call('attach:open', 'web', '$0')) as AttachOpenResult;
  if (!opened.ok) throw new Error('attach failed');
  const feed = feeds.at(-1)!;
  feed(`${STREAM.slice(0, 3).join('\n')}\n`);
  const begin = STREAM.findIndex((line, index) => line.startsWith('%begin') && STREAM[index + 1]?.startsWith('@0|'));
  feed(`${STREAM.slice(begin, begin + 4).join('\n')}\n`);
  // The pane's first snapshot (cursor, then screen): until it lands, tmux's output for it is not passed on.
  feed('%begin 1 900 1\n0,0\n%end 1 900 1\n%begin 1 901 1\n$ \n%end 1 901 1\n');
  // As tmux sends pane output: octal escapes for control characters and backslash.
  const print = (line: string): void => feed(`%output %0 ${line}\\015\\012\n`);
  return { attachId: opened.attachId, print };
}

describe('attach:openLink', () => {
  it('opens a link the session printed without asking', async () => {
    const { attachId, print } = await attached();
    print('Open https://example.com/device?code=AB12 to sign in');
    expect(await call('attach:openLink', attachId, 'https://example.com/device?code=AB12')).toBe('opened');
    expect(asked).toEqual([{ url: 'https://example.com/device?code=AB12', seen: true }]);
  });

  it('asks first for a link the session did not print, and says when the user said no', async () => {
    const { attachId, print } = await attached();
    print('nothing to see');
    answer = 'cancelled';
    expect(await call('attach:openLink', attachId, 'https://example.com/made-up?data=secret')).toBe('cancelled');
    expect(asked).toEqual([{ url: 'https://example.com/made-up?data=secret', seen: false }]);
  });

  it('does not count a link another attachment printed', async () => {
    const one = await attached();
    const two = await attached();
    one.print('https://example.com/only-in-one');
    await call('attach:openLink', two.attachId, 'https://example.com/only-in-one');
    expect(asked).toEqual([{ url: 'https://example.com/only-in-one', seen: false }]);
  });

  it.each([
    ['a file', 'file:///etc/passwd'],
    ['script', 'javascript:alert(1)'],
    ['a user name in it', 'https://example.com@10.0.0.5/'],
    ['a password in it', 'https://alice:pw@example.com/'],
    ['no host', 'https://'],
    ['not a string', 42],
  ])('refuses %s without asking or opening', async (_label, url) => {
    const { attachId, print } = await attached();
    if (typeof url === 'string') print(url);
    expect(await call('attach:openLink', attachId, url)).toBe('refused');
    expect(asked).toEqual([]);
  });

  it('refuses an attachment main did not hand out, and the wrong number of arguments', async () => {
    const { attachId } = await attached();
    await expect(Promise.resolve().then(() => call('attach:openLink', 'not-an-attachment', 'https://example.com/'))).rejects.toThrow(/IPC rejected/);
    await expect(Promise.resolve().then(() => call('attach:openLink', attachId))).rejects.toThrow(/IPC rejected/);
    await expect(Promise.resolve().then(() => call('attach:openLink', attachId, 'https://example.com/', 'more'))).rejects.toThrow(/IPC rejected/);
    expect(asked).toEqual([]);
  });
});

describe('what main does with it (index.ts), pinned', () => {
  it('asks in its own dialog unless the session printed the link, then opens it in front', async () => {
    const { readFileSync } = await import('node:fs');
    const code = readFileSync('src/main/index.ts', 'utf8');
    const start = code.indexOf('async function openLinkInBrowser(');
    expect(start, 'openLinkInBrowser is gone from index.ts').toBeGreaterThan(-1);
    const body = code.slice(start, code.indexOf('\n}\n', start));
    const ask = body.indexOf('if (!seen)');
    const dialog = body.indexOf('dialog.showMessageBox');
    const cancelled = body.indexOf('return "cancelled"');
    const open = body.indexOf('shell.openExternal(url.toString(), { activate: true })');
    expect(ask).toBeGreaterThan(-1);
    expect(dialog).toBeGreaterThan(ask);
    expect(cancelled).toBeGreaterThan(dialog);
    expect(open).toBeGreaterThan(cancelled);
    // Cancel is the default button, as in every other confirmation main shows.
    expect(body).toContain('defaultId: 0');
    expect(body).toContain('cancelId: 0');
  });
});
