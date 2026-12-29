/**
 * `window:resolveClose` is the channel that makes the detach-vs-kill safeguard real: main closes
 * the window only when the renderer answers on it. So it is validated the same way
 * `app:openExternal` is — a tiny accepted set, and a long rejected one.
 *
 * This drives the REAL handler. `ipcMain` is replaced with a recorder so the handler
 * registration can be captured and invoked directly, but nothing about the validation or the
 * close state machine is faked: the chain under test is
 * handler → validation → close-guard → window.close().
 *
 * "Every IPC handler validates its input" (CLAUDE.md security rule 3). A window that closed on a
 * malformed message would be precisely the work-loss bug the safeguard exists to prevent.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { IPC_CHANNELS } from '@shared/ipc';

import {
  ACCEPTED_CLOSE_RESOLUTIONS,
  REJECTED_CLOSE_RESOLUTIONS,
} from '../fixtures/close-resolutions';
import { exportedFunctions, loadMainModules, type MainExport } from '../helpers/main-modules';
import { ownPageEvent } from '../helpers/ipc-event';

type IpcHandler = (event: unknown, ...args: unknown[]) => unknown;

const recorder = vi.hoisted(() => ({
  invoke: new Map<string, IpcHandler>(),
  send: new Map<string, IpcHandler>(),
  /** Flipped to false to simulate a sender with no owning window. */
  senderHasWindow: true,
  closeCalls: 0,
  pasteCalls: 0,
  windowListeners: new Map<string, ((event: { preventDefault: () => void }) => void)[]>(),
  webContentsListeners: new Map<string, (() => void)[]>(),
}));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const base = electronMock();

  const webContents = {
    on: (event: string, listener: () => void) => {
      recorder.webContentsListeners.set(event, [
        ...(recorder.webContentsListeners.get(event) ?? []),
        listener,
      ]);
      return webContents;
    },
    send: () => undefined,
    paste: () => {
      recorder.pasteCalls += 1;
    },
  };

  const theWindow = {
    on: (event: string, listener: (closeEvent: { preventDefault: () => void }) => void) => {
      recorder.windowListeners.set(event, [
        ...(recorder.windowListeners.get(event) ?? []),
        listener,
      ]);
      return theWindow;
    },
    isDestroyed: () => false,
    close: () => {
      recorder.closeCalls += 1;
    },
    minimize: () => undefined,
    maximize: () => undefined,
    unmaximize: () => undefined,
    isMaximized: () => false,
    webContents,
  };

  const BrowserWindow = Object.assign(function BrowserWindowStub() {}, {
    fromWebContents: () => (recorder.senderHasWindow ? theWindow : null),
    getAllWindows: () => [theWindow],
    getFocusedWindow: () => theWindow,
  });

  return {
    ...base,
    BrowserWindow,
    ipcMain: {
      handle: (channel: string, handler: IpcHandler) => recorder.invoke.set(channel, handler),
      handleOnce: (channel: string, handler: IpcHandler) => recorder.invoke.set(channel, handler),
      on: (channel: string, handler: IpcHandler) => recorder.send.set(channel, handler),
      once: (channel: string, handler: IpcHandler) => recorder.send.set(channel, handler),
      removeHandler: () => undefined,
      removeAllListeners: () => undefined,
    },
    __theWindow: theWindow,
  };
});

/** A plausible IpcMainInvokeEvent: only `sender` is read, and only to find the owning window. */
const event = ownPageEvent();

/**
 * `it.each` renders `['detach']` and `{ toString: () => 'detach' }` indistinguishably from the
 * accepted `'detach'`, which makes a failure report ambiguous about which case broke.
 */
function describeValue(value: unknown): string {
  if (typeof value === 'string') return `the string ${JSON.stringify(value)}`;
  if (Array.isArray(value)) return `the array ${JSON.stringify(value)}`;
  if (typeof value === 'object' && value !== null) {
    const keys = Object.keys(value);
    return keys.length === 0 ? 'an object with no keys' : `the object { ${keys.join(', ')} }`;
  }
  return `the ${typeof value} ${String(value)}`;
}

const REJECTED_CASES = REJECTED_CLOSE_RESOLUTIONS.map((value) => ({
  label: describeValue(value),
  value,
}));

let registrar: MainExport | undefined;
let installGuard: MainExport | undefined;

beforeAll(async () => {
  const { modules } = await loadMainModules();
  const functions = exportedFunctions(modules);
  registrar = functions.find((candidate) => /^register.*(ipc|handler)/i.test(candidate.name));
  installGuard = functions.find((candidate) => /^install.*(close|guard)/i.test(candidate.name));

  registrar?.fn();
  // Arm the guard on the same window the mocked BrowserWindow resolves senders to, so an
  // accepted resolution travels the whole way through to window.close().
  const electron: Record<string, unknown> = await import('electron');
  installGuard?.fn(electron['__theWindow']);
});

function resolveCloseHandler(): IpcHandler | undefined {
  return recorder.invoke.get('window:resolveClose');
}

function callResolveClose(value: unknown): { threw: boolean; closedBy: number } {
  const before = recorder.closeCalls;
  const handler = resolveCloseHandler();
  let threw = false;
  try {
    handler?.(event, value);
  } catch {
    threw = true;
  }
  return { threw, closedBy: recorder.closeCalls - before };
}

describe('handler registration', () => {
  it('registers every contract channel through a discoverable entry point', () => {
    expect(
      registrar?.name,
      'no exported register*Ipc*/register*Handlers* function found in src/main/**',
    ).toBeDefined();
    const registered = [...recorder.invoke.keys(), ...recorder.send.keys()].sort();
    expect(registered, 'the registered set must be exactly IPC_CHANNELS').toEqual(
      [...IPC_CHANNELS].sort(),
    );
  });

  it('puts window:resolveClose on invoke, not send', () => {
    // `handle` lets main refuse an invalid resolution with a real error instead of dropping it.
    expect(recorder.invoke.has('window:resolveClose')).toBe(true);
    expect(recorder.send.has('window:resolveClose')).toBe(false);
  });
});

describe('window:resolveClose input validation', () => {
  it.each(ACCEPTED_CLOSE_RESOLUTIONS)('accepts %j', (resolution) => {
    const { threw } = callResolveClose(resolution);
    expect(threw, `"${resolution}" is in CloseResolution and must be accepted`).toBe(false);
  });

  it.each(REJECTED_CASES)('rejects $label', ({ value }) => {
    const { threw, closedBy } = callResolveClose(value);
    expect(threw, 'an unrecognised resolution must be refused loudly, not ignored').toBe(true);
    expect(closedBy, 'and it must never close a window on the way out').toBe(0);
  });

  it('rejects the wrong number of arguments', () => {
    const handler = resolveCloseHandler();
    expect(() => handler?.(event)).toThrow();
    expect(() => handler?.(event, 'detach', 'kill')).toThrow();
  });

  it('rejects a sender with no owning window', () => {
    recorder.senderHasWindow = false;
    try {
      expect(() => resolveCloseHandler()?.(event, 'detach')).toThrow();
    } finally {
      recorder.senderHasWindow = true;
    }
  });
});

describe('the accepted resolutions reach the close guard', () => {
  it('closes the window on detach', () => {
    expect(callResolveClose('detach').closedBy).toBe(1);
  });

  it('closes the window on kill', () => {
    expect(callResolveClose('kill').closedBy).toBe(1);
  });

  it('does not close the window on cancel', () => {
    // The whole point of the round-trip. If this ever passes a close through, the dialog has
    // become decoration.
    expect(callResolveClose('cancel').closedBy).toBe(0);
  });
});

// The Session menu's three flags (0.1.8+). Main rebuilds the menu from them, so they are held
// to exactly three booleans: nothing else crosses on this channel.
describe('window:paste (right-click in a terminal, issue #40)', () => {
  const handler = (): IpcHandler | undefined => recorder.send.get('window:paste');

  it('pastes into the sender\'s own window, as Edit → Paste does', () => {
    const before = recorder.pasteCalls;
    handler()?.(event);
    expect(recorder.pasteCalls).toBe(before + 1);
  });

  it('takes nothing: anything passed is refused and nothing is pasted', () => {
    const before = recorder.pasteCalls;
    handler()?.(event, 'text the page chose');
    expect(recorder.pasteCalls).toBe(before);
  });

  it('does nothing for a sender with no belayterm window', () => {
    const before = recorder.pasteCalls;
    recorder.senderHasWindow = false;
    try {
      handler()?.(event);
    } finally {
      recorder.senderHasWindow = true;
    }
    expect(recorder.pasteCalls).toBe(before);
  });
});

describe('window:setSessionMenu input validation', () => {
  const handler = (): IpcHandler | undefined => recorder.invoke.get('window:setSessionMenu');
  const valid = { open: true, hasWindow: false, canReopen: false };

  it('accepts exactly the three booleans', () => {
    expect(() => handler()?.(event, valid)).not.toThrow();
  });

  it.each([
    ['a missing key', { open: true, hasWindow: false }],
    ['an extra key', { ...valid, command: 'kill-server' }],
    ['a string for a boolean', { ...valid, open: 'true' }],
    ['null', null],
    ['an array', [true, false, false]],
    ['a string', 'open'],
  ])('refuses %s', (_label, value) => {
    expect(() => handler()?.(event, value)).toThrow(/setSessionMenu/);
  });

  it('refuses the wrong number of arguments, and a sender with no window', () => {
    expect(() => handler()?.(event)).toThrow();
    expect(() => handler()?.(event, valid, valid)).toThrow();
    recorder.senderHasWindow = false;
    try {
      expect(() => handler()?.(event, valid)).toThrow();
    } finally {
      recorder.senderHasWindow = true;
    }
  });
});
