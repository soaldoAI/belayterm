/**
 * Launching belayterm when it is already running (src/main/index.ts).
 *
 * Seen on macOS, 2026-12-23: with belayterm still running and its window closed (macOS keeps
 * an app resident), `npm start` showed nothing at all, and each try left another copy running.
 * The real lock is exercised in the UI test (test/e2e/desktop.sh launches a second copy); this
 * file pins what each copy does, which a single Linux run cannot show — there, closing the
 * last window quits the app, so "running with no window" never happens.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

type Listener = (...args: unknown[]) => void;

const state = vi.hoisted(() => ({
  lock: true,
  ready: false,
  windows: [] as Array<{ focus: () => void; isMinimized: () => boolean; restore: () => void }>,
  created: 0,
  exited: [] as number[],
  quit: 0,
  listeners: new Map<string, Listener[]>(),
  readyCallbacks: [] as Array<() => void>,
  power: new Map<string, Listener[]>(),
}));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const base = electronMock() as { app: Record<string, unknown>; BrowserWindow: new () => object };
  const app = {
    ...base.app,
    requestSingleInstanceLock: () => state.lock,
    exit: (code: number) => state.exited.push(code),
    quit: () => {
      state.quit += 1;
    },
    isReady: () => state.ready,
    on(event: string, listener: Listener) {
      state.listeners.set(event, [...(state.listeners.get(event) ?? []), listener]);
      return app;
    },
    whenReady: () => ({
      then(callback: () => void) {
        state.readyCallbacks.push(callback);
        return Promise.resolve();
      },
    }),
    enableSandbox: () => undefined,
    setName: () => undefined,
  };
  const Base = base.BrowserWindow;
  class BrowserWindow extends Base {
    static getAllWindows() {
      return state.windows;
    }
    constructor() {
      super();
      state.created += 1;
    }
  }
  const powerMonitor = {
    on(event: string, listener: Listener) {
      state.power.set(event, [...(state.power.get(event) ?? []), listener]);
      return powerMonitor;
    },
  };
  return { ...base, app, BrowserWindow, powerMonitor, default: { ...base, app, BrowserWindow, powerMonitor } };
});

async function launch(options: { lock: boolean }): Promise<void> {
  state.lock = options.lock;
  state.ready = false;
  state.windows = [];
  state.created = 0;
  state.exited = [];
  state.quit = 0;
  state.listeners = new Map();
  state.readyCallbacks = [];
  state.power = new Map();
  vi.resetModules();
  await import('../../src/main/index');
}

const emit = (event: string, ...args: unknown[]): void => {
  for (const listener of state.listeners.get(event) ?? []) listener(...args);
};

beforeEach(() => {
  vi.restoreAllMocks();
});

describe('a second launch', () => {
  it('exits at once, without running quit handlers, and never builds a window', async () => {
    await launch({ lock: false });
    expect(state.exited).toEqual([0]);
    expect(state.quit).toBe(0);
    // Even if Electron got as far as ready before exiting.
    state.ready = true;
    for (const callback of state.readyCallbacks) callback();
    expect(state.created).toBe(0);
  });
});

describe('the running copy, told of a second launch', () => {
  it('opens a window when it has none (macOS keeps the app running with none)', async () => {
    await launch({ lock: true });
    state.ready = true;
    emit('second-instance');
    expect(state.created).toBe(1);
  });

  it('brings its window forward when it has one, rather than opening another', async () => {
    await launch({ lock: true });
    state.ready = true;
    const focus = vi.fn();
    const restore = vi.fn();
    state.windows = [{ focus, isMinimized: () => true, restore }];
    emit('second-instance');
    expect(state.created).toBe(0);
    expect(restore).toHaveBeenCalledOnce();
    expect(focus).toHaveBeenCalledOnce();
  });

  it('does not try to open a window before it is ready', async () => {
    await launch({ lock: true });
    emit('second-instance');
    expect(state.created).toBe(0);
  });
});

describe('waking from sleep (DESIGN §8 phase 7f)', () => {
  it('listens for the computer waking, once ready — and only in the running copy', async () => {
    await launch({ lock: true });
    expect(state.power.get('resume') ?? []).toHaveLength(0);
    state.ready = true;
    for (const callback of state.readyCallbacks) callback();
    expect(state.power.get('resume') ?? []).toHaveLength(1);
    // Waking with nothing to reconnect is harmless.
    expect(() => {
      for (const listener of state.power.get('resume') ?? []) listener();
    }).not.toThrow();
  });

  it('a second copy never listens', async () => {
    await launch({ lock: false });
    state.ready = true;
    for (const callback of state.readyCallbacks) callback();
    expect(state.power.get('resume') ?? []).toHaveLength(0);
  });
});
