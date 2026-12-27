/**
 * The terminal panel's shells on this computer (owner 2026-12-26), main's side: what is
 * started, with what, and what the page can and cannot make it do. Then the same through the
 * REAL IPC handlers, and once with a REAL pseudo-terminal running a real shell.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { LocalEvent, LocalOpenResult } from '@shared/ipc';

import { ownPageEvent } from '../helpers/ipc-event';
import {
  chooseShell,
  loadNodePty,
  LocalTerminals,
  MAX_LOCAL_TERMINALS,
  shellEnvironment,
  type Pty,
  type PtyOptions,
  type SpawnPty,
  type OpenHostShell,
} from '../../src/main/local-terminals';
import type { RemoteShellHandlers } from '../../src/main/ssh/transport';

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

interface FakePty extends Pty {
  file: string;
  args: string[];
  options: PtyOptions;
  written: string[];
  sizes: [number, number][];
  killed: boolean;
  print(text: string): void;
  exit(code: number): void;
}

function fakeSpawner(): { spawn: SpawnPty; made: FakePty[] } {
  const made: FakePty[] = [];
  const spawn: SpawnPty = (file, args, options) => {
    const data = new Set<(text: string) => void>();
    const exits = new Set<(event: { exitCode: number }) => void>();
    const pty: FakePty = {
      file,
      args,
      options,
      written: [],
      sizes: [],
      killed: false,
      onData: (listener) => {
        data.add(listener);
        return { dispose: () => data.delete(listener) };
      },
      onExit: (listener) => {
        exits.add(listener);
        return { dispose: () => exits.delete(listener) };
      },
      write: (text) => pty.written.push(text),
      resize: (columns, rows) => pty.sizes.push([columns, rows]),
      kill: () => {
        pty.killed = true;
      },
      print: (text) => data.forEach((listener) => listener(text)),
      exit: (code) => exits.forEach((listener) => listener({ exitCode: code })),
    };
    made.push(pty);
    return pty;
  };
  return { spawn, made };
}

const ENV = { SHELL: '/bin/sh', PATH: '/usr/bin', HOME: '/home/alice', ELECTRON_RUN_AS_NODE: '1', NODE_OPTIONS: '--require x', LANG: 'en_US.UTF-8' };

function registry(platform: NodeJS.Platform = 'darwin'): { locals: LocalTerminals; made: FakePty[]; events: LocalEvent[] } {
  const { spawn, made } = fakeSpawner();
  const events: LocalEvent[] = [];
  const locals = new LocalTerminals((event) => events.push(event), () => spawn, platform, ENV, () => '/home/alice');
  return { locals, made, events };
}

const opened = (result: LocalOpenResult): string => {
  if (!result.ok) throw new Error(`open failed: ${result.problem}`);
  return result.termId;
};

describe('which shell', () => {
  const all = (): boolean => true;
  it('is the user\'s own, a login shell on macOS, as Terminal.app starts it', () => {
    expect(chooseShell('darwin', { SHELL: '/opt/homebrew/bin/fish' }, all)).toEqual({ file: '/opt/homebrew/bin/fish', args: ['-l'] });
    expect(chooseShell('linux', { SHELL: '/usr/bin/zsh' }, all)).toEqual({ file: '/usr/bin/zsh', args: [] });
  });

  it('falls back to the platform\'s usual one when $SHELL is missing, relative, odd or not there', () => {
    expect(chooseShell('darwin', {}, all).file).toBe('/bin/zsh');
    expect(chooseShell('linux', { SHELL: 'zsh' }, all).file).toBe('/bin/bash');
    expect(chooseShell('linux', { SHELL: '/bin/zsh\nrm -rf' }, all).file).toBe('/bin/bash');
    expect(chooseShell('linux', { SHELL: '/nowhere/zsh' }, (path) => path === '/bin/bash').file).toBe('/bin/bash');
    expect(chooseShell('linux', {}, () => false).file).toBe('/bin/sh');
  });

  it('is PowerShell on Windows', () => {
    expect(chooseShell('win32', { SHELL: '/bin/zsh', COMSPEC: 'C:\\evil.exe' })).toEqual({ file: 'powershell.exe', args: ['-NoLogo'] });
  });
});

describe('the environment a shell gets', () => {
  it('is this app\'s, less Electron\'s and Node\'s own switches, plus a terminal\'s', () => {
    const env = shellEnvironment(ENV);
    expect(env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
    expect(env['NODE_OPTIONS']).toBeUndefined();
    expect(env).toMatchObject({ PATH: '/usr/bin', HOME: '/home/alice', LANG: 'en_US.UTF-8', TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'belayterm' });
  });
});

describe('LocalTerminals', () => {
  it('starts the user\'s shell in their home folder, at the size asked, and names the tab after it', () => {
    const { locals, made } = registry();
    const result = locals.open(100, 30);
    expect(result).toMatchObject({ ok: true, name: 'sh' });
    expect(made).toHaveLength(1);
    expect(made[0]).toMatchObject({ file: '/bin/sh', args: ['-l'] });
    expect(made[0]?.options).toMatchObject({ cols: 100, rows: 30, cwd: '/home/alice', name: 'xterm-256color' });
    expect(made[0]?.options.env['ELECTRON_RUN_AS_NODE']).toBeUndefined();
  });

  it('hands out a fresh random id each time', () => {
    const { locals } = registry();
    const a = opened(locals.open(80, 24));
    const b = opened(locals.open(80, 24));
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('passes typing and sizes to that shell only', () => {
    const { locals, made } = registry();
    const a = opened(locals.open(80, 24));
    opened(locals.open(80, 24));
    locals.input(a, 'ls\r');
    locals.resize(a, 120, 40);
    expect(made[0]?.written).toEqual(['ls\r']);
    expect(made[0]?.sizes).toEqual([[120, 40]]);
    expect(made[1]?.written).toEqual([]);
  });

  it('reports what a shell prints as bytes, and its end, which forgets it', () => {
    const { locals, made, events } = registry();
    const a = opened(locals.open(80, 24));
    made[0]?.print('café\r\n');
    made[0]?.exit(0);
    expect(events).toEqual([
      { termId: a, kind: 'output', data: new Uint8Array(Buffer.from('café\r\n', 'utf8')) },
      { termId: a, kind: 'exit', code: 0 },
    ]);
    expect(locals.has(a)).toBe(false);
  });

  it('ends the shell on close, and says nothing more about it', () => {
    const { locals, made, events } = registry();
    const a = opened(locals.open(80, 24));
    locals.close(a);
    expect(made[0]?.killed).toBe(true);
    made[0]?.print('late output');
    made[0]?.exit(1);
    expect(events).toEqual([]);
    expect(locals.has(a)).toBe(false);
  });

  it('ends every shell on closeAll (quit, reload, crash)', () => {
    const { locals, made } = registry();
    opened(locals.open(80, 24));
    opened(locals.open(80, 24));
    locals.closeAll();
    expect(made.every((pty) => pty.killed)).toBe(true);
  });

  it('starts at most eight', () => {
    const { locals } = registry();
    for (let i = 0; i < MAX_LOCAL_TERMINALS; i += 1) opened(locals.open(80, 24));
    expect(locals.open(80, 24)).toEqual({ ok: false, problem: 'too-many' });
  });

  it('says so when the pseudo-terminal part will not load, and when the shell will not start', () => {
    const none = new LocalTerminals(() => undefined, () => null, 'linux', ENV, () => '/home/alice');
    expect(none.open(80, 24)).toEqual({ ok: false, problem: 'unavailable' });
    const broken = new LocalTerminals(
      () => undefined,
      () => () => {
        throw new Error('spawn failed');
      },
      'linux',
      ENV,
      () => '/home/alice',
    );
    expect(broken.open(80, 24)).toEqual({ ok: false, problem: 'failed' });
  });
});

/** A host's shell as the transport hands it over: what was typed, sizes, and whether it closed. */
interface FakeHostShell {
  hostId: string;
  size: [number, number];
  handlers: RemoteShellHandlers;
  written: string[];
  sizes: [number, number][];
  closed: boolean;
}

function hostShells(answer: 'ok' | 'not-connected' | 'connection-lost'): { open: OpenHostShell; made: FakeHostShell[] } {
  const made: FakeHostShell[] = [];
  const open: OpenHostShell = (hostId, columns, rows, handlers) => {
    if (answer !== 'ok') return Promise.resolve({ ok: false, problem: answer });
    const shell: FakeHostShell = { hostId, size: [columns, rows], handlers, written: [], sizes: [], closed: false };
    made.push(shell);
    return Promise.resolve({
      ok: true,
      shell: {
        write: (text) => shell.written.push(text),
        resize: (c, r) => shell.sizes.push([c, r]),
        close: () => {
          shell.closed = true;
          handlers.onClose(null);
        },
      },
    });
  };
  return { open, made };
}

function hostRegistry(answer: 'ok' | 'not-connected' | 'connection-lost' = 'ok'): {
  locals: LocalTerminals;
  shells: FakeHostShell[];
  events: LocalEvent[];
} {
  const { spawn } = fakeSpawner();
  const { open, made } = hostShells(answer);
  const events: LocalEvent[] = [];
  const locals = new LocalTerminals((event) => events.push(event), () => spawn, 'darwin', ENV, () => '/home/alice', open);
  return { locals, shells: made, events };
}

describe('host terminals (owner 2026-12-27: the terminal panel follows the host)', () => {
  it('opens a shell on that host at the size asked, under an id like any other', async () => {
    const { locals, shells } = hostRegistry();
    const result = await locals.openOnHost('web', 100, 30);
    expect(result).toMatchObject({ ok: true, name: 'ssh' });
    expect(shells).toHaveLength(1);
    expect(shells[0]).toMatchObject({ hostId: 'web', size: [100, 30] });
    expect(locals.has(opened(result))).toBe(true);
  });

  it('passes typing and sizes to that shell, and close ends it', async () => {
    const { locals, shells, events } = hostRegistry();
    const termId = opened(await locals.openOnHost('web', 80, 24));
    locals.input(termId, 'uptime\r');
    locals.resize(termId, 120, 40);
    expect(shells[0]?.written).toEqual(['uptime\r']);
    expect(shells[0]?.sizes).toEqual([[120, 40]]);
    locals.close(termId);
    expect(shells[0]?.closed).toBe(true);
    expect(locals.has(termId)).toBe(false);
    // Closed by the user: no exit event comes back for a tab the page already removed.
    expect(events.filter((each) => each.kind === 'exit')).toEqual([]);
  });

  it('reports what the host printed, and its end when the host or the connection ends it', async () => {
    const { locals, shells, events } = hostRegistry();
    const termId = opened(await locals.openOnHost('web', 80, 24));
    shells[0]?.handlers.onData(Buffer.from('alice@web:~$ '));
    shells[0]?.handlers.onClose(0);
    expect(events).toEqual([
      { termId, kind: 'output', data: new Uint8Array(Buffer.from('alice@web:~$ ')) },
      { termId, kind: 'exit', code: 0 },
    ]);
    expect(locals.has(termId)).toBe(false);
  });

  it('keeps what the host printed before the id existed (a login banner) and sends it under that id', async () => {
    const { spawn } = fakeSpawner();
    const events: LocalEvent[] = [];
    const open: OpenHostShell = (_hostId, _columns, _rows, handlers) => {
      handlers.onData(Buffer.from('Welcome\r\n'));
      return Promise.resolve({ ok: true, shell: { write: () => undefined, resize: () => undefined, close: () => undefined } });
    };
    const locals = new LocalTerminals((event) => events.push(event), () => spawn, 'darwin', ENV, () => '/home/alice', open);
    const termId = opened(await locals.openOnHost('web', 80, 24));
    await Promise.resolve();
    // Under the id the page is given (its feed holds bytes for a terminal not yet drawn).
    expect(events).toEqual([{ termId, kind: 'output', data: new Uint8Array(Buffer.from('Welcome\r\n')) }]);
  });

  it('says so when the host is not connected, or would not open a shell', async () => {
    expect(await hostRegistry('not-connected').locals.openOnHost('web', 80, 24)).toEqual({ ok: false, problem: 'not-connected' });
    expect(await hostRegistry('connection-lost').locals.openOnHost('web', 80, 24)).toEqual({ ok: false, problem: 'connection-lost' });
    const { spawn } = fakeSpawner();
    const thrown = new LocalTerminals(() => undefined, () => spawn, 'darwin', ENV, () => '/home/alice', () => Promise.reject(new Error('x')));
    expect(await thrown.openOnHost('web', 80, 24)).toEqual({ ok: false, problem: 'connection-lost' });
    // A shell that ended while it was being opened is not handed out.
    const gone = new LocalTerminals(() => undefined, () => spawn, 'darwin', ENV, () => '/home/alice', (_h, _c, _r, handlers) => {
      handlers.onClose(1);
      return Promise.resolve({ ok: true, shell: { write: () => undefined, resize: () => undefined, close: () => undefined } });
    });
    expect(await gone.openOnHost('web', 80, 24)).toEqual({ ok: false, problem: 'connection-lost' });
  });

  it('shares the cap of eight with this computer\'s shells, counting ones still opening', async () => {
    const { spawn } = fakeSpawner();
    let release = (): void => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const open: OpenHostShell = async () => {
      await gate;
      return { ok: true, shell: { write: () => undefined, resize: () => undefined, close: () => undefined } };
    };
    const locals = new LocalTerminals(() => undefined, () => spawn, 'darwin', ENV, () => '/home/alice', open);
    for (let i = 0; i < 4; i += 1) opened(locals.open(80, 24));
    const waiting = [0, 1, 2, 3].map(() => locals.openOnHost('web', 80, 24));
    // Four open, four opening: a ninth of either kind is refused at once.
    expect(locals.open(80, 24)).toEqual({ ok: false, problem: 'too-many' });
    expect(await locals.openOnHost('web', 80, 24)).toEqual({ ok: false, problem: 'too-many' });
    release();
    expect((await Promise.all(waiting)).every((result) => result.ok)).toBe(true);
    expect(MAX_LOCAL_TERMINALS).toBe(8);
  });

  it('ends host shells on closeAll too (quit, reload, crash)', async () => {
    const { locals, shells } = hostRegistry();
    await locals.openOnHost('web', 80, 24);
    await locals.openOnHost('db', 80, 24);
    locals.closeAll();
    expect(shells.map((shell) => shell.closed)).toEqual([true, true]);
  });
});

describe('the local: channels', () => {
  const event = ownPageEvent();
  const made: FakePty[] = [];
  function call(channel: string, ...args: unknown[]): unknown {
    const handler = recorder.invoke.get(channel);
    if (handler === undefined) throw new Error(`no handler registered for ${channel}`);
    return handler(event, ...args);
  }
  const refused = (channel: string, ...args: unknown[]): boolean => {
    try {
      call(channel, ...args);
      return false;
    } catch (error) {
      return /IPC rejected/.test(String(error));
    }
  };

  beforeAll(async () => {
    const { registerIpcHandlers } = await import('../../src/main/ipc/handlers');
    const { createHostService } = await import('../../src/main/ssh/host-service');
    const { AttachmentRegistry } = await import('../../src/main/attachments');
    const { fixtureEnvironment, fixtureFiles } = await import('../helpers/ssh-home');
    const service = createHostService({ files: fixtureFiles, environment: fixtureEnvironment(), connector: () => Promise.reject(new Error('not used')) });
    const fake = fakeSpawner();
    const spawn: SpawnPty = (...args) => {
      const pty = fake.spawn(...args) as FakePty;
      made.push(pty);
      return pty;
    };
    registerIpcHandlers(
      service,
      undefined,
      new AttachmentRegistry(service, () => undefined),
      undefined,
      undefined,
      undefined,
      undefined,
      new LocalTerminals(() => undefined, () => spawn, 'linux', ENV, () => '/home/alice', (hostId, columns, rows, handlers) =>
        service.openShell(hostId, columns, rows, handlers),
      ),
    );
    await call('hosts:list');
  });

  beforeEach(() => {
    made.length = 0;
  });

  it('opens a shell for a size, and nothing else', () => {
    const termId = opened(call('local:open', 90, 20) as LocalOpenResult);
    expect(made[0]).toMatchObject({ file: '/bin/sh', args: [] });
    expect(made[0]?.options).toMatchObject({ cols: 90, rows: 20, cwd: '/home/alice' });
    call('local:close', termId);
  });

  it.each([
    ['no size', []],
    ['a size and a program', [80, 24, '/bin/sh']],
    ['a size and options', [80, 24, { cwd: '/' }]],
    ['too small', [1, 24]],
    ['too big', [80, 501]],
    ['not whole', [80.5, 24]],
    ['not numbers', ['80', '24']],
  ])('refuses to open with %s', (_label, args) => {
    expect(refused('local:open', ...args)).toBe(true);
    expect(made).toEqual([]);
  });

  it('opens a host terminal only for a listed host and a size; a host not connected gets no shell', async () => {
    expect(await (call('local:openOnHost', 'web', 80, 24) as Promise<LocalOpenResult>)).toEqual({ ok: false, problem: 'not-connected' });
  });

  it.each([
    ['no host', [80, 24]],
    ['a host that was never listed', ['example.com', 80, 24]],
    ['an address instead of a host id', ['alice@10.0.0.5', 80, 24]],
    ['a bad size', ['web', 0, 24]],
    ['a size and a command', ['web', 80, 24, 'rm -rf ~']],
    ['options', ['web', 80, 24, { env: { X: '1' } }]],
  ])('refuses to open a host terminal with %s', (_label, args) => {
    expect(refused('local:openOnHost', ...args)).toBe(true);
  });

  it('types, resizes and closes only a shell it handed out, with checked input', () => {
    const termId = opened(call('local:open', 80, 24) as LocalOpenResult);
    call('local:input', termId, 'echo hi\r');
    call('local:resize', termId, 100, 30);
    expect(made[0]?.written).toEqual(['echo hi\r']);
    expect(made[0]?.sizes).toEqual([[100, 30]]);
    expect(refused('local:input', 'not-a-terminal', 'x')).toBe(true);
    expect(refused('local:input', termId, '')).toBe(true);
    expect(refused('local:input', termId, 'x'.repeat(64 * 1024 + 1))).toBe(true);
    expect(refused('local:input', termId, 42)).toBe(true);
    expect(refused('local:resize', termId, 0, 0)).toBe(true);
    expect(refused('local:close', termId, 'more')).toBe(true);
    call('local:close', termId);
    expect(made[0]?.killed).toBe(true);
    expect(refused('local:input', termId, 'x')).toBe(true);
  });
});

/*
 * A real pseudo-terminal running a real shell: node-pty's native part loads, the shell starts
 * in home, takes typing and prints. On every CI platform, Windows (PowerShell, ConPTY) too.
 */
describe('with node-pty and a real shell', () => {
  it('runs what is typed and prints its answer', { timeout: 40_000 }, async () => {
    const spawn = loadNodePty();
    expect(spawn, 'node-pty did not load: is its native part built?').not.toBeNull();
    const events: LocalEvent[] = [];
    const windows = process.platform === 'win32';
    const locals = new LocalTerminals((event) => events.push(event), () => spawn, process.platform, { ...process.env, SHELL: '/bin/sh' });
    const termId = opened(locals.open(80, 24));
    locals.input(termId, windows ? 'echo "local-$(6*7)"; (Get-Location).Path\r' : 'echo "local-$((6*7))"; pwd\r');
    const text = (): string =>
      Buffer.concat(events.filter((each) => each.kind === 'output').map((each) => Buffer.from((each as { data: Uint8Array }).data))).toString('utf8');
    const deadline = Date.now() + 30_000;
    while (!/local-42/.test(text()) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(text()).toMatch(/local-42/);
    expect(text()).toContain((await import('node:os')).homedir());
    locals.close(termId);
  });
});

describe('on Windows', () => {
  it('uses the ConPTY inside node-pty, so closing a terminal never runs this app as Node', () => {
    const { locals, made } = registry('win32');
    opened(locals.open(80, 24));
    expect(made[0]?.options.useConptyDll).toBe(true);
    const mac = registry('darwin');
    opened(mac.locals.open(80, 24));
    expect(mac.made[0]?.options.useConptyDll).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('node-pty as installed', () => {
  // Regression: node-pty 1.1.0 ships spawn-helper without its execute bit, and every shell on
  // macOS failed to start ("posix_spawnp failed"). scripts/node-pty-helper.mjs fixes it.
  it('has an executable macOS spawn-helper, so a Mac can start a shell', async () => {
    const { statSync } = await import('node:fs');
    for (const arch of ['darwin-arm64', 'darwin-x64']) {
      expect(statSync(`node_modules/node-pty/prebuilds/${arch}/spawn-helper`).mode & 0o111).toBe(0o111);
    }
  });
});
