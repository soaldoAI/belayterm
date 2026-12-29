/**
 * Pasting a picture (owner 2026-12-26): attach:pasteImage, through the REAL handler, registry
 * and host service, and the real save script run by a real `sh`.
 *
 * The renderer sends an attach id and nothing else. Main reads the clipboard itself, makes the
 * name, and hands back only a path that ends in that name.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { AttachOpenResult, PasteImageResult } from '@shared/ipc';

import { fixtureEnvironment, fixtureFiles } from '../helpers/ssh-home';
import { ownPageEvent } from '../helpers/ipc-event';
import { PASTED_IMAGE_NAME, pastedImageName, savePastedImageCommand } from '../../src/main/tmux/commands';
import { isPastedImagePath } from '../../src/main/ssh/host-service';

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

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
let clipboard: Buffer | null = PNG;
let printed: (name: string) => string = (name) => `/home/alice/.belayterm/pastes/${name}.png`;
const uploads: { command: string; input: Buffer; timeoutMs: number }[] = [];
/** What main's decoder was handed, and what it answers: a stand-in for nativeImage's PNG. */
const decoded: Buffer[] = [];
const REENCODED = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 9, 9, 9]);
let decode: (bytes: Buffer) => Buffer | null = () => REENCODED;
const picture = (name: string): Buffer => readFileSync(join(__dirname, '..', 'fixtures', 'pictures', name));
const event = ownPageEvent();

function call(channel: string, ...args: unknown[]): unknown {
  const handler = recorder.invoke.get(channel);
  if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
  return handler(event, ...args);
}

let attachId = '';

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
        runWithInput: (command, input, timeoutMs) => {
          uploads.push({ command, input, timeoutMs });
          const name = /'(paste-[^']+)'$/.exec(command)?.[1] ?? '';
          return Promise.resolve({ code: 0, stdout: printed(name), stderr: '' });
        },
        openChannel: () => Promise.resolve({ write: () => undefined, close: () => undefined }),
        openShell: () => Promise.reject(new Error('not used here')),
      }),
  });
  registerIpcHandlers(
    service,
    undefined,
    new AttachmentRegistry(service, () => undefined),
    undefined,
    undefined,
    () => Promise.resolve(clipboard),
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    (bytes) => {
      decoded.push(Buffer.from(bytes));
      return decode(bytes);
    },
  );
  await call('hosts:list');
  call('hosts:connect', 'web');
  await new Promise((resolve) => setTimeout(resolve, 0));
  const opened = (await call('attach:open', 'web', '$0')) as AttachOpenResult;
  if (!opened.ok) throw new Error('attach failed');
  attachId = opened.attachId;
});

describe('attach:pasteImage', () => {
  it('saves the clipboard picture on the attachment\'s host and answers its path there', async () => {
    clipboard = PNG;
    uploads.length = 0;
    const result = (await call('attach:pasteImage', attachId)) as PasteImageResult;
    expect(result.ok).toBe(true);
    expect(uploads).toHaveLength(1);
    expect(uploads[0]?.input.equals(PNG)).toBe(true);
    expect(uploads[0]?.command).toMatch(/^sh -c '.*' belayterm 'paste-\d{8}-\d{6}-[0-9a-f]{8}'$/);
    expect(result.ok && result.path).toMatch(/^\/home\/alice\/\.belayterm\/pastes\/paste-\d{8}-\d{6}-[0-9a-f]{8}\.png$/);
  });

  it('takes the attach id and nothing else', async () => {
    await expect(call('attach:pasteImage')).rejects.toThrow(/IPC rejected/);
    await expect(call('attach:pasteImage', 'not-an-attachment')).rejects.toThrow(/IPC rejected/);
    await expect(call('attach:pasteImage', attachId, '/etc/passwd')).rejects.toThrow(/IPC rejected/);
    await expect(call('attach:pasteImage', attachId, PNG)).rejects.toThrow(/IPC rejected/);
  });

  it('says so when the clipboard holds no picture, or one too large, and sends nothing', async () => {
    uploads.length = 0;
    clipboard = null;
    expect(await call('attach:pasteImage', attachId)).toEqual({ ok: false, problem: 'no-image' });
    clipboard = Buffer.alloc(25 * 1024 * 1024 + 1);
    expect(await call('attach:pasteImage', attachId)).toEqual({ ok: false, problem: 'too-large' });
    expect(uploads).toEqual([]);
    clipboard = PNG;
  });

  it('never hands the terminal a path the host made up, or one with control characters', async () => {
    printed = () => '/tmp/somewhere-else.png';
    expect(await call('attach:pasteImage', attachId)).toEqual({ ok: false, problem: 'failed' });
    printed = (name) => `/home/alice\u001b]0;x\u0007/.belayterm/pastes/${name}.png`;
    expect(await call('attach:pasteImage', attachId)).toEqual({ ok: false, problem: 'failed' });
    printed = (name) => `/home/alice/.belayterm/pastes/${name}.png`;
  });
});

// RTM F-22g: a picture dropped onto a session. The page sends the bytes; main checks them,
// decodes them itself, and saves its own PNG, never the bytes it was given.
describe('attach:dropImage', () => {
  it('saves main\'s own PNG of a dropped PNG or JPEG, and answers the path', async () => {
    for (const name of ['ffmpeg-64x48.png', 'ffmpeg-64x48.jpg', 'pillow-40x30-exif.jpg']) {
      uploads.length = 0;
      decoded.length = 0;
      const bytes = new Uint8Array(picture(name));
      const result = (await call('attach:dropImage', attachId, bytes)) as PasteImageResult;
      expect(result.ok, name).toBe(true);
      expect(result.ok && result.path, name).toMatch(/^\/home\/alice\/\.belayterm\/pastes\/paste-\d{8}-\d{6}-[0-9a-f]{8}\.png$/);
      expect(decoded[0]?.equals(picture(name)), name).toBe(true);
      // What reaches the host is the re-encoded picture, not what the page sent.
      expect(uploads).toHaveLength(1);
      expect(uploads[0]?.input.equals(REENCODED), name).toBe(true);
    }
  });

  it('decodes nothing that is not a PNG or JPEG of a sane size, and sends nothing', async () => {
    uploads.length = 0;
    decoded.length = 0;
    const huge = Buffer.from(picture('ffmpeg-64x48.png'));
    huge.writeUInt32BE(100_000, 16);
    for (const bytes of [picture('pillow-8x8.gif'), picture('pillow-8x8.webp'), Buffer.from('#!/bin/sh\n'), huge]) {
      expect(await call('attach:dropImage', attachId, new Uint8Array(bytes))).toEqual({ ok: false, problem: 'not-image' });
    }
    expect(decoded).toEqual([]);
    expect(uploads).toEqual([]);
  });

  it('says not-image when main cannot decode it after all, or its decoder throws', async () => {
    uploads.length = 0;
    decode = () => null;
    expect(await call('attach:dropImage', attachId, new Uint8Array(picture('ffmpeg-64x48.png')))).toEqual({ ok: false, problem: 'not-image' });
    decode = () => {
      throw new Error('corrupt');
    };
    expect(await call('attach:dropImage', attachId, new Uint8Array(picture('ffmpeg-64x48.png')))).toEqual({ ok: false, problem: 'not-image' });
    decode = () => REENCODED;
    expect(uploads).toEqual([]);
  });

  it('turns down more than 25 MB before reading it', async () => {
    uploads.length = 0;
    decoded.length = 0;
    const big = new Uint8Array(25 * 1024 * 1024 + 1);
    big.set(picture('ffmpeg-64x48.png'));
    expect(await call('attach:dropImage', attachId, big)).toEqual({ ok: false, problem: 'too-large' });
    expect(decoded).toEqual([]);
    expect(uploads).toEqual([]);
  });

  it('takes an open attachment\'s id and bytes, and nothing else', async () => {
    const png = new Uint8Array(picture('ffmpeg-64x48.png'));
    await expect(Promise.resolve().then(() => call('attach:dropImage', attachId))).rejects.toThrow(/IPC rejected/);
    await expect(Promise.resolve().then(() => call('attach:dropImage', 'not-an-attachment', png))).rejects.toThrow(/IPC rejected/);
    for (const bad of ['/home/alice/picture.png', [0x89, 0x50], 42, null, {}, new Uint8Array(0)]) {
      await expect(Promise.resolve().then(() => call('attach:dropImage', attachId, bad))).rejects.toThrow(/IPC rejected/);
    }
    await expect(Promise.resolve().then(() => call('attach:dropImage', attachId, png, 'name.png'))).rejects.toThrow(/IPC rejected/);
  });
});

describe('the name and the path', () => {
  it('names a paste by local time and 8 hex digits, and nothing else passes', () => {
    expect(pastedImageName(new Date(2026, 11, 26, 9, 5, 7), '0a1b2c3d')).toBe('paste-20261226-090507-0a1b2c3d');
    for (const bad of ['paste-1-2-3', '../x', 'paste-20261226-090507-0a1b2c3d.png', 'paste-20261226-090507-0A1B2C3D']) {
      expect(PASTED_IMAGE_NAME.test(bad), bad).toBe(false);
      expect(() => savePastedImageCommand(bad), bad).toThrow();
    }
  });

  it('accepts only an absolute path ending in that name', () => {
    const name = 'paste-20261226-090507-0a1b2c3d';
    expect(isPastedImagePath(`/home/alice/.belayterm/pastes/${name}.png`, name)).toBe(true);
    expect(isPastedImagePath(`home/alice/.belayterm/pastes/${name}.png`, name)).toBe(false);
    expect(isPastedImagePath(`/home/alice/.belayterm/pastes/other.png`, name)).toBe(false);
    expect(isPastedImagePath(`/home/al\nice/.belayterm/pastes/${name}.png`, name)).toBe(false);
    expect(isPastedImagePath(`/home/al\u009bice/.belayterm/pastes/${name}.png`, name)).toBe(false);
  });
});

// The script runs on the remote host, which is always a POSIX shell; a Windows runner has no
// /bin/sh to try it with (CI failed with spawnSync /bin/sh ENOENT after 0.1.10). The real-sshd
// integration test covers it end to end.
describe.skipIf(process.platform === 'win32')('the save script, run by a real sh', () => {
  const home = mkdtempSync(join(tmpdir(), 'belayterm-paste-'));
  afterAll(() => rmSync(home, { recursive: true, force: true }));
  const name = 'paste-20261226-090507-0a1b2c3d';
  // What the host's login shell would be handed, run the same way: one string, by a shell.
  const run = (): string =>
    execFileSync('/bin/sh', ['-c', savePastedImageCommand(name)], { input: PNG, env: { HOME: home, PATH: '/usr/bin:/bin' } }).toString();

  it('writes the bytes to ~/.belayterm/pastes, private to the user, and prints the path', () => {
    const printedPath = run();
    expect(printedPath).toBe(join(home, '.belayterm', 'pastes', `${name}.png`));
    expect(readFileSync(printedPath).equals(PNG)).toBe(true);
    expect(statSync(printedPath).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, '.belayterm', 'pastes')).mode & 0o777).toBe(0o700);
    expect(isPastedImagePath(printedPath, name)).toBe(true);
  });

  it('never writes over a file that is already there', () => {
    expect(() => run()).toThrow();
    expect(readFileSync(join(home, '.belayterm', 'pastes', `${name}.png`)).equals(PNG)).toBe(true);
  });
});
