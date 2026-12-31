/**
 * Phase 4 in the renderer: picking a session opens it, tmux's windows become tabs, bytes reach
 * the right tab's terminal, keystrokes go back naming the window, and the close dialog's two
 * choices do two different things — Detach ends nothing, Kill is the only path that asks main
 * to end work on a server.
 *
 * Runs in jsdom with the bridge recorded, as hosts.test.ts does. xterm.js itself cannot run
 * in jsdom (it measures glyphs), so it is replaced by a recorder with the same surface the
 * component uses; the real one is driven by the UI test (test/e2e/scenario.mjs).
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AttachedWindow, AttachEvent, AttachOpenResult, BelaytermApi, HostList, HostStateEvent, LocalEvent, LocalOpenResult, MainEvent, PasteImageResult, TmuxSessionSummary } from '@shared/ipc';

const terminals = vi.hoisted(() => [] as FakeTerminalShape[]);
interface FakeTerminalShape {
  cols: number;
  rows: number;
  output: string[];
  resets: number;
  focused: number;
  disposed: boolean;
  options: Record<string, unknown>;
  type(data: string): void;
  pasted: string[];
  /** Rows of the screen, for link tests; a row ending in `\u0000` is wrapped onto the next. */
  screen: string[];
  linkProviders: { provideLinks(line: number, callback: (links: FakeLink[] | undefined) => void): void }[];
}

interface FakeLink {
  range: { start: { x: number; y: number }; end: { x: number; y: number } };
  text: string;
  activate(event: MouseEvent, text: string): void;
}

vi.mock('@xterm/xterm', () => {
  class Terminal implements FakeTerminalShape {
    cols: number;
    rows: number;
    output: string[] = [];
    resets = 0;
    focused = 0;
    disposed = false;
    options: Record<string, unknown>;
    private readonly listeners: ((data: string) => void)[] = [];
    constructor(options: Record<string, unknown>) {
      this.options = { ...options };
      this.cols = options['cols'] as number;
      this.rows = options['rows'] as number;
      terminals.push(this);
    }
    screen: string[] = [];
    linkProviders: FakeTerminalShape['linkProviders'] = [];
    registerLinkProvider(provider: FakeTerminalShape['linkProviders'][number]) {
      this.linkProviders.push(provider);
      return { dispose: () => undefined };
    }
    get buffer() {
      const rows = this.screen;
      return {
        active: {
          getLine: (at: number) =>
            at < 0 || at >= rows.length
              ? undefined
              : {
                  isWrapped: at > 0 && (rows[at - 1] ?? '').endsWith('\u0000'),
                  translateToString: (trim?: boolean) => {
                    const row = rows[at] ?? '';
                    const text = row.endsWith('\u0000') ? row.slice(0, -1) : row;
                    return trim === true ? text.trimEnd() : text.padEnd(this.cols);
                  },
                },
        },
      };
    }
    loadAddon(): void {}
    open(): void {}
    attachCustomKeyEventHandler(): void {}
    onCursorMove() {
      return { dispose: () => undefined };
    }
    hasSelection(): boolean {
      return false;
    }
    onData(listener: (data: string) => void) {
      this.listeners.push(listener);
      return { dispose: () => undefined };
    }
    write(data: Uint8Array): void {
      this.output.push(new TextDecoder().decode(data));
    }
    reset(): void {
      this.resets += 1;
      this.output = [];
    }
    resize(cols: number, rows: number): void {
      this.cols = cols;
      this.rows = rows;
    }
    focus(): void {
      this.focused += 1;
    }
    dispose(): void {
      this.disposed = true;
    }
    type(data: string): void {
      for (const listener of this.listeners) listener(data);
    }
    pasted: string[] = [];
    paste(text: string): void {
      this.pasted.push(text);
    }
  }
  return { Terminal };
});

vi.mock('@xterm/addon-fit', () => ({
  FitAddon: class {
    proposeDimensions() {
      return { cols: 120, rows: 40 };
    }
  },
}));

const { App } = await import('../../src/renderer/App');
const { scrollToCell } = await import('../../src/renderer/components/TerminalPane');

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

interface Harness {
  calls: { method: string; args: unknown[] }[];
  resolveOpen(result: AttachOpenResult): Promise<void>;
  attachEvent(event: AttachEvent): void;
  hostState(event: HostStateEvent): Promise<void>;
  menu(command: MainEvent): void;
  /** Plays what a local shell printed, or its end, into the window. */
  localEvent(event: LocalEvent): void;
  /** What local.open answers next; a fresh terminal (T1, T2, …) when null. */
  localOpenAnswer: LocalOpenResult | null;
}

const LIST: HostList = {
  configProblem: null,
  choice: 'all', sort: 'own',
  hosts: [
    {
      id: 'web',
      alias: 'web',
      address: 'web.example.com',
      skippedMatch: false,
      user: 'alice',
      port: 22,
      jumpHosts: [],
      usesProxyCommand: false,
      keyFiles: [],
      shown: true,
  editable: false,
  adoptable: false,
  alsoInOwnConfig: false,
  cloud: null,
      state: 'idle',
      reason: null,
      failedHop: null,
    },
    // The same machine by a second route (a VPN): its tmux lists the very same session ids.
    {
      id: 'web-vpn',
      alias: 'web-vpn',
      address: '10.0.0.5',
      skippedMatch: false,
      user: 'alice',
      port: 22,
      jumpHosts: [],
      usesProxyCommand: false,
      keyFiles: [],
      shown: true,
  editable: false,
  adoptable: false,
  alsoInOwnConfig: false,
  cloud: null,
      state: 'idle',
      reason: null,
      failedHop: null,
    },
  ],
};

const SESSIONS: TmuxSessionSummary[] = [
  { id: '$0', name: 'work', windows: 2, attachedClients: 0, createdAt: 1, lastActivityAt: 1, agentStatus: null, windowStatuses: [], folder: null },
  { id: '$1', name: 'build', windows: 1, attachedClients: 0, createdAt: 1, lastActivityAt: 1, agentStatus: null, windowStatuses: [], folder: null },
];

const WINDOWS: AttachedWindow[] = [
  { id: '@0', index: 0, name: 'sh', active: true, panes: 1, columns: 100, rows: 30 },
  { id: '@1', index: 1, name: 'logs', active: false, panes: 2, columns: 100, rows: 14 },
];

let harness: Harness;
let pasteAnswer: PasteImageResult = { ok: true, path: '/home/alice/.belayterm/pastes/paste-20261226-090507-0a1b2c3d.png' };
const dropAnswers: PasteImageResult[] = [];

/** What main says when asked which folder the open tab is in. */
let tabFolder: () => Promise<string | null> = () => Promise.resolve(null);

function install(): Harness {
  const hostHandlers = new Set<(event: HostStateEvent) => void>();
  const attachHandlers = new Set<(event: AttachEvent) => void>();
  const localHandlers = new Set<(event: LocalEvent) => void>();
  let localCount = 0;
  const menuHandlers = new Set<(command: MainEvent) => void>();
  const opens: ((result: AttachOpenResult) => void)[] = [];
  const h: Harness = {
    calls: [],
    async resolveOpen(result) {
      await act(async () => {
        opens.shift()?.(result);
        await Promise.resolve();
      });
    },
    attachEvent(event) {
      act(() => attachHandlers.forEach((handler) => handler(event)));
    },
    localEvent(event) {
      act(() => localHandlers.forEach((handler) => handler(event)));
    },
    localOpenAnswer: null,
    async hostState(event) {
      await act(async () => {
        hostHandlers.forEach((handler) => handler(event));
        await Promise.resolve();
      });
    },
    menu(command) {
      act(() => menuHandlers.forEach((handler) => handler(command)));
    },
  };
  const record =
    (method: string) =>
    (...args: unknown[]): Promise<void> => {
      h.calls.push({ method, args });
      return Promise.resolve();
    };
  const api: BelaytermApi = {
    getInfo: () => new Promise(() => undefined),
    secrets: { take: () => Promise.resolve({ ok: false as const, problem: 'empty' as const }), prepare: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), send: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), drop: () => Promise.resolve() },    tasks: { get: () => Promise.resolve({ tasks: [], last: null }), prepare: () => Promise.resolve({ ok: false, problem: 'failed' }), start: () => Promise.resolve({ ok: false, problem: 'expired' }), forget: () => Promise.resolve({ tasks: [], last: null }) },
    approvals: { read: () => Promise.resolve({ ok: true, prompt: null }), answer: () => Promise.resolve({ ok: true }) },
    folders: { get: () => Promise.resolve({}), set: () => Promise.resolve(), find: () => Promise.resolve([]) },
    window: {
      minimize: () => undefined,
      maximize: () => undefined,
      close: () => undefined,
      paste: () => {
        h.calls.push({ method: 'window.paste', args: [] });
      },
      resolveClose: (resolution) => {
        h.calls.push({ method: 'window.resolveClose', args: [resolution] });
      },
      setSessionMenu: (state) => {
        h.calls.push({ method: 'window.setSessionMenu', args: [state] });
      },
    },
    onMenuCommand: (handler) => {
      menuHandlers.add(handler);
      return () => menuHandlers.delete(handler);
    },
    hosts: {
      list: () => Promise.resolve(structuredClone(LIST)),
      setOrder: () => Promise.reject(new Error('not in this test')),
      setSort: () => Promise.reject(new Error('not in this test')),
      setShown: () => Promise.resolve(structuredClone(LIST)),
      connect: record('hosts.connect'),
      disconnect: record('hosts.disconnect'),
      onState: (handler) => {
        hostHandlers.add(handler);
        return () => hostHandlers.delete(handler);
      },
      previewNew: () => Promise.resolve({ ok: false, errors: {} }),
      addNew: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      parsePasted: () => Promise.resolve({ ok: false, problem: 'not in this test' }),
      getEditable: () => Promise.resolve(null),
      previewEdit: () => Promise.resolve({ ok: false, errors: {} }),
      saveEdit: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      remove: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      adopt: () => Promise.resolve({ ok: false as const, problem: 'cancelled' as const }),
      lookUpHostKey: () => Promise.resolve(null),
      trustHostKey: () => Promise.resolve(false),
      useDefaultKey: () => Promise.resolve({ ok: false as const, problem: 'cancelled' as const }),
    },
    sessions: {
      list: () => Promise.resolve({ ok: true, sessions: structuredClone(SESSIONS) }),
      create: () => Promise.resolve({ ok: true, sessions: [] }),
      rename: () => Promise.resolve({ ok: true as const, sessions: [] }),
    },
    settings: {
      getAppearance: () => Promise.resolve('dark'),
      setAppearance: () => Promise.resolve(),
      getUpdates: () => Promise.resolve({ enabled: true, available: null, download: { phase: 'idle' as const } }),
      setUpdateCheck: () => Promise.resolve(),
      openUpdate: () => Promise.resolve(),
      checkUpdates: () => Promise.resolve({ outcome: 'current' as const, available: null }),
      getAttention: () => Promise.resolve({ needs: true, done: false }),
      getSystemMeter: () => Promise.resolve(false),
      setSystemMeter: (on: boolean) => Promise.resolve(on),
      getSystemUsage: () => Promise.resolve(null),
      setAttention: () => Promise.resolve({ needs: true, done: false }),
    },
    bridge: {
      get: () => new Promise<never>(() => undefined),
      set: () => new Promise<never>(() => undefined),
      copy: () => Promise.resolve(),
      connect: () => Promise.resolve({ ok: false as const, problem: 'not-found' as const }),
      newToken: () => new Promise<never>(() => undefined),
    },
    ai: {
      get: () => new Promise<never>(() => undefined),
      setProvider: () => new Promise<never>(() => undefined),
      useClipboardKey: () => new Promise<never>(() => undefined),
      removeKey: () => new Promise<never>(() => undefined),
      setModel: () => new Promise<never>(() => undefined),
      findLocalModels: () => new Promise<never>(() => undefined),
      setLocal: () => new Promise<never>(() => undefined),
      setSpendLimit: () => new Promise<never>(() => undefined),
      prepareAway: () => new Promise<never>(() => undefined),
      sendAway: () => new Promise<never>(() => undefined),
      dropAway: () => Promise.resolve(),
    },
    local: {
      open: (...args: unknown[]) => {
        h.calls.push({ method: 'local.open', args });
        localCount += 1;
        return Promise.resolve(h.localOpenAnswer ?? { ok: true as const, termId: `T${String(localCount)}`, name: 'zsh' });
      },
      openOnHost: (...args: unknown[]) => {
        h.calls.push({ method: 'local.openOnHost', args });
        localCount += 1;
        return Promise.resolve(h.localOpenAnswer ?? { ok: true as const, termId: `T${String(localCount)}`, name: 'ssh' });
      },
      input: record('local.input'),
      resize: record('local.resize'),
      close: record('local.close'),
      onEvent: (handler) => {
        localHandlers.add(handler);
        return () => localHandlers.delete(handler);
      },
    },
    cloud: {
      setEnabled: () => Promise.resolve({ configProblem: null, choice: 'all', sort: 'own', hosts: [] }),
      status: () => Promise.resolve({ ok: false, problem: 'not-enabled' }),
      start: () => Promise.resolve({ ok: false, problem: 'not-enabled' }),
      stop: () => Promise.resolve({ ok: false, problem: 'not-enabled' }),
    },
    attach: {
      open: (...args: unknown[]) => {
        h.calls.push({ method: 'attach.open', args });
        return new Promise<AttachOpenResult>((resolve) => opens.push(resolve));
      },
      detach: record('attach.detach'),
      input: record('attach.input'),
      resize: record('attach.resize'),
      fitHere: record('attach.fitHere'),
      selectWindow: record('attach.selectWindow'),
      newWindow: record('attach.newWindow'),
      killWindow: record('attach.killWindow'),
      killSession: record('attach.killSession'),
      renameWindow: record('attach.renameWindow'),
      setJournal: record('attach.setJournal'),
      windowFolder: (...args: unknown[]) => {
        h.calls.push({ method: 'attach.windowFolder', args });
        return tabFolder();
      },
      pasteImage: (...args: unknown[]) => {
        h.calls.push({ method: 'attach.pasteImage', args });
        return Promise.resolve(structuredClone(pasteAnswer));
      },
      dropImage: (...args: unknown[]) => {
        h.calls.push({ method: 'attach.dropImage', args });
        return Promise.resolve(structuredClone(dropAnswers.shift() ?? pasteAnswer));
      },
      openLink: (...args: unknown[]) => {
        h.calls.push({ method: 'attach.openLink', args });
        return Promise.resolve('opened' as const);
      },
      onEvent: (handler) => {
        attachHandlers.add(handler);
        return () => attachHandlers.delete(handler);
      },
    },
  };
  (window as { belayterm?: BelaytermApi }).belayterm = api;
  return h;
}

beforeEach(async () => {
  terminals.length = 0;
  tabFolder = () => Promise.resolve(null);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  harness = install();
  await act(async () => {
    root.render(createElement(App));
    await Promise.resolve();
  });
  await harness.hostState({ id: 'web', state: 'connected', reason: null, failedHop: null });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: BelaytermApi }).belayterm;
});

const attachCalls = (): { method: string; args: unknown[] }[] =>
  harness.calls.filter((call) => call.method.startsWith('attach.') && call.method !== 'attach.resize');

function sessionRow(name: string): HTMLElement {
  const found = [...container.querySelectorAll<HTMLElement>('.bt-tree__session')].find(
    (element) => element.querySelector('.bt-tree__name')?.textContent === name,
  );
  if (found === undefined) throw new Error(`no session row ${name}`);
  return found;
}

async function pick(name: string): Promise<void> {
  await act(async () => {
    sessionRow(name).click();
    await Promise.resolve();
  });
}

/** Lets the terminal component wait for its font (none in jsdom) and mount xterm. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 80));
  });
}

async function openWork(): Promise<void> {
  await pick('work');
  await harness.resolveOpen({ ok: true, attachId: 'A1' });
  harness.attachEvent({ attachId: 'A1', kind: 'windows', windows: WINDOWS });
  await settle();
}

const tabNames = (): string[] =>
  [...container.querySelectorAll('[role="tab"] .bt-tab__name')].map((node) => node.textContent ?? '');
const selectedTab = (): string | null =>
  container.querySelector('[role="tab"][aria-selected="true"] .bt-tab__name')?.textContent ?? null;
const terminalText = (): string => container.querySelector('.bt-terminal')?.textContent ?? '';
const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

function click(element: Element | null | undefined): void {
  act(() => (element as HTMLElement | null | undefined)?.click());
}

function dialogButton(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll<HTMLButtonElement>('.bt-dialog__footer button')].find(
    (button) => button.textContent === label,
  );
}

describe('opening a session', () => {
  it('asks main to attach it, says it is opening, then shows tmux\'s windows as tabs', async () => {
    await pick('work');
    expect(attachCalls()).toEqual([{ method: 'attach.open', args: ['web', '$0'] }]);
    expect(terminalText()).toContain('Opening work on web');
    await harness.resolveOpen({ ok: true, attachId: 'A1' });
    harness.attachEvent({ attachId: 'A1', kind: 'windows', windows: WINDOWS });
    await settle();
    expect(tabNames()).toEqual(['sh', 'logs']);
    expect(selectedTab()).toBe('sh');
    expect(container.querySelector('.bt-session-header')?.textContent).toContain('work');
  });

  it('draws each tab\'s terminal at the size tmux has for its pane, and asks tmux for the space it has', async () => {
    await openWork();
    expect(terminals.map((terminal) => [terminal.cols, terminal.rows])).toEqual([
      [100, 30],
      [100, 14],
    ]);
    // The space is measured a moment after the terminal is shown (a resize settles first).
    await settle();
    expect(harness.calls.filter((call) => call.method === 'attach.resize')).toContainEqual({
      method: 'attach.resize',
      args: ['A1', 120, 40],
    });
  });

  it('keeps events that arrive before open answers, and applies them once it does', async () => {
    await pick('work');
    harness.attachEvent({ attachId: 'A1', kind: 'windows', windows: WINDOWS });
    harness.attachEvent({ attachId: 'A1', kind: 'reset', windowId: '@0', data: bytes('screen') });
    expect(tabNames()).toEqual([]);
    await harness.resolveOpen({ ok: true, attachId: 'A1' });
    await settle();
    expect(tabNames()).toEqual(['sh', 'logs']);
    expect(terminals[0]?.output.join('')).toBe('screen');
  });

  it('says why when it cannot open, and what became of the session', async () => {
    await pick('work');
    await harness.resolveOpen({ ok: false, problem: 'not-connected' });
    expect(terminalText()).toContain('web is not connected');
    expect(container.querySelector('[role="tab"]')).toBeNull();
  });

  it('says a session someone else ended has ended', async () => {
    await openWork();
    harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'session-ended' });
    expect(terminalText()).toContain('work has ended on web');
    expect(container.querySelector('[role="tab"]')).toBeNull();
  });

  it('says a dropped connection most likely left the session running', async () => {
    await openWork();
    harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'connection-lost' });
    expect(terminalText()).toMatch(/dropped.*most likely still running/);
  });

  it('leaves the first session running when another is picked: detach, never kill', async () => {
    await openWork();
    await pick('build');
    expect(attachCalls()).toEqual([
      { method: 'attach.open', args: ['web', '$0'] },
      { method: 'attach.detach', args: ['A1'] },
      { method: 'attach.open', args: ['web', '$1'] },
    ]);
  });

  it('detaches an open that answers after the user moved on, instead of showing it', async () => {
    await pick('work');
    await pick('build');
    await harness.resolveOpen({ ok: true, attachId: 'LATE' });
    expect(attachCalls()).toContainEqual({ method: 'attach.detach', args: ['LATE'] });
  });
});

describe('a session a bigger window shows too (RTM F-29)', () => {
  const big = WINDOWS.map((window) => ({ ...window, columns: 200, rows: 50 }));
  const note = (): Element | null => container.querySelector('.bt-terminal__note--size');

  async function openShared(windows: typeof WINDOWS): Promise<void> {
    await openWork();
    harness.attachEvent({ attachId: 'A1', kind: 'sizing', biggerElsewhere: true });
    harness.attachEvent({ attachId: 'A1', kind: 'windows', windows });
    await settle();
  }

  it('says why it is larger than the window and scrolls, instead of cutting the prompt off', async () => {
    await openShared(big);
    expect(note()?.textContent).toContain('also open in a bigger window');
    expect(container.querySelectorAll('.bt-xterm--scrolls')).toHaveLength(1);
  });

  it('fits it to this window only when asked, naming the attachment and nothing else', async () => {
    await openShared(big);
    expect(harness.calls.some((call) => call.method === 'attach.fitHere')).toBe(false);
    click(note()?.querySelector('button'));
    expect(harness.calls.filter((call) => call.method === 'attach.fitHere')).toEqual([{ method: 'attach.fitHere', args: ['A1'] }]);
  });

  it('says nothing when the session fits, or when no bigger window shows it', async () => {
    await openShared(WINDOWS);
    expect(note()).toBeNull();
    harness.attachEvent({ attachId: 'A1', kind: 'windows', windows: big });
    await settle();
    expect(note()).not.toBeNull();
    harness.attachEvent({ attachId: 'A1', kind: 'sizing', biggerElsewhere: false });
    await settle();
    expect(note()).toBeNull();
    expect(container.querySelector('.bt-xterm--scrolls')).toBeNull();
  });

  it('scrolls no further than it takes to show the cursor', () => {
    const view = { scrollLeft: 0, scrollTop: 0, clientWidth: 100, clientHeight: 100 };
    const cell = { width: 10, height: 20 };
    expect(scrollToCell(view, cell, 3, 2)).toEqual({ left: 0, top: 0 });
    expect(scrollToCell(view, cell, 15, 9)).toEqual({ left: 60, top: 100 });
    expect(scrollToCell({ ...view, scrollLeft: 60, scrollTop: 100 }, cell, 2, 1)).toEqual({ left: 20, top: 20 });
  });
});

describe('one machine in the config twice (regression: "No session attached" over an open session)', () => {
  function rowUnder(hostAlias: string, name: string): HTMLElement {
    const host = [...container.querySelectorAll<HTMLElement>('[role="treeitem"][aria-level="1"]')].find((element) =>
      element.textContent?.includes(hostAlias),
    );
    const found = [...(host?.querySelectorAll<HTMLElement>('.bt-tree__session') ?? [])].find(
      (element) => element.querySelector('.bt-tree__name')?.textContent === name,
    );
    if (found === undefined) throw new Error(`no ${name} under ${hostAlias}`);
    return found;
  }

  it('names the host the session was opened through, and selects only that row', async () => {
    await harness.hostState({ id: 'web-vpn', state: 'connected', reason: null, failedHop: null });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    await act(async () => {
      rowUnder('web-vpn', 'work').click();
      await Promise.resolve();
    });
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.open', args: ['web-vpn', '$0'] });
    await harness.resolveOpen({ ok: true, attachId: 'A1' });
    harness.attachEvent({ attachId: 'A1', kind: 'windows', windows: WINDOWS });
    await settle();
    // Before: the session was looked up by its tmux id alone, found under `web`, and the
    // header gave up — "No session attached" over a session that was open.
    expect(container.querySelector('.bt-session-header')?.textContent).toContain('web-vpn');
    expect(container.querySelector('.bt-session-header')?.textContent).not.toContain('No session attached');
    expect(rowUnder('web-vpn', 'work').getAttribute('aria-selected')).toBe('true');
    expect(rowUnder('web', 'work').getAttribute('aria-selected')).toBe('false');
  });
});

describe('a dropped connection (phase 7f: reconnect on wake)', () => {
  const opensOf = (): unknown[][] => attachCalls().filter((call) => call.method === 'attach.open').map((call) => call.args);

  async function dropAndReconnect(): Promise<void> {
    harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'connection-lost' });
    await harness.hostState({ id: 'web', state: 'offline', reason: 'reconnecting', failedHop: null });
  }

  async function backOnline(): Promise<void> {
    await harness.hostState({ id: 'web', state: 'connected', reason: null, failedHop: null });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  it('says it is reconnecting, by the session\'s name, while the host is away', async () => {
    await openWork();
    await dropAndReconnect();
    expect(terminalText()).toMatch(/dropped\. work is most likely still running there; belayterm is reconnecting/);
  });

  it('opens the same session again once the host is back, exactly once', async () => {
    await openWork();
    await dropAndReconnect();
    await backOnline();
    expect(opensOf()).toEqual([
      ['web', '$0'],
      ['web', '$0'],
    ]);
    // A later refresh of the list is not another drop: nothing more is opened.
    await backOnline();
    expect(opensOf()).toHaveLength(2);
  });

  it('does not loop when the reopen itself fails: it stays failed and says why', async () => {
    await openWork();
    await dropAndReconnect();
    await backOnline();
    await harness.resolveOpen({ ok: false, problem: 'not-connected' });
    await backOnline();
    expect(opensOf()).toHaveLength(2);
    expect(terminalText()).toContain('web is not connected');
  });

  it('does not reopen a session the user disconnected the host from', async () => {
    await openWork();
    await dropAndReconnect();
    await harness.hostState({ id: 'web', state: 'idle', reason: null, failedHop: null });
    expect(terminalText()).toContain('reconnect and pick it again');
    await backOnline();
    expect(opensOf()).toHaveLength(1);
  });

  it('does not reopen it when reconnecting gave up', async () => {
    await openWork();
    await dropAndReconnect();
    await harness.hostState({ id: 'web', state: 'offline', reason: 'timed-out', failedHop: null });
    await backOnline();
    expect(opensOf()).toHaveLength(1);
  });

  it('does not reopen a session that is gone when the host is back, and says it dropped', async () => {
    await openWork();
    await dropAndReconnect();
    const gone = SESSIONS.splice(0, 1);
    try {
      await backOnline();
    } finally {
      SESSIONS.unshift(...gone);
    }
    expect(opensOf()).toHaveLength(1);
    expect(terminalText()).toContain('dropped');
  });

  it('waits for the host to be seen away when the session ends before the host\'s state does', async () => {
    await openWork();
    harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'connection-lost' });
    await settle();
    // The host still reads connected here: reopening now would only fail on the dead connection.
    expect(opensOf()).toHaveLength(1);
    await harness.hostState({ id: 'web', state: 'connecting', reason: null, failedHop: null });
    await backOnline();
    expect(opensOf()).toHaveLength(2);
  });
});

describe('the terminals', () => {
  it('get their own bytes: a reset starts a tab over, output is appended', async () => {
    await openWork();
    harness.attachEvent({ attachId: 'A1', kind: 'reset', windowId: '@0', data: bytes('$ ') });
    harness.attachEvent({ attachId: 'A1', kind: 'output', windowId: '@0', data: bytes('ls\r\n') });
    harness.attachEvent({ attachId: 'A1', kind: 'output', windowId: '@1', data: bytes('tail') });
    expect(terminals[0]?.resets).toBe(1);
    expect(terminals[0]?.output.join('')).toBe('$ ls\r\n');
    expect(terminals[1]?.output.join('')).toBe('tail');
  });

  it('ignore events for any other attachment', async () => {
    await openWork();
    harness.attachEvent({ attachId: 'OTHER', kind: 'output', windowId: '@0', data: bytes('nope') });
    harness.attachEvent({ attachId: 'OTHER', kind: 'ended', reason: 'killed' });
    expect(terminals[0]?.output).toEqual([]);
    expect(tabNames()).toEqual(['sh', 'logs']);
  });

  it('send what is typed back, naming the window and never a pane', async () => {
    await openWork();
    act(() => terminals[0]?.type('ls\r'));
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.input', args: ['A1', '@0', 'ls\r'] });
  });

  it('say when a window is split, rather than pretend the pane is the window', async () => {
    await openWork();
    expect(container.querySelector('.bt-terminal__note')).toBeNull();
    click(container.querySelectorAll('[role="tab"]')[1]);
    harness.attachEvent({
      attachId: 'A1',
      kind: 'windows',
      windows: WINDOWS.map((window) => ({ ...window, active: window.id === '@1' })),
    });
    expect(container.querySelector('.bt-terminal__note')?.textContent).toContain('split into 2 panes');
  });
});

describe('pasting a picture (owner 2026-12-26)', () => {
  /** A paste event as Chromium sends one: what is on the clipboard, by kind and type. */
  function paste(target: Element, items: { kind: string; type: string }[], types: string[]): Event {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', { value: { items, types } });
    act(() => {
      target.dispatchEvent(event);
    });
    return event;
  }
  const screen = (): Element => document.querySelector('.bt-xterm[data-window="@0"]')!;
  const picture = [{ kind: 'file', type: 'image/png' }];

  it('saves a pasted picture on the server, then pastes its path where the user is typing', async () => {
    pasteAnswer = { ok: true, path: '/home/alice/.belayterm/pastes/paste-20261226-090507-0a1b2c3d.png' };
    await openWork();
    const event = paste(screen(), picture, ['Files']);
    expect(event.defaultPrevented).toBe(true);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(attachCalls().filter((call) => call.method === 'attach.pasteImage')).toEqual([{ method: 'attach.pasteImage', args: ['A1'] }]);
    expect(terminals[0]?.pasted).toEqual(['/home/alice/.belayterm/pastes/paste-20261226-090507-0a1b2c3d.png ']);
  });

  it('leaves a paste with text in it to the terminal, as before', async () => {
    await openWork();
    const event = paste(screen(), [...picture, { kind: 'string', type: 'text/plain' }], ['text/plain', 'Files']);
    expect(event.defaultPrevented).toBe(false);
    expect(attachCalls().some((call) => call.method === 'attach.pasteImage')).toBe(false);
  });

  it('says why when the picture could not be saved, and types nothing', async () => {
    pasteAnswer = { ok: false, problem: 'failed' };
    await openWork();
    paste(screen(), picture, ['Files']);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(document.querySelector('.bt-terminal__paste')?.textContent).toBe('The picture could not be saved on the server.');
    expect(terminals[0]?.pasted).toEqual([]);
  });
});

// RTM F-22g: a picture dragged from the desktop onto a session.
describe('dropping a picture onto a session', () => {
  /** A drag event as Chromium sends one, with the files it carries. */
  function drag(type: 'dragover' | 'drop', files: File[], types = ['Files']): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'dataTransfer', { value: { types, files, dropEffect: 'none' } });
    act(() => {
      screen().dispatchEvent(event);
    });
    return event;
  }
  const screen = (): Element => document.querySelector('.bt-xterm[data-window="@0"]')!;
  const png = (name: string, bytes = [0x89, 0x50, 0x4e, 0x47]): File => new File([new Uint8Array(bytes)], name, { type: 'image/png' });
  const settle = async (): Promise<void> => {
    await act(async () => {
      for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  it('takes a drag that carries files, so the drop lands here and not in the window', async () => {
    await openWork();
    expect(drag('dragover', [png('a.png')]).defaultPrevented).toBe(true);
  });

  it('leaves dragged text alone, as before', async () => {
    await openWork();
    expect(drag('dragover', [], ['text/plain']).defaultPrevented).toBe(false);
    expect(drag('drop', [], ['text/plain']).defaultPrevented).toBe(false);
    expect(attachCalls().some((call) => call.method === 'attach.dropImage')).toBe(false);
  });

  it('sends the dropped picture\'s bytes and nothing else, then pastes its path', async () => {
    pasteAnswer = { ok: true, path: '/home/alice/.belayterm/pastes/paste-20261229-101010-0a1b2c3d.png' };
    await openWork();
    expect(drag('drop', [png('/Users/alice/Desktop/secret-name.png', [0x89, 0x50, 0x4e, 0x47, 7])]).defaultPrevented).toBe(true);
    await settle();
    const calls = attachCalls().filter((call) => call.method === 'attach.dropImage');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.args[0]).toBe('A1');
    expect(calls[0]?.args[1]).toBeInstanceOf(Uint8Array);
    expect([...(calls[0]?.args[1] as Uint8Array)]).toEqual([0x89, 0x50, 0x4e, 0x47, 7]);
    expect(calls[0]?.args).toHaveLength(2);
    expect(terminals[0]?.pasted).toEqual(['/home/alice/.belayterm/pastes/paste-20261229-101010-0a1b2c3d.png ']);
  });

  it('pastes several dropped pictures\' paths in the order they were dropped', async () => {
    dropAnswers.push(
      { ok: true, path: '/home/alice/.belayterm/pastes/paste-20261229-101010-00000001.png' },
      { ok: true, path: '/home/alice/.belayterm/pastes/paste-20261229-101010-00000002.png' },
    );
    await openWork();
    drag('drop', [png('one.png'), png('two.png')]);
    await settle();
    expect(terminals[0]?.pasted).toEqual([
      '/home/alice/.belayterm/pastes/paste-20261229-101010-00000001.png ',
      '/home/alice/.belayterm/pastes/paste-20261229-101010-00000002.png ',
    ]);
  });

  it('says why when a dropped file is not a picture, and sends and types nothing', async () => {
    await openWork();
    drag('drop', [new File(['#!/bin/sh'], 'run.sh', { type: 'text/x-sh' })]);
    await settle();
    expect(document.querySelector('.bt-terminal__paste')?.textContent).toBe('Only pictures (PNG or JPEG) can be dropped into a session.');
    expect(attachCalls().some((call) => call.method === 'attach.dropImage')).toBe(false);
    expect(terminals[0]?.pasted).toEqual([]);
  });

  it('says what main said when it turned the picture down, and types nothing', async () => {
    dropAnswers.push({ ok: false, problem: 'not-image' });
    await openWork();
    drag('drop', [png('fake.png')]);
    await settle();
    expect(document.querySelector('.bt-terminal__paste')?.textContent).toBe(
      'That file is not a picture belayterm can send (PNG or JPEG, up to 16,384 pixels a side).',
    );
    expect(terminals[0]?.pasted).toEqual([]);
  });
});

describe('checking a text paste first (owner 2026-12-26)', () => {
  /** A text paste as Chromium sends one. */
  function pasteText(text: string): Event {
    const event = new Event('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'clipboardData', {
      value: { items: [{ kind: 'string', type: 'text/plain' }], types: ['text/plain'], getData: (type: string) => (type === 'text/plain' ? text : '') },
    });
    act(() => {
      document.querySelector('.bt-xterm[data-window="@0"]')!.dispatchEvent(event);
    });
    return event;
  }
  const box = (): HTMLTextAreaElement | null => document.querySelector('.bt-pastecheck__text');
  const note = (): string | null | undefined => document.querySelector('.bt-terminal__paste')?.textContent;
  function key(name: string, extra: KeyboardEventInit = {}): void {
    act(() => {
      box()!.dispatchEvent(new KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true, ...extra }));
    });
  }
  function edit(value: string): void {
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(box(), value);
      box()!.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  afterEach(() => window.localStorage.clear());
  /** Settings → Pasting, as the user would choose it. */
  function choose(check: string): void {
    act(() => document.querySelector<HTMLButtonElement>('.bt-settings-button')!.click());
    const radio = document.querySelector<HTMLInputElement>(`input[name="bt-paste-check"][value="${check}"]`)!;
    act(() => radio.click());
    act(() => [...document.querySelectorAll<HTMLButtonElement>('.bt-dialog button')].find((button) => button.textContent === 'Done')!.click());
    expect(window.localStorage.getItem('belayterm.pasteCheck')).toBe(check);
  }

  it('holds the paste in a box showing exactly what it is, and sends nothing yet', async () => {
    await openWork();
    const event = pasteText('sudo systemctl restart web');
    expect(event.defaultPrevented).toBe(true);
    expect(box()?.value).toBe('sudo systemctl restart web');
    expect(document.querySelector('.bt-pastecheck__title')?.textContent).toBe('Paste 26 characters?');
    expect(terminals[0]?.pasted).toEqual([]);
  });

  it('pastes the edited text on Enter, then says how much, never what', async () => {
    await openWork();
    pasteText('hunter2-typo');
    edit('hunter2');
    key('Enter');
    expect(terminals[0]?.pasted).toEqual(['hunter2']);
    expect(box()).toBeNull();
    expect(note()).toBe('Pasted 7 characters');
  });

  it('keeps Shift+Enter for a new line in the text', async () => {
    await openWork();
    pasteText('echo one');
    key('Enter', { shiftKey: true });
    expect(box()).not.toBeNull();
    expect(terminals[0]?.pasted).toEqual([]);
  });

  it('sends nothing on Esc', async () => {
    await openWork();
    pasteText('rm -rf build');
    key('Escape');
    expect(box()).toBeNull();
    expect(terminals[0]?.pasted).toEqual([]);
    expect(note()).toBe('Paste cancelled');
  });

  it('warns when the paste ends with a new line, which a shell runs at once', async () => {
    await openWork();
    pasteText('make deploy\n');
    expect(document.querySelector('.bt-pastecheck__warn')?.textContent).toContain('runs it as soon as');
    expect(document.querySelector('.bt-pastecheck__title')?.textContent).toBe('Paste 12 characters?');
  });

  describe('a secret on its way to an AI agent (RTM F-93)', () => {
    const work = SESSIONS[0]!;
    const before = work.windowStatuses;
    const buttons = (): HTMLButtonElement[] => [...document.querySelectorAll<HTMLButtonElement>('.bt-pastecheck button')];
    const title = (): string | null | undefined => document.querySelector('.bt-pastecheck__title')?.textContent;
    afterEach(() => {
      work.windowStatuses = before;
    });

    it('stops first, hides the text, and Enter does not send it; Paste anyway does', async () => {
      work.windowStatuses = [{ windowId: '@0', status: null, agent: true }];
      await openWork();
      pasteText('DB_PASSWORD=hunter2');
      expect(title()).toBe('This looks like it holds a password or key');
      expect(box()?.dataset.hidden).toBe('true');
      expect(document.activeElement?.textContent).toBe('Cancel');
      key('Enter');
      expect(box()).not.toBeNull();
      expect(terminals[0]?.pasted).toEqual([]);
      act(() => buttons().find((button) => button.textContent === 'Paste anyway')!.click());
      expect(terminals[0]?.pasted).toEqual(['DB_PASSWORD=hunter2']);
    });

    it('asks even with "Paste straight away", and stops asking once the secret is edited out', async () => {
      work.windowStatuses = [{ windowId: '@0', status: null, agent: true }];
      await openWork();
      choose('never');
      expect(pasteText('DB_PASSWORD=hunter2').defaultPrevented).toBe(true);
      edit('use DB_PASSWORD from .env');
      expect(title()).toBe('Paste 25 characters?');
      key('Enter');
      expect(terminals[0]?.pasted).toEqual(['use DB_PASSWORD from .env']);
    });

    it('hides a secret that shows up while the box is open, unless the user chose to see it', async () => {
      work.windowStatuses = [{ windowId: '@0', status: null, agent: true }];
      await openWork();
      pasteText('see .env');
      expect(box()?.dataset.hidden).toBe('false');
      edit('DB_PASSWORD=hunter2');
      expect(box()?.dataset.hidden).toBe('true');
      act(() => document.querySelector<HTMLInputElement>('.bt-pastecheck__hide input')!.click());
      expect(box()?.dataset.hidden).toBe('false');
    });

    it('leaves an ordinary terminal as it was: that is where a password belongs', async () => {
      work.windowStatuses = [{ windowId: '@0', status: 'idle-shell' }, { windowId: '@1', status: null, agent: true }];
      await openWork();
      pasteText('DB_PASSWORD=hunter2');
      expect(title()).toBe('Paste 19 characters?');
    });
  });

  it('with "Paste straight away", leaves it to the terminal and still says it pasted', async () => {
    await openWork();
    choose('never');
    const event = pasteText('secret');
    expect(event.defaultPrevented).toBe(false);
    expect(box()).toBeNull();
    expect(note()).toBe('Pasted 6 characters');
  });

  it('with "only more than one line", checks only those', async () => {
    await openWork();
    choose('multi-line');
    expect(pasteText('one line').defaultPrevented).toBe(false);
    expect(box()).toBeNull();
    expect(pasteText('line one\nline two').defaultPrevented).toBe(true);
    expect(document.querySelector('.bt-pastecheck__title')?.textContent).toBe('Paste 2 lines?');
  });
});

describe('the terminal panel: shells on this computer (owner 2026-12-26)', () => {
  afterEach(() => {
    window.localStorage.removeItem('belayterm.terminalPanel');
    window.localStorage.removeItem('belayterm.terminalPanelHeight');
  });
  const localCalls = (): { method: string; args: unknown[] }[] => harness.calls.filter((call) => call.method.startsWith('local.'));
  const panel = (): HTMLElement | null => container.querySelector<HTMLElement>('.bt-local');
  const localTabs = (): string[] => [...container.querySelectorAll('.bt-local__tab-name')].map((node) => node.textContent ?? '');
  /** The xterm inside the panel: its element is in the panel, and the fake records every one made. */
  const localTerminal = (index = 0): FakeTerminalShape => terminals.filter((each) => !each.disposed)[index]!;
  async function showPanel(): Promise<void> {
    harness.menu('menu:toggleTerminalPanel');
    await settle();
    // The terminal measures its space a moment after it appears.
    await settle();
  }

  it('is hidden at first; View → Terminal Panel shows it and starts one shell, for a size only', async () => {
    expect(panel()).toBeNull();
    await showPanel();
    expect(panel()?.hidden).toBe(false);
    expect(localCalls()[0]).toEqual({ method: 'local.open', args: [80, 24] });
    expect(localTabs()).toEqual(['zsh']);
    // It measured its space and gave the shell that size.
    expect(localCalls()).toContainEqual({ method: 'local.resize', args: ['T1', 120, 40] });
  });

  it('is also behind the sidebar\'s Terminal button, which says whether it is shown', async () => {
    const button = container.querySelector<HTMLButtonElement>('.bt-terminal-panel-button')!;
    expect(button.getAttribute('aria-pressed')).toBe('false');
    act(() => button.click());
    await settle();
    expect(panel()?.hidden).toBe(false);
    expect(button.getAttribute('aria-pressed')).toBe('true');
  });

  it('sends what is typed to that shell, and shows what it prints', async () => {
    await showPanel();
    act(() => localTerminal().type('ls\r'));
    expect(localCalls()).toContainEqual({ method: 'local.input', args: ['T1', 'ls\r'] });
    expect(harness.calls.some((call) => call.method === 'attach.input')).toBe(false);
    harness.localEvent({ termId: 'T1', kind: 'output', data: new TextEncoder().encode('file.txt\r\n') });
    expect(localTerminal().output.join('')).toContain('file.txt');
  });

  it('opens more with +, and × ends that shell and closes its tab', async () => {
    await showPanel();
    act(() => container.querySelector<HTMLButtonElement>('.bt-local__new')!.click());
    await settle();
    expect(localTabs()).toEqual(['zsh', 'zsh 2']);
    expect(container.querySelector('.bt-local__tab[data-active="true"] .bt-local__tab-name')?.textContent).toBe('zsh 2');
    act(() => container.querySelector<HTMLButtonElement>('[aria-label="Close zsh 2"]')!.click());
    await settle();
    expect(localCalls()).toContainEqual({ method: 'local.close', args: ['T2'] });
    expect(localTabs()).toEqual(['zsh']);
  });

  it('closes a tab whose shell exited (exit, Ctrl+D)', async () => {
    await showPanel();
    harness.localEvent({ termId: 'T1', kind: 'exit', code: 0 });
    await settle();
    expect(localTabs()).toEqual([]);
    expect(panel()?.textContent).toContain('No terminal open. Press + for a new one.');
    // Not started again behind the user's back.
    expect(localCalls().filter((call) => call.method === 'local.open')).toHaveLength(1);
  });

  it('hides without ending anything, and comes back as it was', async () => {
    await showPanel();
    harness.localEvent({ termId: 'T1', kind: 'output', data: new TextEncoder().encode('still here') });
    act(() => container.querySelector<HTMLButtonElement>('.bt-local__hide')!.click());
    await settle();
    expect(panel()?.hidden).toBe(true);
    expect(localCalls().some((call) => call.method === 'local.close')).toBe(false);
    expect(localTerminal().disposed).toBe(false);
    await showPanel();
    expect(panel()?.hidden).toBe(false);
    expect(localTerminal().output.join('')).toContain('still here');
    expect(localCalls().filter((call) => call.method === 'local.open')).toHaveLength(1);
  });

  it('says why when there can be no terminal on this computer', async () => {
    harness.localOpenAnswer = { ok: false, problem: 'unavailable' };
    await showPanel();
    expect(panel()?.textContent).toContain('The terminal panel cannot run on this computer');
    expect(localTabs()).toEqual([]);
  });

  it('remembers whether it was shown, and its height', async () => {
    await showPanel();
    expect(window.localStorage.getItem('belayterm.terminalPanel')).toBe('open');
    const resizer = container.querySelector<HTMLElement>('.bt-local__resizer')!;
    act(() => {
      resizer.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true }));
    });
    expect(window.localStorage.getItem('belayterm.terminalPanelHeight')).toBe('264');
    expect(panel()?.style.height).toBe('264px');
  });
});

describe('the terminal panel follows the host (owner 2026-12-27)', () => {
  afterEach(() => {
    window.localStorage.removeItem('belayterm.terminalPanel');
  });
  const opens = (): { method: string; args: unknown[] }[] =>
    harness.calls.filter((call) => call.method === 'local.open' || call.method === 'local.openOnHost');
  const shownTabs = (): string[] => [...container.querySelectorAll('.bt-local__tab-name')].map((node) => node.textContent ?? '');
  const activeTab = (): string | null => container.querySelector('.bt-local__tab[data-active="true"] .bt-local__tab-name')?.textContent ?? null;
  const button = (label: string): HTMLButtonElement | null => container.querySelector<HTMLButtonElement>(`.bt-local button[aria-label="${label}"]`);
  async function showPanel(): Promise<void> {
    harness.menu('menu:toggleTerminalPanel');
    await settle();
    await settle();
  }
  /** Opens `work` through the second host, as a user moving down the host list would. */
  async function openOnVpn(): Promise<void> {
    await harness.hostState({ id: 'web-vpn', state: 'connected', reason: null, failedHop: null });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    const host = [...container.querySelectorAll<HTMLElement>('[role="treeitem"][aria-level="1"]')].find((element) =>
      element.textContent?.includes('web-vpn'),
    );
    const row = [...(host?.querySelectorAll<HTMLElement>('.bt-tree__session') ?? [])].find(
      (element) => element.querySelector('.bt-tree__name')?.textContent === 'work',
    );
    if (row === undefined) throw new Error('no work under web-vpn');
    await act(async () => {
      row.click();
      await Promise.resolve();
    });
    await harness.resolveOpen({ ok: true, attachId: 'A2' });
    harness.attachEvent({ attachId: 'A2', kind: 'windows', windows: WINDOWS });
    await settle();
  }

  it('opens its first terminal on the host whose session is open, named after that host', async () => {
    await openWork();
    await showPanel();
    expect(opens()).toEqual([{ method: 'local.openOnHost', args: ['web', 80, 24] }]);
    expect(shownTabs()).toEqual(['web']);
    expect(container.querySelector('.bt-local__tab')?.getAttribute('data-where')).toBe('host');
    expect(container.querySelector('.bt-local__tab .bt-local__dot')).not.toBeNull();
    // Typing goes to that shell, by its id like any other.
    act(() => terminals.filter((each) => !each.disposed).at(-1)!.type('uptime\r'));
    expect(harness.calls).toContainEqual({ method: 'local.input', args: ['T1', 'uptime\r'] });
  });

  it('offers a new terminal on the host or on this computer, and shows both side by side', async () => {
    await openWork();
    await showPanel();
    expect(button('New terminal on web')?.textContent).toBe('+ web');
    act(() => button('New terminal on this computer')!.click());
    await settle();
    expect(opens().at(-1)).toEqual({ method: 'local.open', args: [80, 24] });
    expect(shownTabs()).toEqual(['web', 'zsh']);
    act(() => button('New terminal on web')!.click());
    await settle();
    expect(opens().at(-1)).toEqual({ method: 'local.openOnHost', args: ['web', 80, 24] });
    expect(shownTabs()).toEqual(['web', 'zsh', 'web 2']);
  });

  it('shows the other host\'s terminals when the user moves there, opening nothing, and keeps the first host\'s', async () => {
    await openWork();
    await showPanel();
    act(() => button('New terminal on this computer')!.click());
    await settle();
    act(() => container.querySelector<HTMLButtonElement>('.bt-local__tab-name')!.click());
    expect(activeTab()).toBe('web');
    const before = opens().length;

    await openOnVpn();
    // Moving opened no connection and no shell.
    expect(opens()).toHaveLength(before);
    expect(shownTabs()).toEqual(['zsh']);
    expect(activeTab()).toBe('zsh');
    expect(button('New terminal on web-vpn')?.textContent).toBe('+ web-vpn');
    act(() => button('New terminal on web-vpn')!.click());
    await settle();
    expect(opens().at(-1)).toEqual({ method: 'local.openOnHost', args: ['web-vpn', 80, 24] });
    expect(shownTabs()).toEqual(['zsh', 'web-vpn']);

    // Back on web: its terminal is still there, running, and shown as the user left it.
    await pick('build');
    await harness.resolveOpen({ ok: true, attachId: 'A3' });
    await settle();
    expect(shownTabs()).toEqual(['web', 'zsh']);
    expect(activeTab()).toBe('web');
    expect(harness.calls.some((call) => call.method === 'local.close')).toBe(false);
  });

  it('closes a host terminal whose shell ended, as when the host disconnects', async () => {
    await openWork();
    await showPanel();
    harness.localEvent({ termId: 'T1', kind: 'exit', code: null });
    await settle();
    expect(shownTabs()).toEqual([]);
    expect(container.querySelector('.bt-local')?.textContent).toContain('No terminal open. Press + web for one on that host.');
    expect(opens()).toHaveLength(1);
  });

  it('says why when the host would not open a terminal', async () => {
    await openWork();
    harness.localOpenAnswer = { ok: false, problem: 'connection-lost' };
    await showPanel();
    expect(container.querySelector('.bt-local')?.textContent).toContain('The host would not open a terminal');
  });
});

describe('links in a session open in the browser (owner 2026-12-26)', () => {
  function linksOn(line: number): FakeLink[] {
    let found: FakeLink[] | undefined;
    terminals[0]!.linkProviders[0]!.provideLinks(line, (links) => (found = links));
    return found ?? [];
  }
  const click = (link: FakeLink, init: MouseEventInit = {}): void =>
    act(() => link.activate(new MouseEvent('click', init), link.text));
  const opened = (): unknown[][] => attachCalls().filter((call) => call.method === 'attach.openLink').map((call) => call.args);

  it('underlines a link where it is on the line, without the full stop after it', async () => {
    await openWork();
    terminals[0]!.cols = 80;
    terminals[0]!.screen = ['Open http://localhost:3000/login. Then wait'];
    const [link] = linksOn(1);
    expect(link?.text).toBe('http://localhost:3000/login');
    expect(link?.range).toEqual({ start: { x: 6, y: 1 }, end: { x: 32, y: 1 } });
  });

  it('finds a link the terminal wrapped onto the next row, from either row', async () => {
    await openWork();
    terminals[0]!.cols = 23;
    terminals[0]!.screen = ['go https://example.com/\u0000', 'a/b now'];
    expect(linksOn(1).map((link) => link.text)).toEqual(['https://example.com/a/b']);
    expect(linksOn(2)[0]?.range).toEqual({ start: { x: 4, y: 1 }, end: { x: 3, y: 2 } });
  });

  it('opens it through main only with Ctrl held (⌘ on a Mac); a plain click just says how', async () => {
    await openWork();
    terminals[0]!.cols = 80;
    terminals[0]!.screen = ['see https://example.com/docs'];
    const [link] = linksOn(1);
    click(link!);
    expect(opened()).toEqual([]);
    expect(document.querySelector('.bt-terminal__paste')?.textContent).toBe('Ctrl-click a link to open it in your browser');
    click(link!, { ctrlKey: true });
    expect(opened()).toEqual([['A1', 'https://example.com/docs']]);
  });

  it('treats an OSC 8 hyperlink the same way, and offers no other kind of link', async () => {
    await openWork();
    const handler = terminals[0]!.options['linkHandler'] as { allowNonHttpProtocols: boolean; activate(event: MouseEvent, uri: string): void };
    expect(handler.allowNonHttpProtocols).toBe(false);
    act(() => handler.activate(new MouseEvent('click', { ctrlKey: true }), 'https://example.com/x'));
    expect(opened()).toEqual([['A1', 'https://example.com/x']]);
  });

  it('sees no link in text that is not one', async () => {
    await openWork();
    terminals[0]!.cols = 80;
    terminals[0]!.screen = ['file:///etc/passwd and https:// and ftp://example.com'];
    expect(linksOn(1)).toEqual([]);
  });
});

describe('tabs', () => {
  it('switch by asking tmux, which is shared with every client on the session', async () => {
    await openWork();
    click(container.querySelectorAll('[role="tab"]')[1]);
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.selectWindow', args: ['A1', '@1'] });
    expect(selectedTab()).toBe('logs');
  });

  it("show each window's agent hint from main's listing, and none for a window it has not listed", async () => {
    const work = SESSIONS[0]!;
    work.windowStatuses = [{ windowId: '@1', status: 'awaiting-you' }];
    try {
      // Opening asks for the sessions again, which is when the hint arrives.
      await openWork();
      const [sh, logs] = [...container.querySelectorAll('[role="tab"]')];
      expect(logs?.querySelector('.bt-status')?.getAttribute('data-status')).toBe('awaiting-you');
      // In words for a screen reader, though only the glyph shows in a tab.
      expect(logs?.textContent).toContain('awaiting you');
      expect(sh?.querySelector('.bt-status')).toBeNull();
    } finally {
      work.windowStatuses = [];
    }
  });

  it('follow tmux when its current window changes', async () => {
    await openWork();
    harness.attachEvent({
      attachId: 'A1',
      kind: 'windows',
      windows: WINDOWS.map((window) => ({ ...window, active: window.id === '@1' })),
    });
    expect(selectedTab()).toBe('logs');
  });

  it('+ asks tmux for a new window', async () => {
    await openWork();
    click(container.querySelector('.bt-tabstrip__new'));
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.newWindow', args: ['A1'] });
  });

  it('closing one asks, and Detach — the default — hides it here and ends nothing', async () => {
    await openWork();
    click(container.querySelector('[aria-label="Close logs"]'));
    expect(document.querySelector('input[value="detach"]')).toHaveProperty('checked', true);
    click(dialogButton('Detach'));
    expect(tabNames()).toEqual(['sh']);
    expect(attachCalls().some((call) => call.method === 'attach.killWindow')).toBe(false);
  });

  it('closing one with Kill is the only way a window is ended', async () => {
    await openWork();
    click(container.querySelector('[aria-label="Close logs"]'));
    click(document.querySelector('input[value="kill"]'));
    click(dialogButton('Kill window'));
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.killWindow', args: ['A1', '@1'] });
  });
});

describe('renaming a tab', () => {
  const field = (): HTMLInputElement | null => container.querySelector('.bt-tab__rename');
  const tab = (name: string): HTMLElement | undefined =>
    [...container.querySelectorAll<HTMLElement>('[role="tab"]')].find((node) => node.textContent?.includes(name));

  function typeInto(input: HTMLInputElement | null, value: string): void {
    act(() => {
      // React tracks the value through the prototype's setter; assigning `input.value` directly
      // would be swallowed as "no change".
      const descriptor = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      if (input !== null) descriptor?.set?.call(input, value);
      input?.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  function press(target: Element | null | undefined, key: string): void {
    act(() => {
      target?.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
    });
  }
  function doubleClick(target: Element | undefined): void {
    act(() => {
      target?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
  }
  const renames = (): unknown[][] => attachCalls().filter((call) => call.method === 'attach.renameWindow').map((call) => call.args);

  it('double-click opens a field with the name, and Enter asks tmux to rename that window', async () => {
    await openWork();
    doubleClick(tab('logs'));
    expect(field()?.value).toBe('logs');
    typeInto(field(), '  api server  ');
    press(field(), 'Enter');
    expect(renames()).toEqual([['A1', '@1', 'api server']]);
    expect(field()).toBeNull();
    // The tab shows what tmux has; it changes when tmux reports the rename.
    expect(tabNames()).toEqual(['sh', 'logs']);
    harness.attachEvent({ attachId: 'A1', kind: 'windows', windows: WINDOWS.map((w) => (w.id === '@1' ? { ...w, name: 'api server' } : w)) });
    expect(tabNames()).toEqual(['sh', 'api server']);
  });

  it('F2 on the focused tab does the same, for the keyboard', async () => {
    await openWork();
    press(tab('sh'), 'F2');
    expect(field()?.value).toBe('sh');
    typeInto(field(), 'editor');
    press(field(), 'Enter');
    expect(renames()).toEqual([['A1', '@0', 'editor']]);
  });

  it('Escape, an empty name or the same name sends nothing', async () => {
    await openWork();
    doubleClick(tab('logs'));
    typeInto(field(), 'changed');
    press(field(), 'Escape');
    doubleClick(tab('logs'));
    typeInto(field(), '   ');
    press(field(), 'Enter');
    doubleClick(tab('logs'));
    press(field(), 'Enter');
    expect(renames()).toEqual([]);
    expect(tabNames()).toEqual(['sh', 'logs']);
  });

  it('refuses a name tmux could read as more than a name, and says what is allowed', async () => {
    await openWork();
    doubleClick(tab('logs'));
    typeInto(field(), "x' ; kill-server");
    press(field(), 'Enter');
    expect(renames()).toEqual([]);
    expect(field()?.getAttribute('aria-invalid')).toBe('true');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain('letters, digits, spaces');
  });

  it('typing Backspace or Delete in the field edits the name — it does not ask to close the tab', async () => {
    await openWork();
    doubleClick(tab('logs'));
    press(field(), 'Backspace');
    press(field(), 'Delete');
    press(field(), 'ArrowLeft');
    expect(document.querySelector('.bt-dialog__footer')).toBeNull();
    expect(field()).not.toBeNull();
  });
});

describe('the session header', () => {
  it('Detach stops listening, and the session is said to be still running', async () => {
    await openWork();
    const detach = [...container.querySelectorAll('.bt-session-header button')].find((b) => b.textContent === 'Detach');
    click(detach);
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.detach', args: ['A1'] });
    harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'detached' });
    expect(terminalText()).toContain('It is still running on web');
  });

  it('Kill… asks first, naming every window, and only then ends the session', async () => {
    await openWork();
    const kill = [...container.querySelectorAll('.bt-session-header button')].find((b) => b.textContent === 'Kill…');
    click(kill);
    expect(attachCalls().some((call) => call.method === 'attach.killSession')).toBe(false);
    expect(document.querySelector('.bt-dialog')?.textContent).toContain('2 windows');
    click(dialogButton('Kill session'));
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.killSession', args: ['A1'] });
  });

  describe('the journal switch (phase 7c)', () => {
    const journalButton = (): HTMLButtonElement | null =>
      container.querySelector<HTMLButtonElement>('.bt-session-header__journal');

    it('is not shown until tmux has said what the journal is', async () => {
      await openWork();
      expect(journalButton()).toBeNull();
    });

    it('says off, and where a journal would go, and asks main to turn it on', async () => {
      await openWork();
      harness.attachEvent({ attachId: 'A1', kind: 'journal', journal: { on: false, recording: 0, panes: 3 } });
      expect(journalButton()?.textContent).toBe('Journal off');
      expect(journalButton()?.getAttribute('aria-pressed')).toBe('false');
      expect(journalButton()?.title).toContain('on web, in each window\'s folder under .belayterm/journal');
      click(journalButton());
      expect(attachCalls().at(-1)).toEqual({ method: 'attach.setJournal', args: ['A1', true] });
    });

    it('says on only when tmux says so — clicking does not claim it', async () => {
      await openWork();
      harness.attachEvent({ attachId: 'A1', kind: 'journal', journal: { on: false, recording: 0, panes: 3 } });
      click(journalButton());
      expect(journalButton()?.textContent).toBe('Journal off');
      harness.attachEvent({ attachId: 'A1', kind: 'journal', journal: { on: true, recording: 3, panes: 3 } });
      expect(journalButton()?.textContent).toBe('Journal on');
      expect(journalButton()?.getAttribute('aria-pressed')).toBe('true');
      click(journalButton());
      expect(attachCalls().at(-1)).toEqual({ method: 'attach.setJournal', args: ['A1', false] });
    });

    it('says how many panes are writing when not all are, and why that can be', async () => {
      await openWork();
      harness.attachEvent({ attachId: 'A1', kind: 'journal', journal: { on: true, recording: 2, panes: 3 } });
      expect(journalButton()?.textContent).toBe('Journal on · 2 of 3');
      expect(journalButton()?.title).toContain('1 of 3 panes are not writing');
      expect(journalButton()?.title).toContain('128 MiB');
    });

    it('goes when the session ends', async () => {
      await openWork();
      harness.attachEvent({ attachId: 'A1', kind: 'journal', journal: { on: true, recording: 1, panes: 1 } });
      harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'connection-lost' });
      expect(journalButton()).toBeNull();
    });
  });
});

describe('closing the belayterm window with a session open', () => {
  it('asks, and Detach leaves the session running and lets the window close', async () => {
    await openWork();
    harness.menu('menu:closeRequest');
    click(dialogButton('Detach'));
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.detach', args: ['A1'] });
    expect(harness.calls.filter((call) => call.method === 'window.resolveClose')).toEqual([
      { method: 'window.resolveClose', args: ['detach'] },
    ]);
  });

  it('Cancel keeps both the window and the attachment', async () => {
    await openWork();
    harness.menu('menu:closeRequest');
    click(dialogButton('Cancel'));
    expect(attachCalls().some((call) => call.method === 'attach.detach')).toBe(false);
    expect(harness.calls.filter((call) => call.method === 'window.resolveClose')).toEqual([
      { method: 'window.resolveClose', args: ['cancel'] },
    ]);
  });
});

// 0.1.8: the Session menu acts on what is open, and main is told which items apply.
describe('the Session menu', () => {
  const menuStates = (): unknown[] =>
    harness.calls.filter((call) => call.method === 'window.setSessionMenu').map((call) => call.args[0]);

  it('tells main nothing applies before a session is open, and what applies once one is', async () => {
    expect(menuStates().at(-1)).toEqual({ open: false, hasWindow: false, canReopen: false });
    await openWork();
    expect(menuStates().at(-1)).toEqual({ open: true, hasWindow: true, canReopen: false });
  });

  it('New Window asks tmux for one, like +', async () => {
    await openWork();
    harness.menu('menu:newWindow');
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.newWindow', args: ['A1'] });
  });

  it('Rename Session… opens the name field in the header', async () => {
    await openWork();
    harness.menu('menu:renameSession');
    await settle();
    expect(container.querySelector('.bt-session-rename__input')).not.toBeNull();
  });

  it('Kill Window… asks first, opened on Kill, and ends only the shown window', async () => {
    await openWork();
    harness.menu('menu:killWindow');
    expect(attachCalls().some((call) => call.method === 'attach.killWindow')).toBe(false);
    expect(document.querySelector('input[value="kill"]')).toHaveProperty('checked', true);
    click(dialogButton('Kill window'));
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.killWindow', args: ['A1', '@0'] });
  });

  it('Detach detaches, and Attach then reopens the same session', async () => {
    await openWork();
    harness.menu('menu:detach');
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.detach', args: ['A1'] });
    harness.attachEvent({ attachId: 'A1', kind: 'ended', reason: 'detached' });
    await settle();
    expect(menuStates().at(-1)).toEqual({ open: false, hasWindow: false, canReopen: true });
    harness.menu('menu:attach');
    await settle();
    expect(attachCalls().filter((call) => call.method === 'attach.open')).toHaveLength(2);
  });

  it('does nothing for a command that does not apply: no session open', () => {
    const before = attachCalls().length;
    for (const command of ['menu:attach', 'menu:detach', 'menu:newWindow', 'menu:killWindow', 'menu:detachAll'] as const) {
      harness.menu(command);
    }
    expect(attachCalls().length).toBe(before);
    expect(document.querySelector('.bt-dialog')).toBeNull();
  });
});

describe('an agent that was just started (RTM F-70)', () => {
  // Symptom (Windows CI, 2026-12-30): the agent was on screen under "No session attached".
  it('is opened once its session is in the list, so the header names it from the start', async () => {
    const api = (window as { belayterm?: BelaytermApi }).belayterm;
    if (api === undefined) throw new Error('no api');
    api.tasks.prepare = () => Promise.resolve({ ok: true, plan: { id: 'p', title: 'Add VAT', branch: 'off', commands: ['claude'] } });
    api.tasks.start = () =>
      Promise.resolve({
        ok: true,
        task: {
          id: 't', title: 'Add VAT', hostId: 'web', agent: 'claude-code', folder: '~', branch: null,
          sessionName: 'add-vat', sessionId: '$5', sessionCreatedAt: 9, windowId: '@9', startedAt: 1,
        },
      });
    const listings: (() => void)[] = [];
    const listed = [...SESSIONS, { ...SESSIONS[0]!, id: '$5', name: 'add-vat', windows: 1, createdAt: 9 }];
    api.sessions.list = () => new Promise((resolve) => listings.push(() => resolve({ ok: true, sessions: listed })));

    click(container.querySelector('.bt-tasks-entry'));
    const brief = document.querySelector<HTMLTextAreaElement>('.bt-tasks__brief');
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(brief, 'Add VAT');
      brief?.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => new Promise<void>((resolve) => setTimeout(resolve, 800)));
    click(dialogButton('Start'));
    await settle();
    expect(attachCalls()).toEqual([]);

    listings.forEach((answer) => answer());
    await settle();
    expect(attachCalls()).toEqual([{ method: 'attach.open', args: ['web', '$5'] }]);
    await harness.resolveOpen({ ok: true, attachId: 'A1' });
    expect(container.querySelector('.bt-session-header')?.textContent).toContain('add-vat');
  });
});

/**
 * Owner 2026-12-31, testing 0.1.25: with a tab open in ~/belay-test, Send a secret offered the
 * folder the session was started in, another project's. A key sent there is a key misplaced.
 */
describe('the folder a box starts from is the open tab\'s, not where the session was started', () => {
  const secretFolder = (): string | undefined => document.querySelector<HTMLInputElement>('.bt-secret__folder')?.value;
  const SECRET = '.bt-session-header__secret';

  async function openWorkStartedIn(folder: string): Promise<void> {
    (window as { belayterm?: BelaytermApi }).belayterm!.sessions.list = () =>
      Promise.resolve({ ok: true, sessions: SESSIONS.map((each) => (each.id === '$0' ? { ...each, folder } : each)) });
    await harness.hostState({ id: 'web', state: 'connecting', reason: null, failedHop: null });
    await harness.hostState({ id: 'web', state: 'connected', reason: null, failedHop: null });
    await settle();
    await openWork();
  }

  it('Send a secret shows the folder of the tab that is open', async () => {
    await openWorkStartedIn('~/belayterm');
    tabFolder = () => Promise.resolve('~/belay-test');
    click(container.querySelector(SECRET));
    await settle();
    expect(attachCalls().at(-1)).toEqual({ method: 'attach.windowFolder', args: ['A1', '@0'] });
    expect(secretFolder()).toBe('~/belay-test');
  });

  it('Agent tasks, with no task before it, does too', async () => {
    await openWorkStartedIn('~/belayterm');
    tabFolder = () => Promise.resolve('~/belay-test');
    click(container.querySelector('.bt-tasks-entry'));
    await settle();
    expect(document.querySelector<HTMLInputElement>('.bt-tasks__folder')?.value).toBe('~/belay-test');
  });

  it('falls back to the session\'s folder when tmux does not say', async () => {
    await openWorkStartedIn('~/belayterm');
    click(container.querySelector(SECRET));
    await settle();
    expect(secretFolder()).toBe('~/belayterm');
  });

  it('does not open with this folder over a session opened meanwhile', async () => {
    await openWorkStartedIn('~/belayterm');
    let say: (folder: string) => void = () => undefined;
    tabFolder = () => new Promise((resolve) => { say = resolve; });
    click(container.querySelector(SECRET));
    await pick('build');
    await harness.resolveOpen({ ok: true, attachId: 'A2' });
    say('~/belay-test');
    await settle();
    expect(secretFolder()).toBeUndefined();
  });
});
