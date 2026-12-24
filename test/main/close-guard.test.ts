/**
 * The close round-trip, exercised rather than described.
 *
 * DESIGN.md §4.3 and CLAUDE.md both say the same thing: "any close affordance in our UI must
 * distinguish detach from kill, and default to detach… the single most likely way a user loses
 * work with this class of app". The menu is only one of the ways a window gets closed, so the
 * guard has to cover the titlebar X and the bridge's own `close()` as well — "a safeguard that
 * only covers the menu is not a safeguard" (close-guard.ts).
 *
 * The window here is a test double of Electron's `BrowserWindow`, not a mock of the code under
 * test: the state machine being exercised is ours, and every assertion is about what it does.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { exportedFunctions, loadMainModules, type MainExport } from '../helpers/main-modules';

vi.mock('electron', async () => (await import('../helpers/electron-mock')).electronMock());

interface CloseEventLike {
  preventDefault: () => void;
}

interface Harness {
  /** Passed where a BrowserWindow is expected. */
  readonly window: unknown;
  /** Channels pushed to the renderer, in order. */
  readonly sent: readonly string[];
  readonly closeCalls: () => number;
  /** Fire the window's 'close' event, as the titlebar X and `window.close()` both do. */
  readonly emitClose: () => { prevented: boolean };
  readonly emitRenderProcessGone: () => void;
}

function makeHarness(): Harness {
  const windowListeners = new Map<string, ((event: CloseEventLike) => void)[]>();
  const webContentsListeners = new Map<string, (() => void)[]>();
  const sent: string[] = [];
  let closeCalls = 0;

  const webContents = {
    on: (event: string, listener: () => void) => {
      webContentsListeners.set(event, [...(webContentsListeners.get(event) ?? []), listener]);
      return webContents;
    },
    send: (channel: string) => {
      sent.push(channel);
    },
  };

  const window = {
    on: (event: string, listener: (closeEvent: CloseEventLike) => void) => {
      windowListeners.set(event, [...(windowListeners.get(event) ?? []), listener]);
      return window;
    },
    once: (event: string, listener: (closeEvent: CloseEventLike) => void) => {
      windowListeners.set(event, [...(windowListeners.get(event) ?? []), listener]);
      return window;
    },
    isDestroyed: () => false,
    // Electron's close() re-enters the 'close' event; the tests emit it explicitly instead, so
    // that "did the guard let it through?" and "did it ask to close?" stay separate questions.
    close: () => {
      closeCalls += 1;
    },
    webContents,
  };

  return {
    window,
    sent,
    closeCalls: () => closeCalls,
    emitClose: () => {
      let prevented = false;
      const event: CloseEventLike = {
        preventDefault: () => {
          prevented = true;
        },
      };
      for (const listener of windowListeners.get('close') ?? []) listener(event);
      return { prevented };
    },
    emitRenderProcessGone: () => {
      for (const listener of webContentsListeners.get('render-process-gone') ?? []) listener();
    },
  };
}

let install: MainExport | undefined;
let request: MainExport | undefined;
let resolve: MainExport | undefined;
let quit: MainExport | undefined;
let considered: string[] = [];

beforeAll(async () => {
  const { modules } = await loadMainModules();
  const functions = exportedFunctions(modules);
  considered = functions.map((candidate) => `${candidate.rel}#${candidate.name}`);
  const byName = (pattern: RegExp): MainExport | undefined =>
    functions.find((candidate) => pattern.test(candidate.name));
  install = byName(/^(install).*(close|guard)/i);
  request = byName(/^request.*close/i);
  resolve = byName(/^resolve.*close/i);
  quit = byName(/quitting/i);
});

/** Install the guard on a fresh window. */
function guarded(): Harness {
  const harness = makeHarness();
  install?.fn(harness.window);
  return harness;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('the close guard', () => {
  it('is exported by src/main', () => {
    expect(
      [install?.name, request?.name, resolve?.name].filter(Boolean).length,
      `Expected an installer, a requester and a resolver for the close round-trip in src/main/**. Found: ${considered.join(', ') || '(none)'}.`,
    ).toBe(3);
  });

  it('intercepts the titlebar X and asks the renderer instead', () => {
    const harness = guarded();
    const { prevented } = harness.emitClose();
    expect(prevented, 'the native close must be prevented until the renderer answers').toBe(true);
    expect(harness.sent, 'the renderer should be asked, once').toEqual(['menu:closeRequest']);
    expect(harness.closeCalls(), 'nothing may close before the answer arrives').toBe(0);
  });

  it('asks without closing when the menu requests a close', () => {
    const harness = guarded();
    request?.fn(harness.window);
    expect(harness.sent).toEqual(['menu:closeRequest']);
    expect(harness.closeCalls()).toBe(0);
  });

  it.each(['detach', 'kill'])('closes the window when the renderer answers %j', (resolution) => {
    const harness = guarded();
    harness.emitClose();
    resolve?.fn(harness.window, resolution);
    expect(harness.closeCalls(), `${resolution} should close the window`).toBe(1);
  });

  it('does NOT close when the renderer answers cancel', () => {
    const harness = guarded();
    harness.emitClose();
    resolve?.fn(harness.window, 'cancel');
    expect(
      harness.closeCalls(),
      'cancel means the user backed out. Closing here would be the work loss the dialog exists to prevent.',
    ).toBe(0);
  });

  it('asks again after a cancel, rather than treating the next attempt as insistence', () => {
    const harness = guarded();
    harness.emitClose();
    resolve?.fn(harness.window, 'cancel');
    const second = harness.emitClose();
    expect(second.prevented, 'the next ⌘W must be a fresh question').toBe(true);
    expect(harness.sent).toEqual(['menu:closeRequest', 'menu:closeRequest']);
    expect(harness.closeCalls()).toBe(0);
  });

  it('lets the close through once the renderer has said yes', () => {
    const harness = guarded();
    harness.emitClose();
    resolve?.fn(harness.window, 'detach');
    // Electron's own close() re-enters 'close'; the guard must not ask a second time.
    const second = harness.emitClose();
    expect(second.prevented, 'a resolved close must not be intercepted again').toBe(false);
  });

  it('never closes on a timer, however long the user takes to decide', () => {
    // close-guard.ts is explicit that the escape hatch is a second attempt and NOT a timeout:
    // a timer cannot tell "no dialog appeared" from "the dialog is up and the user is reading
    // it", so any timer polite enough to wait is also long enough to yank the window away
    // mid-decision — turning the safeguard into a way to lose work.
    vi.useFakeTimers();
    const harness = guarded();
    harness.emitClose();
    vi.advanceTimersByTime(60_000);
    expect(harness.closeCalls(), 'a pending question must never resolve itself').toBe(0);
    expect(harness.sent, 'and it must not re-ask on its own either').toEqual(['menu:closeRequest']);
  });

  it('lets an insistent second attempt through, so an unanswered question cannot deadlock', () => {
    vi.useFakeTimers();
    const harness = guarded();
    const first = harness.emitClose();
    expect(first.prevented).toBe(true);
    vi.advanceTimersByTime(1500);
    const second = harness.emitClose();
    expect(
      second.prevented,
      'a renderer that never answers (crashed, or a preload that failed to load) must not make the window unclosable',
    ).toBe(false);
  });

  it('does not let a double-tap of the accelerator skip the question', () => {
    vi.useFakeTimers();
    const harness = guarded();
    harness.emitClose();
    vi.advanceTimersByTime(100);
    const second = harness.emitClose();
    expect(second.prevented, 'two fast ⌘W presses are one decision, not insistence').toBe(true);
    expect(harness.closeCalls()).toBe(0);
  });

  it('stops guarding a window whose renderer has gone', () => {
    const harness = guarded();
    harness.emitRenderProcessGone();
    const { prevented } = harness.emitClose();
    expect(
      prevented,
      'a dead renderer can never answer, so leaving the guard armed would make the window unclosable',
    ).toBe(false);
  });

  it('ignores a resolution for a window it does not know', () => {
    const stranger = makeHarness();
    expect(() => resolve?.fn(stranger.window, 'kill')).not.toThrow();
    expect(stranger.closeCalls(), 'an unguarded window must not be closed by a stray answer').toBe(
      0,
    );
  });
});

/*
 * Last on purpose: `markQuitting` sets module-level state that cannot be undone, and every test
 * above depends on the guard still being armed. Keep this block at the bottom of the file.
 */
describe('quitting', () => {
  it('stops guarding, so ⌘Q cannot hang', () => {
    expect(
      quit?.name,
      'expected a markQuitting-style export: without it, app.quit() closes each window, every one asks a renderer that is also being torn down, and the quit never finishes',
    ).toBeDefined();
    const harness = guarded();
    quit?.fn();
    const { prevented } = harness.emitClose();
    expect(prevented, 'a quit must not be intercepted per window').toBe(false);
  });
});
