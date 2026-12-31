/**
 * The `attach:` channels (phase 4), driven through the REAL handlers and the real registry.
 *
 * What a renderer may do with an attachment is: name one main handed out, name a window tmux
 * reported, and send text, a size or one of four actions. This file is everything else it
 * might try, refused — and the few things it may do, checked down to the line written to tmux.
 *
 * The SSH channel is a fake that records what is written and lets the test feed it the bytes
 * real tmux 3.5a sent (test/fixtures/tmux/control-tmux-3.5a.txt).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttachEvent, AttachOpenResult } from '@shared/ipc';

import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { ownPageEvent, subFrameEvent } from '../helpers/ipc-event';
import { controlCaptures, replyBlocks, section, sizeCaptures } from '../helpers/tmux-fixtures';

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

const capture = controlCaptures().find((each) => each.version === 'tmux 3.5a')!;
const STREAM = section(capture, 'control stream').output.split('\n');

/** Real 3.5a's answer to "who is on this session?" when it is only us. */
const ALONE = replyBlocks(section(sizeCaptures().find((each) => each.version === 'tmux 3.5a')!, 'alone stream').output).join('');

interface FakeChannel {
  command: string;
  written: string[];
  closed: boolean;
  feed(text: string): void;
  end(code: number | null): void;
}

const channels: FakeChannel[] = [];
const events: AttachEvent[] = [];
const event = ownPageEvent();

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
        // Real 3.5a list-sessions output would do; an empty list means "your session is gone".
        run: () => Promise.resolve({ code: 0, stdout: '$0|1|1|1|1|work\n', stderr: '' }),
        runWithInput: () => Promise.reject(new Error('not used here')),
        openShell: () => Promise.reject(new Error('not used here')),
        openChannel: (command, handlers) => {
          const channel: FakeChannel = {
            command,
            written: [],
            closed: false,
            feed: (text) => handlers.onData(Buffer.from(text)),
            end: (code) => handlers.onClose(code),
          };
          channels.push(channel);
          return Promise.resolve({
            write: (text: string) => channel.written.push(text),
            close: () => {
              channel.closed = true;
            },
          });
        },
      }),
  });
  registerIpcHandlers(service, undefined, new AttachmentRegistry(service, (attachEvent) => events.push(attachEvent)));
  await call('hosts:list');
  call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
});

beforeEach(() => {
  events.length = 0;
});

function call(channel: string, ...args: unknown[]): unknown {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return handler(event, ...args);
}

function refused(channel: string, ...args: unknown[]): boolean {
  try {
    const result = call(channel, ...args);
    if (result instanceof Promise) {
      // A refusal is synchronous; a promise means the call was accepted.
      result.catch(() => undefined);
    }
    return false;
  } catch {
    return true;
  }
}

/** Opens a session on `web` and plays real tmux's attach handshake and window list into it. */
async function openAttached(): Promise<{ attachId: string; channel: FakeChannel }> {
  const result = (await call('attach:open', 'web', '$0')) as AttachOpenResult;
  if (!result.ok) throw new Error(`open failed: ${result.problem}`);
  const channel = channels.at(-1)!;
  channel.feed(`${STREAM.slice(0, 3).join('\n')}\n`);
  // The list-windows reply real tmux gave.
  const begin = STREAM.findIndex((line, index) => line.startsWith('%begin') && STREAM[index + 1]?.startsWith('@0|'));
  channel.feed(`${STREAM.slice(begin, begin + 4).join('\n')}\n`);
  return { attachId: result.attachId, channel };
}

/** Settles the replies still owed for the two tabs, then says nobody else is on the session. */
function answerSize(channel: FakeChannel): void {
  const owed = channel.written.slice(1, -1).join('').split(/ ; |\n/).filter((line) => line !== '').length;
  channel.feed((replyBlocks(STREAM.join('\n'))[0] ?? '').repeat(owed) + ALONE);
}

describe('attach:open', () => {
  it('starts the fixed control-mode command for that session over the existing connection', async () => {
    const { channel } = await openAttached();
    const { attachControlCommand } = await import('../../src/main/tmux/commands');
    expect(channel.command).toBe(attachControlCommand('$0'));
  });

  it('hands out a fresh random id each time', async () => {
    const first = (await call('attach:open', 'web', '$0')) as AttachOpenResult;
    const second = (await call('attach:open', 'web', '$0')) as AttachOpenResult;
    expect(first.ok && second.ok).toBe(true);
    if (first.ok && second.ok) {
      expect(first.attachId).not.toBe(second.attachId);
      expect(first.attachId).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it('says not-connected for a listed host that is not connected, and opens nothing', async () => {
    const before = channels.length;
    expect(await call('attach:open', 'bastion', '$0')).toEqual({ ok: false, problem: 'not-connected' });
    expect(channels.length).toBe(before);
  });

  it.each([
    ['an unlisted host', ['unlisted.example.net', '$0']],
    ['a HostName instead of the alias', ['web.example.com', '$0']],
    ['a session NAME', ['web', 'work']],
    ['a window id', ['web', '@0']],
    ['a pane id', ['web', '%0']],
    ['a session id with a command after it', ['web', '$0; kill-server']],
    ['a session id with a quote', ['web', "$0'"]],
    ['a number', ['web', 0]],
    ['one argument', ['web']],
    ['three arguments', ['web', '$0', 'extra']],
  ])('refuses %s', (_label, args) => {
    expect(refused('attach:open', ...args)).toBe(true);
  });

  it('refuses a frame inside the page', () => {
    expect(() => recorder.invoke.get('attach:open')?.(subFrameEvent(), 'web', '$0')).toThrow(/not a belayterm window/);
  });
});

describe('the registry, on its own', () => {
  // The handler checks the session id first; this is the layer behind it, which must hold
  // even if a future caller skips the handler.
  it.each(['$0; kill-server', "$0'", '@0', '', 'work'])('refuses %j before opening any channel', async (sessionId) => {
    const { AttachmentRegistry } = await import('../../src/main/attachments');
    const openControl = vi.fn();
    const registry = new AttachmentRegistry({ openControl } as never, () => undefined);
    await expect(registry.open('web', sessionId)).rejects.toThrow(/not a tmux session id/);
    expect(openControl).not.toHaveBeenCalled();
  });
});

describe('the other attach channels', () => {
  it('type into the window named, as hex, into the pane main chose', async () => {
    const { attachId, channel } = await openAttached();
    call('attach:input', attachId, '@0', 'ls\r');
    expect(channel.written.at(-1)).toBe('send-keys -t %0 -H 6c 73 0d\n');
  });

  it('send the size, select, open and kill windows with the fixed commands', async () => {
    const { attachId, channel } = await openAttached();
    call('attach:resize', attachId, 120, 40);
    // The size waits for tmux to say who else is on the session (F-29): nobody, here.
    answerSize(channel);
    call('attach:selectWindow', attachId, '@1');
    call('attach:newWindow', attachId);
    call('attach:killWindow', attachId, '@1');
    expect(channel.written.slice(-4)).toEqual([
      'refresh-client -C 120x40\n',
      'select-window -t @1\n',
      "new-window -t '$0'\n",
      'kill-window -t @1\n',
    ]);
  });

  it('fit the session to this window with the attachment id alone (F-29)', async () => {
    const { attachId, channel } = await openAttached();
    call('attach:resize', attachId, 120, 40);
    answerSize(channel);
    call('attach:fitHere', attachId);
    expect(channel.written.slice(-2)).toEqual(['refresh-client -C 120x40\n', 'select-window -t @0\n']);
    expect(refused('attach:fitHere')).toBe(true);
    expect(refused('attach:fitHere', attachId, 80)).toBe(true);
    expect(() => call('attach:fitHere', 'nope')).toThrow(/IPC rejected: attach:fitHere expects the id/);
  });

  it('refuse an attachment id that main did not hand out', async () => {
    await openAttached();
    for (const id of ['', 'web', '$0', '00000000-0000-0000-0000-000000000000', 'x'.repeat(10_000), 7, null, { id: 'x' }]) {
      const label = JSON.stringify(id).slice(0, 40);
      // Refused BY the check, with its message — not by a TypeError from calling into nothing.
      expect(() => call('attach:input', id, '@0', 'x'), label).toThrow(/IPC rejected: attach:input expects the id of an open attachment/);
      expect(() => call('attach:detach', id), label).toThrow(/IPC rejected: attach:detach expects the id/);
      expect(() => call('attach:killSession', id), label).toThrow(/IPC rejected: attach:killSession expects the id/);
    }
  });

  it('refuse anything but a tmux window id where a window goes — a pane id above all', async () => {
    const { attachId } = await openAttached();
    for (const windowId of ['%0', '$0', '0', '@', '@0 ; kill-server', '@0\n', 0, null]) {
      expect(refused('attach:input', attachId, windowId, 'x'), String(windowId)).toBe(true);
      expect(refused('attach:selectWindow', attachId, windowId), String(windowId)).toBe(true);
      expect(refused('attach:killWindow', attachId, windowId), String(windowId)).toBe(true);
    }
  });

  it('refuse keystrokes that are not text, are empty, or are more than 64 KiB', async () => {
    const { attachId } = await openAttached();
    for (const data of ['', 'x'.repeat(64 * 1024 + 1), 'é'.repeat(40 * 1024), 7, null, ['x'], Buffer.from('x')]) {
      expect(refused('attach:input', attachId, '@0', data)).toBe(true);
    }
  });

  it('refuse a size that is not two whole numbers in range', async () => {
    const { attachId } = await openAttached();
    for (const [columns, rows] of [[1, 24], [80, 1], [1001, 24], [80, 501], [80.5, 24], ['80', 24], [80, null]] as const) {
      expect(refused('attach:resize', attachId, columns, rows)).toBe(true);
    }
  });

  it('refuse the wrong number of arguments', async () => {
    const { attachId } = await openAttached();
    expect(refused('attach:input', attachId, '@0')).toBe(true);
    expect(refused('attach:detach', attachId, 'extra')).toBe(true);
    expect(refused('attach:killSession', attachId, '$0')).toBe(true);
    expect(refused('attach:newWindow')).toBe(true);
    expect(refused('attach:renameWindow', attachId, '@0')).toBe(true);
    expect(refused('attach:renameWindow', attachId, '@0', 'x', 'extra')).toBe(true);
  });

  it('rename a window with the one fixed command, and only to a plain name', async () => {
    const { attachId, channel } = await openAttached();
    call('attach:renameWindow', attachId, '@0', 'web server');
    expect(channel.written.at(-1)).toBe("rename-window -t @0 'web server'\n");
    const before = channel.written.length;
    for (const name of ["x' ; kill-server ; '", 'a;b', '', ' x', 'x'.repeat(65), 7, null, ['x'], { toString: () => 'x' }]) {
      expect(() => call('attach:renameWindow', attachId, '@0', name), JSON.stringify(name)).toThrow(/IPC rejected: attach:renameWindow/);
    }
    // A window main never reported, and an attachment it never handed out.
    expect(refused('attach:renameWindow', attachId, '@99', 'x')).toBe(false);
    expect(refused('attach:renameWindow', attachId, '%0', 'x')).toBe(true);
    expect(refused('attach:renameWindow', 'not-an-attachment', '@0', 'x')).toBe(true);
    expect(channel.written.length).toBe(before);
  });

  it('ask for a window\'s folder with the one fixed command, and only by its id', async () => {
    const { attachId, channel } = await openAttached();
    void call('attach:windowFolder', attachId, '@0');
    expect(channel.written.at(-1)).toBe('list-panes -t @0 -F "#{pane_active}|#{pane_current_path}"\n');
    const before = channel.written.length;
    expect(refused('attach:windowFolder', attachId)).toBe(true);
    expect(refused('attach:windowFolder', attachId, '%0')).toBe(true);
    expect(refused('attach:windowFolder', attachId, '@0 ; kill-server')).toBe(true);
    expect(refused('attach:windowFolder', attachId, '@0', 'extra')).toBe(true);
    expect(refused('attach:windowFolder', 'not-an-attachment', '@0')).toBe(true);
    expect(channel.written.length).toBe(before);
  });

  it('turn the journal on with the fixed lines, and take nothing but true or false (phase 7c)', async () => {
    const { attachId, channel } = await openAttached();
    const before = channel.written.length;
    for (const value of ['true', 1, null, undefined, {}, ['x'], "'; kill-server"]) {
      expect(refused('attach:setJournal', attachId, value), JSON.stringify(value)).toBe(true);
    }
    expect(refused('attach:setJournal', attachId)).toBe(true);
    expect(refused('attach:setJournal', attachId, true, 'extra')).toBe(true);
    expect(refused('attach:setJournal', 'not-an-attachment', true)).toBe(true);
    expect(channel.written.length).toBe(before);
    call('attach:setJournal', attachId, true);
    // Where the files go is main's fixed template; nothing from the renderer is in a line.
    expect(channel.written.slice(before).map((line) => line.split(' ')[0])).toEqual([
      'set-hook',
      'set-hook',
      'set-option',
      'display-message',
    ]);
  });
});

describe('ending', () => {
  it('detach closes the channel, ends nothing on the server, and says detached', async () => {
    const { attachId, channel } = await openAttached();
    call('attach:detach', attachId);
    expect(channel.closed).toBe(true);
    expect(channel.written.some((line) => line.startsWith('kill-'))).toBe(false);
    expect(events.filter((each) => each.kind === 'ended' && each.attachId === attachId)).toEqual([
      { attachId, kind: 'ended', reason: 'detached' },
    ]);
    // The id is spent.
    expect(refused('attach:input', attachId, '@0', 'x')).toBe(true);
  });

  it('disconnecting the host detaches its sessions first — reported as detached, not as lost', async () => {
    const { attachId } = await openAttached();
    call('hosts:disconnect', 'web');
    expect(events.filter((each) => each.kind === 'ended' && each.attachId === attachId)).toEqual([
      { attachId, kind: 'ended', reason: 'detached' },
    ]);
    call('hosts:connect', 'web');
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  it('a session tmux 3.1c killed quietly is caught by listing the sessions again', async () => {
    const { attachId, channel } = await openAttached();
    // The connection's list-sessions (above) knows only $0; this attachment's session is $5.
    const result = (await call('attach:open', 'web', '$5')) as AttachOpenResult;
    if (!result.ok) throw new Error('open failed');
    const other = channels.at(-1)!;
    other.feed(`${STREAM.slice(0, 3).join('\n').replace('$0', '$5')}\n`);
    other.feed('%sessions-changed\n');
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(events).toContainEqual({ attachId: result.attachId, kind: 'ended', reason: 'session-ended' });
    expect(events.some((each) => each.kind === 'ended' && each.attachId === attachId)).toBe(false);
    void channel;
  });
});
