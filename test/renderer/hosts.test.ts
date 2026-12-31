/**
 * The sidebar's end of phase 2: real hosts, their five connection states, and what the
 * renderer is and is not able to ask main for.
 *
 * Runs in jsdom with a stand-in for `window.belayterm` — the same surface the preload
 * exposes, recorded. The renderer is sandboxed and that surface is its only door, so
 * everything it can do to a connection is visible as a call on this object.
 *
 * Written with `createElement` rather than JSX because vitest.config.ts only collects
 * `*.test.ts`.
 */
import { createElement, act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { AgentStatus, BelaytermApi, FolderLayouts, HostList, HostSort, HostStateEvent, HostSummary, SessionListResult } from '@shared/ipc';

import { App } from '../../src/renderer/App';
import { SESSION_REFRESH_MS } from '../../src/renderer/api/useHosts';
import { Sidebar } from '../../src/renderer/components/Sidebar';
import type { Host } from '../../src/renderer/types';
import { applyChoice } from '../helpers/host-choice-fake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: BelaytermApi }).belayterm;
});

const summary = (alias: string, extra: Partial<HostSummary> = {}): HostSummary => ({
  id: alias,
  alias,
  address: `${alias}.example.com`,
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
  ...extra,
});

const row = (alias: string): HTMLElement => {
  const found = [...container.querySelectorAll<HTMLElement>('.bt-tree__host')].find(
    (element) => element.querySelector('.bt-tree__name')?.textContent === alias,
  );
  if (found === undefined) throw new Error(`no row for ${alias}`);
  return found;
};

/**
 * Focus, then key — as two separate turns, because that is what a keyboard does. The tree
 * tracks the focused row in state, so the key handler only knows which row it is on after the
 * render that follows the focus event.
 */
function press(element: HTMLElement, key: string): void {
  act(() => {
    element.focus();
  });
  act(() => {
    element.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

describe('a host row', () => {
  const hosts: Host[] = [
    { ...summary('idle-host'), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('connecting-host', { state: 'connecting' }), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('connected-host', { state: 'connected' }), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('failed-host', { state: 'failed', reason: 'auth-rejected' }), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('offline-host', { state: 'offline', reason: 'refused' }), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('alarm-host', { state: 'failed', reason: 'host-key-changed' }), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('hop-host', { state: 'failed', reason: 'host-key-unknown', failedHop: 'bastion' }), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('exec-host', { skippedMatch: true }), sessions: [], sessionsStatus: 'not-asked' },
  ];
  let connected: string[];
  let disconnected: string[];

  beforeEach(() => {
    connected = [];
    disconnected = [];
    act(() => {
      root.render(
        createElement(Sidebar, {
          hosts,
          selected: null,
          onSelectSession: () => undefined,
          onConnectHost: (host: Host) => connected.push(host.id),
          onDisconnectHost: (host: Host) => disconnected.push(host.id),
          onRefreshSessions: () => undefined,
          onCreateSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
          emptyNote: null,
          onShowAbout: () => undefined,
          onShowSettings: () => undefined,
          onQuickSession: () => undefined,
          onRenameSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
          onAddHost: () => undefined,
          canAdd: true,
          onTrustHost: () => undefined,
          trustNotes: new Map(),
        }),
      );
    });
  });

  it('shows each of the five states with its own glyph and its own words', () => {
    const seen = ['idle-host', 'connecting-host', 'connected-host', 'failed-host', 'offline-host'].map(
      (alias) => ({
        state: row(alias).dataset['state'],
        glyph: row(alias).querySelector('.bt-tree__state')?.textContent,
        words: row(alias).querySelector('.bt-sr-only')?.textContent,
      }),
    );
    expect(seen.map((entry) => entry.state)).toEqual(['idle', 'connecting', 'connected', 'failed', 'offline']);
    // Colour is not the only signal: five states, five shapes, five labels.
    expect(new Set(seen.map((entry) => entry.glyph)).size).toBe(5);
    expect(seen.map((entry) => entry.words)).toEqual([
      'not connected, ',
      'connecting, ',
      'connected, ',
      'failed, ',
      'offline, ',
    ]);
  });

  it('does not call a host that was never tried "offline"', () => {
    expect(row('idle-host').textContent).not.toMatch(/offline/i);
  });

  it('says why, on screen, when a host is failed or offline', () => {
    expect(row('failed-host').querySelector('.bt-tree__reason')?.textContent).toContain(
      'accepted none of the keys in your SSH agent',
    );
    expect(row('offline-host').querySelector('.bt-tree__reason')?.textContent).toContain(
      'nothing is accepting SSH connections',
    );
    expect(row('connected-host').querySelector('.bt-tree__reason')).toBeNull();
  });

  it('names the jump host when that is where it failed', () => {
    expect(row('hop-host').querySelector('.bt-tree__reason')?.textContent).toContain('jump host bastion');
  });

  it('marks a changed host key apart from every ordinary failure', () => {
    expect(row('alarm-host').dataset['alarm']).toBe('true');
    expect(row('alarm-host').textContent).toContain('HOST KEY HAS CHANGED');
    expect(row('failed-host').dataset['alarm']).toBe('false');
  });

  it('never claims a session count it has not asked for', () => {
    // Phase 2 showed "—" here. A connected host is now being asked, so it shows "…" until
    // tmux answers — still not a number, because no number has been given.
    expect(row('connected-host').querySelector('.bt-tree__count')?.textContent).toBe('…');
    expect(row('connected-host').textContent).not.toMatch(/\d+ sessions?/);
    for (const alias of ['idle-host', 'failed-host', 'offline-host']) {
      expect(row(alias).querySelector('.bt-tree__count')?.textContent, alias).toBe('—');
    }
  });

  it('says so when a Match exec block was skipped for the host', () => {
    expect(row('exec-host').title).toContain('never runs commands from a config file');
    expect(row('idle-host').title).not.toContain('Match exec');
  });

  it.each(['idle-host', 'failed-host', 'offline-host'])('connects %s on Return', (alias) => {
    press(row(alias), 'Enter');
    expect(connected).toEqual([alias]);
  });

  it.each(['connecting-host', 'connected-host'])('does nothing to %s on Return', (alias) => {
    // Not a toggle: a key repeat on a connected host must not drop the connection.
    press(row(alias), 'Enter');
    expect(connected).toEqual([]);
    expect(disconnected).toEqual([]);
  });

  it.each(['connecting-host', 'connected-host'])('disconnects %s on Delete', (alias) => {
    press(row(alias), 'Delete');
    expect(disconnected).toEqual([alias]);
  });

  it('ignores Delete on a host with no connection', () => {
    press(row('idle-host'), 'Delete');
    press(row('failed-host'), 'Backspace');
    expect(disconnected).toEqual([]);
  });

  it('offers the disconnect button only where there is something to disconnect', () => {
    const withButton = hosts
      .filter((host) => row(host.alias).querySelector('.bt-tree__disconnect') !== null)
      .map((host) => host.alias);
    expect(withButton).toEqual(['connecting-host', 'connected-host']);
  });

  it('keeps the tree a single tab stop', () => {
    const tabbable = [...container.querySelectorAll('.bt-tree [tabindex="0"]')];
    expect(tabbable).toHaveLength(1);
    expect(container.querySelector<HTMLElement>('.bt-tree__disconnect')?.tabIndex).toBe(-1);
    expect(container.querySelector<HTMLElement>('.bt-tree__connect')?.tabIndex).toBe(-1);
  });

  describe('while main reconnects it by itself (phase 7f)', () => {
    const away: Host = {
      ...summary('away-host', { state: 'offline', reason: 'reconnecting' }),
      sessions: [],
      sessionsStatus: 'not-asked',
    };

    beforeEach(() => {
      act(() => {
        root.render(
          createElement(Sidebar, {
            hosts: [away],
            selected: null,
            onSelectSession: () => undefined,
            onConnectHost: (host: Host) => connected.push(host.id),
            onDisconnectHost: (host: Host) => disconnected.push(host.id),
            onRefreshSessions: () => undefined,
            onCreateSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
            emptyNote: null,
            onShowAbout: () => undefined,
            onShowSettings: () => undefined,
            onQuickSession: () => undefined,
            onRenameSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
            onAddHost: () => undefined,
            canAdd: true,
            onTrustHost: () => undefined,
            trustNotes: new Map(),
          }),
        );
      });
    });

    it('says it is trying again by itself', () => {
      expect(row('away-host').querySelector('.bt-tree__reason')?.textContent).toContain('trying again by itself');
    });

    it('offers Disconnect, to stop the trying, and Delete does the same', () => {
      expect(row('away-host').querySelector('.bt-tree__disconnect')).not.toBeNull();
      press(row('away-host'), 'Delete');
      expect(disconnected).toEqual(['away-host']);
    });

    it('still connects on Return: try now rather than wait', () => {
      press(row('away-host'), 'Enter');
      expect(connected).toEqual(['away-host']);
    });
  });

  it('offers a connect button exactly where Return would connect', () => {
    const withButton = hosts
      .filter((host) => row(host.alias).querySelector('.bt-tree__connect') !== null)
      .map((host) => host.alias);
    expect(withButton).toEqual(['idle-host', 'failed-host', 'offline-host', 'alarm-host', 'hop-host', 'exec-host']);
  });

  it('connects that host, once, from its connect button', () => {
    act(() => row('failed-host').querySelector<HTMLButtonElement>('.bt-tree__connect')?.click());
    expect(connected).toEqual(['failed-host']);
  });

  it('says "connecting…" in words while an attempt is in flight', () => {
    expect(row('connecting-host').textContent).toContain('connecting…');
    expect(row('idle-host').textContent).not.toContain('connecting…');
  });

  it('connects a host when its row is clicked', () => {
    act(() => row('idle-host').click());
    expect(connected).toEqual(['idle-host']);
  });
});

describe('the right-click menu', () => {
  const hosts: Host[] = [
    { ...summary('idle-host'), sessions: [], sessionsStatus: 'not-asked' },
    { ...summary('connected-host', { state: 'connected' }), sessions: [], sessionsStatus: 'not-asked' },
  ];
  let connected: string[];
  let disconnected: string[];

  beforeEach(() => {
    connected = [];
    disconnected = [];
    act(() => {
      root.render(
        createElement(Sidebar, {
          hosts,
          selected: null,
          onSelectSession: () => undefined,
          onConnectHost: (host: Host) => connected.push(host.id),
          onDisconnectHost: (host: Host) => disconnected.push(host.id),
          onRefreshSessions: () => undefined,
          onCreateSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
          emptyNote: null,
          onShowAbout: () => undefined,
          onShowSettings: () => undefined,
          onQuickSession: () => undefined,
          onRenameSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
          onAddHost: () => undefined,
          canAdd: true,
          onTrustHost: () => undefined,
          trustNotes: new Map(),
        }),
      );
    });
  });

  const openMenu = (alias: string): HTMLElement => {
    act(() => {
      row(alias).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }));
    });
    const menu = container.querySelector<HTMLElement>('[role="menu"]');
    if (menu === null) throw new Error('no menu');
    return menu;
  };
  const item = (menu: HTMLElement, label: string): HTMLButtonElement => {
    const found = [...menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((b) => b.textContent === label);
    if (found === undefined) throw new Error(`no ${label}`);
    return found;
  };

  it('offers Connect on a host that is not connected, and Disconnect greyed', () => {
    const menu = openMenu('idle-host');
    expect(menu.getAttribute('aria-label')).toBe('Actions for idle-host');
    expect(item(menu, 'Connect').disabled).toBe(false);
    expect(item(menu, 'Disconnect').disabled).toBe(true);
    act(() => item(menu, 'Connect').click());
    expect(connected).toEqual(['idle-host']);
    expect(container.querySelector('[role="menu"]')).toBeNull();
  });

  it('offers Disconnect on a connected host, and Connect greyed', () => {
    const menu = openMenu('connected-host');
    expect(item(menu, 'Connect').disabled).toBe(true);
    act(() => item(menu, 'Disconnect').click());
    expect(disconnected).toEqual(['connected-host']);
  });

  it('closes on Escape without doing anything', () => {
    openMenu('idle-host');
    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(container.querySelector('[role="menu"]')).toBeNull();
    expect(connected).toEqual([]);
  });

  it('opens from the keyboard too, with Shift+F10', () => {
    act(() => {
      row('idle-host').focus();
    });
    act(() => {
      row('idle-host').dispatchEvent(new KeyboardEvent('keydown', { key: 'F10', shiftKey: true, bubbles: true }));
    });
    expect(container.querySelector('[role="menu"]')).not.toBeNull();
  });
});

describe('the + button', () => {
  // It used to explain that Add host was coming (2026-12-21). Now it is here: + opens it, and
  // an empty list offers it too, so a first-time user is never left at a blank sidebar.
  function render(hosts: Host[], emptyNote: string | null): string[] {
    const opened: string[] = [];
    act(() => {
      root.render(
        createElement(Sidebar, {
          hosts,
          selected: null,
          onSelectSession: () => undefined,
          onConnectHost: () => undefined,
          onDisconnectHost: () => undefined,
          onRefreshSessions: () => undefined,
          onCreateSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
          emptyNote,
          onShowAbout: () => undefined,
          onShowSettings: () => undefined,
          onQuickSession: () => undefined,
          onRenameSession: () => Promise.resolve<SessionListResult>({ ok: true, sessions: [] }),
          onAddHost: () => opened.push('add-host'),
          canAdd: true,
          onTrustHost: () => undefined,
          trustNotes: new Map(),
        }),
      );
    });
    return opened;
  }

  it('opens Add host', () => {
    const opened = render([], null);
    act(() => container.querySelector<HTMLButtonElement>('.bt-add-host')?.click());
    expect(opened).toEqual(['add-host']);
  });

  it('is offered in words when there are no hosts at all', () => {
    const opened = render([], 'No hosts yet.');
    const first = container.querySelector<HTMLButtonElement>('.bt-add-first-host');
    expect(first?.textContent).toBe('Add your first host');
    act(() => first?.click());
    expect(opened).toEqual(['add-host']);
  });
});

/** Everything the renderer asked main for, in order. */
interface Bridge {
  calls: { method: string; args: unknown[] }[];
  push(event: HostStateEvent): void;
  listeners: number;
}

/** What the fake host answers to sessions:list and sessions:create. Reset per test. */
let sessionAnswer: SessionListResult = { ok: true, sessions: [] };
let createAnswer: SessionListResult = { ok: true, sessions: [] };
/** What main has kept of the user's folder groups (RTM F-27c, F-27d). Reset per test. */
let folderStore: FolderLayouts = {};
beforeEach(() => {
  folderStore = {};
  sessionAnswer = { ok: true, sessions: [] };
  createAnswer = { ok: true, sessions: [] };
});

function installBridge(list: HostList): Bridge {
  const handlers = new Set<(event: HostStateEvent) => void>();
  const bridge: Bridge = {
    calls: [],
    push(event) {
      act(() => handlers.forEach((handler) => handler(event)));
    },
    get listeners() {
      return handlers.size;
    },
  };
  const record =
    (method: string) =>
    (...args: unknown[]): Promise<void> => {
      bridge.calls.push({ method, args });
      return Promise.resolve();
    };
  const api: BelaytermApi = {
    getInfo: () => new Promise(() => undefined),
    secrets: { take: () => Promise.resolve({ ok: false as const, problem: 'empty' as const }), prepare: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), send: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), drop: () => Promise.resolve() },    tasks: { get: () => Promise.resolve({ tasks: [], last: null }), prepare: () => Promise.resolve({ ok: false, problem: 'failed' }), start: () => Promise.resolve({ ok: false, problem: 'expired' }), forget: () => Promise.resolve({ tasks: [], last: null }) },
    approvals: { read: () => Promise.resolve({ ok: true, prompt: null }), answer: () => Promise.resolve({ ok: true }) },
    folders: {
      get: () => Promise.resolve(folderStore),
      set: (hostId, layout) => {
        bridge.calls.push({ method: 'folders.set', args: [hostId, layout] });
        folderStore = { ...folderStore, [hostId]: layout };
        return Promise.resolve();
      },
      find: () => Promise.resolve([]),
    },
    window: {
      minimize: () => undefined,
      maximize: () => undefined,
      close: () => undefined,
      paste: () => undefined,
      resolveClose: () => undefined,
      setSessionMenu: () => undefined,
    },
    onMenuCommand: () => () => undefined,
    settings: {
      getAppearance: () => Promise.resolve('dark'),
      setAppearance: record('settings.setAppearance'),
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
      open: () => new Promise<never>(() => undefined),
      openOnHost: () => new Promise<never>(() => undefined),
      input: () => Promise.resolve(),
      resize: () => Promise.resolve(),
      close: () => Promise.resolve(),
      onEvent: () => () => undefined,
    },
    cloud: {
      setEnabled: () => Promise.resolve({ configProblem: null, choice: 'all', sort: 'own', hosts: [] }),
      status: () => Promise.resolve({ ok: false, problem: 'not-enabled' }),
      start: () => Promise.resolve({ ok: false, problem: 'not-enabled' }),
      stop: () => Promise.resolve({ ok: false, problem: 'not-enabled' }),
    },
    attach: {
      open: (...args: unknown[]) => {
        bridge.calls.push({ method: 'attach.open', args });
        // Never answers: what happens next is test/renderer/attach.test.ts's subject.
        return new Promise(() => undefined);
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
      windowFolder: () => Promise.resolve(null),
      pasteImage: () => Promise.resolve({ ok: false as const, problem: 'no-image' as const }),
      dropImage: () => Promise.resolve({ ok: false as const, problem: 'not-image' as const }),
      openLink: () => Promise.resolve('refused' as const),
      onEvent: () => () => undefined,
    },
    sessions: {
      list: (...args: unknown[]) => {
        bridge.calls.push({ method: 'sessions.list', args });
        return Promise.resolve(structuredClone(sessionAnswer));
      },
      create: (...args: unknown[]) => {
        bridge.calls.push({ method: 'sessions.create', args });
        return Promise.resolve(structuredClone(createAnswer));
      },
      // Rename answers as create does: the fresh list, or why not.
      rename: (...args: unknown[]) => {
        bridge.calls.push({ method: 'sessions.rename', args });
        return Promise.resolve(structuredClone(createAnswer));
      },
    },
    hosts: {
      list: (...args: unknown[]) => {
        bridge.calls.push({ method: 'list', args });
        return Promise.resolve(structuredClone(list));
      },
      // RTM F-12c: as main does, the list comes back in the order asked for.
      setOrder: (ids: string[]) => {
        bridge.calls.push({ method: 'setOrder', args: [ids] });
        list = { ...list, hosts: ids.map((id) => list.hosts.find((host) => host.id === id)).filter((host) => host !== undefined) };
        return Promise.resolve(structuredClone(list));
      },
      setSort: (sort: HostSort) => {
        bridge.calls.push({ method: 'setSort', args: [sort] });
        list = { ...list, sort };
        return Promise.resolve(structuredClone(list));
      },
      setShown: (choice) => {
        bridge.calls.push({ method: 'setShown', args: [choice] });
        list = applyChoice(list, choice);
        return Promise.resolve(structuredClone(list));
      },
      connect: record('connect'),
      disconnect: record('disconnect'),
      onState: (handler) => {
        handlers.add(handler);
        return () => handlers.delete(handler);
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
  };
  (window as { belayterm?: BelaytermApi }).belayterm = api;
  return bridge;
}

async function renderApp(): Promise<void> {
  await act(async () => {
    root.render(createElement(App));
    await Promise.resolve();
  });
}

// RTM F-12 (owner, 2026-12-23): on first start, show all hosts or choose; changeable later.
describe('choosing which hosts to show', () => {
  const unanswered: HostList = { configProblem: null, choice: 'unset', sort: 'own', hosts: [summary('web'), summary('db')] };
  const sidebarHosts = (): string[] =>
    [...container.querySelectorAll('.bt-tree__host > .bt-tree__row .bt-tree__name')].map((node) => node.textContent ?? '');
  const dialogButton = (label: string): HTMLButtonElement | undefined =>
    [...document.querySelectorAll<HTMLButtonElement>('.bt-dialog button')].find((button) => button.textContent === label);

  it('asks once, on first start, and Show all keeps every host', async () => {
    const bridge = installBridge(unanswered);
    await renderApp();
    expect(document.querySelector('.bt-dialog')?.textContent).toContain('found 2 hosts');
    expect(document.querySelector('.bt-dialog')?.textContent).toContain('Nothing in ~/.ssh changes');
    await act(async () => {
      dialogButton('Show all 2')?.click();
      await Promise.resolve();
    });
    expect(bridge.calls.filter((call) => call.method === 'setShown')).toEqual([{ method: 'setShown', args: [{ all: true }] }]);
    expect(document.querySelector('.bt-dialog')).toBeNull();
    expect(sidebarHosts()).toEqual(['web', 'db']);
  });

  it('Choose… lets the user untick hosts, and the sidebar shows only the rest', async () => {
    const bridge = installBridge(unanswered);
    await renderApp();
    act(() => dialogButton('Choose…')?.click());
    const db = [...document.querySelectorAll<HTMLLabelElement>('.bt-hostchoice__item')].find((label) => label.textContent?.includes('db'));
    act(() => db?.querySelector('input')?.click());
    await act(async () => {
      dialogButton('Show 1 host')?.click();
      await Promise.resolve();
    });
    expect(bridge.calls.filter((call) => call.method === 'setShown')).toEqual([{ method: 'setShown', args: [{ aliases: ['web'] }] }]);
    expect(sidebarHosts()).toEqual(['web']);
  });

  it('does not ask once answered, or when there are no hosts to ask about', async () => {
    installBridge({ ...unanswered, choice: 'chosen', sort: 'own', hosts: [summary('web'), summary('db', { shown: false })] });
    await renderApp();
    expect(document.querySelector('.bt-dialog')).toBeNull();
    expect(sidebarHosts()).toEqual(['web']);
    act(() => root.unmount());
    root = createRoot(container);
    installBridge({ ...unanswered, hosts: [] });
    await renderApp();
    expect(document.querySelector('.bt-dialog')).toBeNull();
  });

  it('says where to change it when every host is hidden, rather than "no hosts"', async () => {
    installBridge({ configProblem: null, choice: 'chosen', sort: 'own', hosts: [summary('web', { shown: false })] });
    await renderApp();
    expect(container.textContent).toContain('Every host in ~/.ssh/config is hidden');
  });
});

describe('the app, against the bridge', () => {
  const list: HostList = { configProblem: null, choice: 'all', sort: 'own', hosts: [summary('web'), summary('db')] };

  it('lists the hosts main returns, in the order main returns them', async () => {
    const bridge = installBridge(list);
    await renderApp();
    expect([...container.querySelectorAll('.bt-tree__host .bt-tree__name')].map((node) => node.textContent)).toEqual([
      'web',
      'db',
    ]);
    expect(bridge.calls).toEqual([{ method: 'list', args: [] }]);
  });

  it('shows no invented hosts: with nothing from main there is nothing in the list', async () => {
    installBridge({ configProblem: null, choice: 'all', sort: 'own', hosts: [] });
    await renderApp();
    expect(container.querySelectorAll('.bt-tree__host')).toHaveLength(0);
    expect(container.querySelector('.bt-tree__empty')?.textContent).toContain('~/.ssh/config');
  });

  it('explains a config that was refused for its permissions', async () => {
    installBridge({ configProblem: 'unsafe-permissions', choice: 'all', sort: 'own', hosts: [] });
    await renderApp();
    expect(container.querySelector('.bt-tree__empty')?.textContent).toContain('writable by other users');
  });

  it('says there is no main process when there is no bridge, rather than rendering blank', async () => {
    await renderApp();
    expect(container.querySelector('.bt-tree__empty')?.textContent).toContain('outside Electron');
  });

  it('asks main to connect with the host id and nothing else', async () => {
    const bridge = installBridge(list);
    await renderApp();
    press(row('web'), 'Enter');
    // One argument. No address, no port, no user: the renderer has no way to say where.
    expect(bridge.calls.at(-1)).toEqual({ method: 'connect', args: ['web'] });
  });

  it('does not show "connecting" until main says so', async () => {
    const bridge = installBridge(list);
    await renderApp();
    press(row('web'), 'Enter');
    expect(row('web').dataset['state']).toBe('idle');
    bridge.push({ id: 'web', state: 'connecting', reason: null, failedHop: null });
    expect(row('web').dataset['state']).toBe('connecting');
    bridge.push({ id: 'web', state: 'connected', reason: null, failedHop: null });
    expect(row('web').dataset['state']).toBe('connected');
    expect(row('db').dataset['state']).toBe('idle');
  });

  it('asks main to disconnect with the host id and nothing else', async () => {
    const bridge = installBridge({ configProblem: null, choice: 'all', sort: 'own', hosts: [summary('web', { state: 'connected' })] });
    await renderApp();
    press(row('web'), 'Delete');
    expect(bridge.calls.at(-1)).toEqual({ method: 'disconnect', args: ['web'] });
  });

  it('unsubscribes from state changes when it unmounts', async () => {
    const bridge = installBridge(list);
    await renderApp();
    expect(bridge.listeners).toBe(1);
    act(() => root.unmount());
    expect(bridge.listeners).toBe(0);
    root = createRoot(container);
  });
});

describe('a changed host key', () => {
  const list: HostList = { configProblem: null, choice: 'all', sort: 'own', hosts: [summary('web'), summary('inner')] };

  it('raises a blocking alert that names the host', async () => {
    const bridge = installBridge(list);
    await renderApp();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    bridge.push({ id: 'web', state: 'failed', reason: 'host-key-changed', failedHop: null });
    const dialog = container.querySelector('dialog');
    expect(dialog?.querySelector('[role="alert"]')).not.toBeNull();
    expect(dialog?.textContent).toContain('Host key has changed: web');
    expect(dialog?.textContent).toContain('refused to connect');
  });

  it('offers no way to connect anyway', async () => {
    const bridge = installBridge(list);
    await renderApp();
    bridge.push({ id: 'web', state: 'failed', reason: 'host-key-changed', failedHop: null });
    const buttons = [...(container.querySelector('dialog')?.querySelectorAll('button') ?? [])];
    // One button, and it only dismisses the message.
    expect(buttons.map((button) => button.textContent)).toEqual(['OK — not connected']);
    const before = bridge.calls.length;
    act(() => buttons[0]?.click());
    expect(bridge.calls).toHaveLength(before);
    expect(container.querySelector('dialog')).toBeNull();
    // Acknowledging the alert changes nothing about the host: still failed, still flagged.
    expect(row('web').dataset['state']).toBe('failed');
    expect(row('web').dataset['alarm']).toBe('true');
  });

  it('names the jump host when the changed key is the jump host\'s', async () => {
    const bridge = installBridge(list);
    await renderApp();
    bridge.push({ id: 'inner', state: 'failed', reason: 'host-key-changed', failedHop: 'bastion' });
    expect(container.querySelector('dialog')?.textContent).toContain('Host key has changed: bastion');
  });

  it('raises the same alert for a revoked key', async () => {
    const bridge = installBridge(list);
    await renderApp();
    bridge.push({ id: 'web', state: 'failed', reason: 'host-key-revoked', failedHop: null });
    expect(container.querySelector('dialog')?.textContent).toContain('Revoked host key: web');
  });

  it('does not raise it for an ordinary failure', async () => {
    const bridge = installBridge(list);
    await renderApp();
    bridge.push({ id: 'web', state: 'failed', reason: 'auth-rejected', failedHop: null });
    bridge.push({ id: 'web', state: 'failed', reason: 'host-key-unknown', failedHop: null });
    expect(container.querySelector('dialog')).toBeNull();
  });
});

describe('tmux sessions (phase 3)', () => {
  const list: HostList = { configProblem: null, choice: 'all', sort: 'own', hosts: [summary('web'), summary('db')] };
  const session = (
    id: string,
    name: string,
    extra: Partial<{ windows: number; attachedClients: number; agentStatus: AgentStatus; folder: string }> = {},
  ) => ({
    id,
    name,
    windows: extra.windows ?? 1,
    attachedClients: extra.attachedClients ?? 0,
    createdAt: 1_797_925_634,
    lastActivityAt: 1_797_925_634,
    agentStatus: extra.agentStatus ?? null,
    windowStatuses: [],
    folder: extra.folder ?? null,
  });

  async function connect(bridge: Bridge, id = 'web'): Promise<void> {
    await act(async () => {
      bridge.push({ id, state: 'connected', reason: null, failedHop: null });
      await Promise.resolve();
    });
  }

  const sessionNames = (alias: string): string[] =>
    [...row(alias).querySelectorAll('.bt-tree__session .bt-tree__name')].map((node) => node.textContent ?? '');

  it('asks for the sessions of a host the moment it connects, by its id and nothing else', async () => {
    sessionAnswer = { ok: true, sessions: [session('$0', 'plain', { windows: 3 }), session('$1', 'build')] };
    const bridge = installBridge(list);
    await renderApp();
    expect(bridge.calls.filter((call) => call.method === 'sessions.list')).toEqual([]);
    await connect(bridge);
    expect(bridge.calls.filter((call) => call.method === 'sessions.list')).toEqual([
      { method: 'sessions.list', args: ['web'] },
    ]);
    expect(sessionNames('web')).toEqual(['plain', 'build']);
    expect(row('web').querySelector(':scope > .bt-tree__row .bt-tree__count')?.textContent).toBe('2');
    expect(row('web').querySelector('.bt-tree__session .bt-tree__count')?.textContent).toBe('3');
  });

  it('never asks a host that is not connected', async () => {
    const bridge = installBridge(list);
    await renderApp();
    bridge.push({ id: 'web', state: 'connecting', reason: null, failedHop: null });
    bridge.push({ id: 'web', state: 'failed', reason: 'auth-rejected', failedHop: null });
    expect(bridge.calls.filter((call) => call.method === 'sessions.list')).toEqual([]);
  });

  it('drops the list when the host stops being connected, rather than showing it as current', async () => {
    sessionAnswer = { ok: true, sessions: [session('$0', 'plain')] };
    const bridge = installBridge(list);
    await renderApp();
    await connect(bridge);
    expect(sessionNames('web')).toEqual(['plain']);
    bridge.push({ id: 'web', state: 'offline', reason: 'connection-lost', failedHop: null });
    expect(sessionNames('web')).toEqual([]);
    expect(row('web').querySelector('.bt-tree__count')?.textContent).toBe('—');
  });

  it('says "0" and "no tmux sessions yet" only when tmux said there are none', async () => {
    const bridge = installBridge(list);
    await renderApp();
    await connect(bridge);
    expect(row('web').querySelector('.bt-tree__count')?.textContent).toBe('0');
    expect(row('web').textContent).toContain('no tmux sessions yet');
  });

  it('marks a session someone is attached to, in words', async () => {
    sessionAnswer = { ok: true, sessions: [session('$0', 'plain', { attachedClients: 1 }), session('$1', 'quiet')] };
    const bridge = installBridge(list);
    await renderApp();
    await connect(bridge);
    const [plain, quiet] = [...row('web').querySelectorAll('.bt-tree__session')];
    expect(plain?.textContent).toContain('attached');
    expect(quiet?.textContent).not.toContain('attached');
  });

  // Regression: focusing a session also counted as focusing its host (the focus event bubbles
  // out of the nested row), so arrow keys moved from the host instead of the session.
  it('moves on from the focused session with the arrow keys, not from its host', async () => {
    sessionAnswer = { ok: true, sessions: [session('$0', 'one'), session('$1', 'two'), session('$2', 'three')] };
    const bridge = installBridge(list);
    await renderApp();
    await connect(bridge);
    const rows = [...row('web').querySelectorAll<HTMLElement>('.bt-tree__session')];
    press(rows[1]!, 'ArrowDown');
    expect(document.activeElement).toBe(rows[2]);
  });

  // RTM F-27: host, then project folder, then sessions.
  describe('grouped by folder', () => {
    const folderRows = (): HTMLElement[] => [...row('web').querySelectorAll<HTMLElement>('.bt-tree__folder')];

    // Owner 2026-12-26: the folder level is always shown, one folder included.
    it('shows the folder even when every session is in it', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'a', { folder: '~/app' }), session('$1', 'b', { folder: '~/app' })] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      expect(folderRows().map((folder) => folder.querySelector('.bt-tree__name')?.textContent)).toEqual(['app']);
      expect(sessionNames('web')).toEqual(['a', 'b']);
    });

    it('stays flat when tmux named no folder', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'a'), session('$1', 'b')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      expect(folderRows()).toEqual([]);
      expect(sessionNames('web')).toEqual(['a', 'b']);
    });

    it('groups by the folder\'s last part, sorted, with unknown folders last', async () => {
      sessionAnswer = {
        ok: true,
        sessions: [
          session('$0', 'api-1', { folder: '~/code/zeta' }),
          session('$1', 'loose'),
          session('$2', 'web-1', { folder: '~/code/alpha' }),
          session('$3', 'api-2', { folder: '~/code/zeta' }),
        ],
      };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      const labels = folderRows().map((node) => node.querySelector(':scope > .bt-tree__row .bt-tree__name')?.textContent);
      expect(labels).toEqual(['alpha', 'zeta', 'Other']);
      expect(folderRows()[1]?.getAttribute('title')).toBe('~/code/zeta');
      expect(folderRows()[1]?.getAttribute('aria-level')).toBe('2');
      const inZeta = [...(folderRows()[1]?.querySelectorAll('.bt-tree__session') ?? [])];
      expect(inZeta.map((node) => node.querySelector('.bt-tree__name')?.textContent)).toEqual(['api-1', 'api-2']);
      expect(inZeta[0]?.getAttribute('aria-level')).toBe('3');
      // The host still counts every session.
      expect(row('web').querySelector(':scope > .bt-tree__row .bt-tree__count')?.textContent).toBe('4');
    });

    it('folds a folder with a click or Left, and Left on a session goes back to its folder', async () => {
      sessionAnswer = {
        ok: true,
        sessions: [session('$0', 'one', { folder: '/srv/a' }), session('$1', 'two', { folder: '/srv/b' })],
      };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      const first = folderRows()[0]!;
      expect(first.getAttribute('aria-expanded')).toBe('true');
      act(() => first.click());
      expect(folderRows()[0]?.getAttribute('aria-expanded')).toBe('false');
      expect(sessionNames('web')).toEqual(['two']);
      act(() => folderRows()[0]!.click());
      const sessionRow = folderRows()[0]!.querySelector<HTMLElement>('.bt-tree__session')!;
      act(() => sessionRow.focus());
      press(sessionRow, 'ArrowLeft');
      expect(document.activeElement).toBe(folderRows()[0]);
      press(folderRows()[0]!, 'ArrowLeft');
      expect(folderRows()[0]?.getAttribute('aria-expanded')).toBe('false');
      press(folderRows()[0]!, 'ArrowRight');
      expect(folderRows()[0]?.getAttribute('aria-expanded')).toBe('true');
    });

    it('opens a session from inside a folder, as from a flat list', async () => {
      sessionAnswer = {
        ok: true,
        sessions: [session('$0', 'one', { folder: '/srv/a' }), session('$1', 'two', { folder: '/srv/b' })],
      };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      act(() => folderRows()[1]!.querySelector<HTMLElement>('.bt-tree__session')!.click());
      expect(bridge.calls.some((call) => call.method === 'attach.open' && call.args[1] === '$1')).toBe(true);
    });

    // RTM F-27c, F-27d: the user's own groups. Only the listing changes; nothing reaches tmux.
    describe('moving sessions and making groups', () => {
      const labels = (): (string | null | undefined)[] =>
        folderRows().map((node) => node.querySelector(':scope > .bt-tree__row .bt-tree__name')?.textContent);
      const inFolder = (index: number): string[] =>
        [...(folderRows()[index]?.querySelectorAll('.bt-tree__session .bt-tree__name') ?? [])].map((node) => node.textContent ?? '');
      const menuItem = (label: string): HTMLButtonElement | undefined =>
        [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === label);
      const dialogButton = (label: string): HTMLButtonElement | undefined =>
        [...document.querySelectorAll<HTMLButtonElement>('.bt-dialog button')].find((button) => button.textContent === label);
      function typeInto(input: HTMLInputElement, value: string): void {
        act(() => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
          input.dispatchEvent(new Event('input', { bubbles: true }));
        });
      }
      const tmuxCalls = (bridge: Bridge) =>
        bridge.calls.filter((call) => call.method.startsWith('sessions.') && call.method !== 'sessions.list');

      async function setUp(): Promise<Bridge> {
        sessionAnswer = {
          ok: true,
          sessions: [session('$0', 'api', { folder: '~/code/api' }), session('$1', 'web', { folder: '~/code/web' })],
        };
        const bridge = installBridge(list);
        await renderApp();
        await connect(bridge);
        return bridge;
      }

      it('moves a session with right-click → Move to folder group…, saying tmux is untouched', async () => {
        const bridge = await setUp();
        const api = folderRows()[0]!.querySelector<HTMLElement>('.bt-tree__session')!;
        act(() => {
          api.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 5, clientY: 5 }));
        });
        act(() => menuItem('Move to folder group…')?.click());
        const dialog = document.querySelector('.bt-dialog')!;
        expect(dialog.textContent).toContain('tmux cannot change where a session started');
        const choice = [...dialog.querySelectorAll('label')].find((label) => label.textContent === '~/code/web');
        act(() => choice?.querySelector('input')?.click());
        await act(async () => {
          dialogButton('Move')?.click();
          await Promise.resolve();
        });
        expect(labels()).toEqual(['web']);
        expect(inFolder(0)).toEqual(['api', 'web']);
        expect(bridge.calls.filter((call) => call.method === 'folders.set')).toEqual([
          { method: 'folders.set', args: ['web', { moved: { api: '~/code/web' }, extra: [] }] },
        ]);
        expect(tmuxCalls(bridge)).toEqual([]);
        expect(folderRows()[0]!.querySelector('.bt-tree__session .bt-tree__name')?.getAttribute('title')).toContain(
          'tmux says it started in ~/code/api',
        );
      });

      it('moves a session by dragging it onto another folder group', async () => {
        const bridge = await setUp();
        const api = folderRows()[0]!.querySelector<HTMLElement>('.bt-tree__session')!;
        const target = folderRows()[1]!;
        const data = { setData: () => undefined, effectAllowed: 'none', dropEffect: 'none' };
        const drag = (element: HTMLElement, type: string): void => {
          const dragEvent = new Event(type, { bubbles: true, cancelable: true });
          Object.defineProperty(dragEvent, 'dataTransfer', { value: data });
          act(() => {
            element.dispatchEvent(dragEvent);
          });
        };
        drag(api, 'dragstart');
        drag(target, 'dragover');
        expect(target.getAttribute('data-drop-target')).toBe('true');
        drag(target, 'drop');
        expect(labels()).toEqual(['web']);
        expect(folderStore).toEqual({ web: { moved: { api: '~/code/web' }, extra: [] } });
        expect(tmuxCalls(bridge)).toEqual([]);
      });

      it('remembers the move next time, and puts the session back with "Where it started"', async () => {
        folderStore = { web: { moved: { api: '~/code/web' }, extra: [] } };
        await setUp();
        expect(labels()).toEqual(['web']);
        const api = folderRows()[0]!.querySelector<HTMLElement>('.bt-tree__session')!;
        act(() => {
          api.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        });
        act(() => menuItem('Move to folder group…')?.click());
        const back = [...document.querySelectorAll('.bt-dialog label')].find((label) => label.textContent?.startsWith('Where it started'));
        expect(back?.textContent).toBe('Where it started: ~/code/api');
        act(() => back?.querySelector('input')?.click());
        await act(async () => {
          dialogButton('Move')?.click();
          await Promise.resolve();
        });
        expect(labels()).toEqual(['api', 'web']);
        expect(folderStore).toEqual({ web: { moved: {}, extra: [] } });
      });

      it('makes an empty group from the host menu, and removes it again from its own menu', async () => {
        const bridge = await setUp();
        press(row('web'), 'ContextMenu');
        act(() => menuItem('New folder group…')?.click());
        const dialog = document.querySelector('.bt-dialog')!;
        expect(dialog.textContent).toContain('Nothing is created on the server');
        const input = dialog.querySelector<HTMLInputElement>('input')!;
        typeInto(input, 'not-a-path');
        act(() => dialogButton('Add folder group')?.click());
        expect(document.querySelector('.bt-dialog [role="alert"]')?.textContent).toContain('starts with ~ or /');
        typeInto(input, '~/code/next/');
        await act(async () => {
          dialogButton('Add folder group')?.click();
          await Promise.resolve();
        });
        expect(labels()).toEqual(['api', 'next', 'web']);
        expect(inFolder(1)).toEqual([]);
        expect(folderStore).toEqual({ web: { moved: {}, extra: ['~/code/next'] } });

        // A group tmux reported cannot be removed; only the empty one the user made.
        act(() => {
          folderRows()[0]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        });
        expect(menuItem('Remove folder group')?.disabled).toBe(true);
        act(() => {
          document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        });
        act(() => {
          folderRows()[1]!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
        });
        await act(async () => {
          menuItem('Remove folder group')?.click();
          await Promise.resolve();
        });
        expect(labels()).toEqual(['api', 'web']);
        expect(folderStore).toEqual({ web: { moved: {}, extra: [] } });
        expect(tmuxCalls(bridge)).toEqual([]);
      });

      it('shows a group the user made even on a host with no sessions yet', async () => {
        folderStore = { web: { moved: {}, extra: ['~/code/next'] } };
        const bridge = installBridge(list);
        await renderApp();
        await connect(bridge);
        expect(labels()).toEqual(['next']);
      });
    });
  });

  it("shows a session's agent hint in words, and none where main could tell none (DESIGN §5)", async () => {
    sessionAnswer = {
      ok: true,
      sessions: [session('$0', 'agent', { agentStatus: 'awaiting-you' }), session('$1', 'unknown')],
    };
    const bridge = installBridge(list);
    await renderApp();
    await connect(bridge);
    const [agent, unknown] = [...row('web').querySelectorAll('.bt-tree__session')];
    expect(agent?.querySelector('.bt-status')?.getAttribute('data-status')).toBe('awaiting-you');
    expect(agent?.textContent).toContain('awaiting you');
    expect(unknown?.querySelector('.bt-status')).toBeNull();
  });

  describe('kept current', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    });
    afterEach(() => {
      vi.useRealTimers();
      Reflect.deleteProperty(document, 'visibilityState');
    });

    const asked = (bridge: Bridge): unknown[][] =>
      bridge.calls.filter((call) => call.method === 'sessions.list').map((call) => call.args);

    it('asks connected hosts again every SESSION_REFRESH_MS — and only connected ones', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'plain')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      expect(asked(bridge)).toEqual([['web']]);
      await act(async () => {
        vi.advanceTimersByTime(SESSION_REFRESH_MS);
        await Promise.resolve();
      });
      expect(asked(bridge)).toEqual([['web'], ['web']]);
    });

    it('a background refresh does not blank the list while it waits', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'plain')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      act(() => {
        vi.advanceTimersByTime(SESSION_REFRESH_MS);
      });
      // Asked, not yet answered: the list on screen is still the last good one.
      expect(sessionNames('web')).toEqual(['plain']);
    });

    it('asks nothing while the window is hidden', async () => {
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
      await act(async () => {
        vi.advanceTimersByTime(SESSION_REFRESH_MS * 3);
        await Promise.resolve();
      });
      expect(asked(bridge)).toEqual([['web']]);
    });
  });

  it.each([
    ['tmux-not-installed', 'tmux is not installed'],
    ['unreadable-output', 'shell startup file'],
    ['timed-out', 'did not answer in time'],
  ] as const)('explains %s on screen', async (problem, words) => {
    sessionAnswer = { ok: false, problem };
    const bridge = installBridge(list);
    await renderApp();
    await connect(bridge);
    expect(row('web').querySelector('.bt-tree__reason')?.textContent).toContain(words);
    expect(row('web').querySelector('.bt-tree__count')?.textContent).toBe('!');
  });

  describe('New session', () => {
    async function openForm(): Promise<Bridge> {
      sessionAnswer = { ok: true, sessions: [session('$0', 'plain')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      // Since 0.1.7 "+ New session" starts one at once; naming it first is in the host's menu.
      press(row('web'), 'ContextMenu');
      act(() =>
        [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')]
          .find((item) => item.textContent === 'New session with a name…')
          ?.click(),
      );
      return bridge;
    }

    function type(value: string): void {
      const input = container.querySelector<HTMLInputElement>('.bt-newsession__input');
      if (input === null) throw new Error('no New session field');
      act(() => {
        // React tracks the value through the native setter; assigning .value directly is invisible to it.
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }

    async function submit(): Promise<void> {
      await act(async () => {
        container.querySelector<HTMLFormElement>('.bt-newsession')?.requestSubmit();
        await Promise.resolve();
      });
    }

    it('is offered only under a connected host', async () => {
      const bridge = installBridge(list);
      await renderApp();
      expect(container.querySelector('.bt-tree__newsession')).toBeNull();
      await connect(bridge);
      expect(row('web').querySelector('.bt-tree__newsession')?.textContent).toContain('New session');
      expect(row('db').querySelector('.bt-tree__newsession')).toBeNull();
    });

    it('starts the session with the host id and the name, and shows the new list', async () => {
      const bridge = await openForm();
      createAnswer = { ok: true, sessions: [session('$0', 'plain'), session('$1', 'dev')] };
      type('dev');
      await submit();
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([
        { method: 'sessions.create', args: ['web', 'dev'] },
      ]);
      expect(sessionNames('web')).toEqual(['plain', 'dev']);
      expect(container.querySelector('.bt-newsession')).toBeNull();
    });

    function typeFolder(value: string): void {
      const input = container.querySelector<HTMLInputElement>('.bt-newsession__folder')!;
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }

    // Owner 2026-12-26: where on the host it starts, typed or picked from the host's folders.
    it('starts it in the folder given, trailing slash trimmed', async () => {
      const bridge = await openForm();
      createAnswer = { ok: true, sessions: [session('$0', 'plain'), session('$1', 'dev', { folder: '/srv/my app' })] };
      type('dev');
      typeFolder('/srv/my app/');
      await submit();
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([
        { method: 'sessions.create', args: ['web', 'dev', '/srv/my app'] },
      ]);
    });

    it.each(['', '~', '  '])('sends no folder for %j, which is the home folder', async (folder) => {
      const bridge = await openForm();
      type('dev');
      typeFolder(folder);
      await submit();
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([{ method: 'sessions.create', args: ['web', 'dev'] }]);
    });

    it.each(['code/app', 'C:\\work', '~/a\u0007b'])('explains why the folder %j is refused and sends nothing', async (folder) => {
      const bridge = await openForm();
      type('dev');
      typeFolder(folder);
      await submit();
      expect(container.querySelector('.bt-newsession__error')?.textContent).toContain('full path');
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([]);
    });

    it('offers the folders the host\'s sessions are in, home first', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'a', { folder: '~/zeta' }), session('$1', 'b', { folder: '~' }), session('$2', 'c', { folder: '/srv/alpha' })] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      press(row('web'), 'ContextMenu');
      act(() =>
        [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === 'New session with a name…')?.click(),
      );
      act(() => container.querySelector<HTMLInputElement>('.bt-newsession__folder')?.click());
      expect([...container.querySelectorAll('.bt-newsession [role="option"]')].map((option) => option.textContent)).toEqual(['~', '/srv/alpha', '~/zeta']);
      void bridge;
    });

    it('says so when the host has no such folder, and keeps the form open', async () => {
      const bridge = await openForm();
      createAnswer = { ok: false, problem: 'no-such-folder' };
      type('dev');
      typeFolder('~/nope');
      await submit();
      expect(container.querySelector('.bt-newsession__error')?.textContent).toBe('there is no such folder on this host, or it cannot be opened');
      expect(container.querySelector('.bt-newsession')).not.toBeNull();
      void bridge;
    });

    it.each(['two words', 'a;b', 'x.y', '-t', 'café', ''])('explains why %j is refused and sends nothing', async (name) => {
      const bridge = await openForm();
      type(name);
      await submit();
      expect(container.querySelector('.bt-newsession__error')?.textContent).toContain('letters, digits');
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([]);
    });

    it('catches a name already on the host before asking', async () => {
      const bridge = await openForm();
      type('plain');
      await submit();
      expect(container.querySelector('.bt-newsession__error')?.textContent).toContain('already exists');
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([]);
    });

    it('says what went wrong when the host refuses, and keeps the form open', async () => {
      await openForm();
      createAnswer = { ok: false, problem: 'tmux-not-installed' };
      type('dev');
      await submit();
      expect(container.querySelector('.bt-newsession__error')?.textContent).toContain('tmux is not installed');
      expect(container.querySelector('.bt-newsession')).not.toBeNull();
    });

    it('closes on Escape without sending anything', async () => {
      const bridge = await openForm();
      type('dev');
      const input = container.querySelector<HTMLInputElement>('.bt-newsession__input');
      act(() => {
        input?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(container.querySelector('.bt-newsession')).toBeNull();
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([]);
    });

    it('is in the host menu too, with Refresh sessions, for the keyboard', async () => {
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      press(row('web'), 'ContextMenu');
      const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      expect(items.map((item) => [item.textContent, item.disabled])).toEqual([
        ['Connect', true],
        ['New session', false],
        ['New session with a name…', false],
        ['Refresh sessions', false],
        // RTM F-27d: a group of the user's own, offered once the host is connected.
        ['New folder group…', false],
        ['Disconnect', false],
        // RTM F-12c: the top host can only go down.
        ['Move up', true],
        ['Move down', false],
      ]);
      await act(async () => {
        items[3]?.click();
        await Promise.resolve();
      });
      expect(bridge.calls.filter((call) => call.method === 'sessions.list')).toHaveLength(2);
    });
  });

  describe('a folder\'s + (owner 2026-12-26)', () => {
    it('starts a session in that folder at once, and opens it', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'session-1', { folder: '~/code/app' })] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      createAnswer = {
        ok: true,
        sessions: [session('$0', 'session-1', { folder: '~/code/app' }), session('$4', 'session-2', { folder: '~/code/app' })],
      };
      const plus = row('web').querySelector<HTMLButtonElement>('.bt-tree__folder .bt-tree__folder-new');
      expect(plus?.getAttribute('aria-label')).toBe('New session in app');
      await act(async () => {
        plus?.click();
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([
        { method: 'sessions.create', args: ['web', 'session-2', '~/code/app'] },
      ]);
      expect(bridge.calls.filter((call) => call.method === 'attach.open')).toEqual([{ method: 'attach.open', args: ['web', '$4'] }]);
      // The folder stays open: the click was the button's, not the row's.
      expect(row('web').querySelector('.bt-tree__folder')?.getAttribute('aria-expanded')).toBe('true');
    });

    it('is not offered on the folder of sessions tmux gave no folder for', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'a', { folder: '~/x' }), session('$1', 'b')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      expect(row('web').querySelectorAll('.bt-tree__folder-new')).toHaveLength(1);
    });
  });

  describe('+ New session: started at once, named later (0.1.7)', () => {
    async function clickPlus(bridge: Bridge): Promise<void> {
      await act(async () => {
        row('web').querySelector<HTMLButtonElement>('.bt-tree__newsession')?.click();
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
      void bridge;
    }

    it('creates the first free session-N and opens it, by the id tmux gave it', async () => {
      sessionAnswer = { ok: true, sessions: [session('$0', 'session-1')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      createAnswer = { ok: true, sessions: [session('$0', 'session-1'), session('$7', 'session-2')] };
      await clickPlus(bridge);
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([
        { method: 'sessions.create', args: ['web', 'session-2'] },
      ]);
      expect(bridge.calls.filter((call) => call.method === 'attach.open')).toEqual([
        { method: 'attach.open', args: ['web', '$7'] },
      ]);
    });

    it('opens nothing when the host refuses, and never sends anything but a plain name', async () => {
      sessionAnswer = { ok: true, sessions: [] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      createAnswer = { ok: false, problem: 'tmux-failed' };
      await clickPlus(bridge);
      expect(bridge.calls.filter((call) => call.method === 'sessions.create')).toEqual([
        { method: 'sessions.create', args: ['web', 'session-1'] },
      ]);
      expect(bridge.calls.filter((call) => call.method === 'attach.open')).toEqual([]);
    });
  });

  describe('renaming a session (0.1.7)', () => {
    async function listed(): Promise<Bridge> {
      sessionAnswer = { ok: true, sessions: [session('$3', 'session-1'), session('$4', 'build')] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      return bridge;
    }

    function typeRename(value: string): void {
      const input = container.querySelector<HTMLInputElement>('.bt-session-rename__input');
      if (input === null) throw new Error('no rename field');
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set?.call(input, value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    }

    async function enter(): Promise<void> {
      await act(async () => {
        container
          .querySelector<HTMLInputElement>('.bt-session-rename__input')
          ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
        for (let i = 0; i < 5; i += 1) await Promise.resolve();
      });
    }

    function openRenameFromMenu(): void {
      const target = row('web').querySelector<HTMLElement>('.bt-tree__session');
      act(() => {
        target?.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
      });
      const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
      // RTM F-27c: Move to folder group… follows Rename….
      expect(items.map((item) => item.textContent)).toEqual(['Open', 'Rename…', 'Move to folder group…']);
      act(() => items[1]?.click());
    }

    it('right-click → Rename… sends the host, tmux\'s id and the new name, and nothing else', async () => {
      const bridge = await listed();
      openRenameFromMenu();
      createAnswer = { ok: true, sessions: [session('$3', 'api'), session('$4', 'build')] };
      typeRename('api');
      await enter();
      expect(bridge.calls.filter((call) => call.method === 'sessions.rename')).toEqual([
        { method: 'sessions.rename', args: ['web', '$3', 'api'] },
      ]);
      expect(container.querySelector('.bt-session-rename__input')).toBeNull();
      expect([...row('web').querySelectorAll('.bt-tree__session .bt-tree__name')].map((n) => n.textContent)).toEqual(['api', 'build']);
      expect(bridge.calls.filter((call) => call.method === 'attach.open')).toEqual([]);
    });

    it.each(['two words', 'a;b', '-t', 'café'])('says why %j is refused and sends nothing', async (name) => {
      const bridge = await listed();
      openRenameFromMenu();
      typeRename(name);
      await enter();
      expect(bridge.calls.filter((call) => call.method === 'sessions.rename')).toEqual([]);
      expect(container.querySelector('.bt-session-rename__error')?.textContent).toContain('letters, digits');
    });

    it('catches a name another session already has before asking', async () => {
      const bridge = await listed();
      openRenameFromMenu();
      typeRename('build');
      await enter();
      expect(bridge.calls.filter((call) => call.method === 'sessions.rename')).toEqual([]);
      expect(container.querySelector('.bt-session-rename__error')).not.toBeNull();
    });

    it('keeps the old name on Escape, sending nothing', async () => {
      const bridge = await listed();
      openRenameFromMenu();
      typeRename('other');
      act(() => {
        container
          .querySelector<HTMLInputElement>('.bt-session-rename__input')
          ?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      });
      expect(bridge.calls.filter((call) => call.method === 'sessions.rename')).toEqual([]);
      expect(row('web').querySelector('.bt-tree__session .bt-tree__name')?.textContent).toBe('session-1');
    });

    it('F2 on a session row renames it too', async () => {
      await listed();
      const target = row('web').querySelector<HTMLElement>('.bt-tree__session');
      if (target === null) throw new Error('no session row');
      press(target, 'F2');
      expect(container.querySelector('.bt-session-rename__input')).not.toBeNull();
    });
  });

  describe('picking a session (phase 4)', () => {
    it('asks main to attach that session, by its tmux id, on that host — and nothing else', async () => {
      sessionAnswer = { ok: true, sessions: [session('$4', 'tab\\tname', { windows: 3 })] };
      const bridge = installBridge(list);
      await renderApp();
      await connect(bridge);
      await act(async () => {
        row('web').querySelector<HTMLElement>('.bt-tree__session')?.click();
        await Promise.resolve();
      });
      expect(bridge.calls.filter((call) => call.method.startsWith('attach.'))).toEqual([
        { method: 'attach.open', args: ['web', '$4'] },
      ]);
      // test/renderer/attach.test.ts follows it from here.
    });
  });
});

describe('the sidebar order (RTM F-12c)', () => {
  const list: HostList = {
    configProblem: null,
    choice: 'all',
    sort: 'own',
    hosts: [summary('web'), summary('db'), summary('build')],
  };
  const drawnNames = (): string[] =>
    [...container.querySelectorAll('.bt-tree__host > .bt-tree__row .bt-tree__name, .bt-tree__host .bt-tree__name')]
      .filter((node) => node.closest('.bt-tree__session') === null)
      .map((node) => node.textContent ?? '');

  function pressAlt(element: HTMLElement, key: string): void {
    act(() => {
      element.focus();
    });
    act(() => {
      element.dispatchEvent(new KeyboardEvent('keydown', { key, altKey: true, bubbles: true }));
    });
  }

  it('moves a host with Alt+Down, and saves every host id in the new order', async () => {
    const bridge = installBridge(list);
    await renderApp();
    expect(drawnNames()).toEqual(['web', 'db', 'build']);
    await act(async () => {
      pressAlt(row('web'), 'ArrowDown');
      await Promise.resolve();
    });
    expect(drawnNames()).toEqual(['db', 'web', 'build']);
    expect(bridge.calls.filter((call) => call.method === 'setOrder')).toEqual([{ method: 'setOrder', args: [['db', 'web', 'build']] }]);
  });

  it('moves a host from its right-click menu', async () => {
    const bridge = installBridge(list);
    await renderApp();
    act(() => {
      row('build').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
    });
    const moveUp = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find((item) => item.textContent === 'Move up');
    await act(async () => {
      moveUp?.click();
      await Promise.resolve();
    });
    expect(drawnNames()).toEqual(['web', 'build', 'db']);
    expect(bridge.calls.some((call) => call.method === 'setOrder')).toBe(true);
  });

  /** Chooses in the Sort menu, as a person does: React listens for the change event. */
  async function chooseSort(value: HostSort): Promise<HTMLSelectElement> {
    const select = container.querySelector<HTMLSelectElement>('.bt-host-sort__select');
    if (select === null) throw new Error('no Sort menu');
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')?.set?.call(select, value);
      select.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });
    return select;
  }

  it('has a Sort menu instead of the Connected first switch (owner 2026-12-27)', async () => {
    installBridge(list);
    await renderApp();
    expect(container.querySelector('.bt-connected-first')).toBeNull();
    const select = container.querySelector<HTMLSelectElement>('.bt-host-sort__select');
    expect(select?.value).toBe('own');
    expect([...(select?.options ?? [])].map((option) => option.textContent)).toEqual(['Your order', 'Connected first', 'Name A–Z']);
    expect(select?.closest('label')?.textContent).toContain('Sort');
  });

  it('lists connected hosts first when asked, but not while the pointer is over the list', async () => {
    const bridge = installBridge(list);
    await renderApp();
    const sidebar = container.querySelector<HTMLElement>('.bt-sidebar');
    const select = await chooseSort('connected');
    expect(bridge.calls.filter((call) => call.method === 'setSort')).toEqual([{ method: 'setSort', args: ['connected'] }]);
    expect(select.value).toBe('connected');

    // The user is on the list: build connects, and stays where it is under the cursor.
    act(() => {
      sidebar?.dispatchEvent(new PointerEvent('pointerover', { bubbles: true }));
    });
    act(() => {
      bridge.push({ id: 'build', state: 'connected', reason: null, failedHop: null });
    });
    expect(drawnNames()).toEqual(['web', 'db', 'build']);

    // Pointer and focus gone: now it is first, with a line above the hosts not connected.
    act(() => {
      sidebar?.dispatchEvent(new PointerEvent('pointerout', { bubbles: true }));
      select.blur();
    });
    expect(drawnNames()).toEqual(['build', 'web', 'db']);
    expect(row('web').getAttribute('data-group-start')).toBe('not-connected');
    // The saved order is untouched: sorting only changes what is drawn.
    expect(bridge.calls.some((call) => call.method === 'setOrder')).toBe(false);
  });

  it('sorts by name A to Z, where Move up and Move down have nothing to do, and back to your order', async () => {
    const bridge = installBridge(list);
    await renderApp();
    await chooseSort('name');
    expect(drawnNames()).toEqual(['build', 'db', 'web']);
    act(() => {
      row('db').dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
    });
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    for (const label of ['Move up', 'Move down']) {
      const item = items.find((each) => each.textContent === label);
      expect(item === undefined || item.disabled || item.getAttribute('aria-disabled') === 'true', label).toBe(true);
    }
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });
    await act(async () => {
      pressAlt(row('db'), 'ArrowDown');
      await Promise.resolve();
    });
    expect(drawnNames()).toEqual(['build', 'db', 'web']);
    expect(bridge.calls.some((call) => call.method === 'setOrder')).toBe(false);

    await chooseSort('own');
    expect(drawnNames()).toEqual(['web', 'db', 'build']);
  });

  it('opens sorted as it was left', async () => {
    installBridge({ ...list, sort: 'name' });
    await renderApp();
    expect(container.querySelector<HTMLSelectElement>('.bt-host-sort__select')?.value).toBe('name');
    expect(drawnNames()).toEqual(['build', 'db', 'web']);
  });
});

describe('the Hosts column width (RTM F-12c)', () => {
  const list: HostList = { configProblem: null, choice: 'all', sort: 'own', hosts: [summary('web')] };

  it('widens and narrows from the keyboard, is remembered, and Home puts the usual width back', async () => {
    window.localStorage.clear();
    installBridge(list);
    await renderApp();
    const app = container.querySelector<HTMLElement>('.bt-app');
    const edge = container.querySelector<HTMLElement>('[role="separator"]');
    expect(app?.getAttribute('data-sidebar-width')).toBe('usual');
    press(edge as HTMLElement, 'ArrowRight');
    expect(app?.getAttribute('data-sidebar-width')).toBe('custom');
    expect(app?.style.getPropertyValue('--bt-sidebar-width')).toBe('288px');
    expect(edge?.getAttribute('aria-valuenow')).toBe('288');
    expect(window.localStorage.getItem('belayterm.sidebarWidth')).toBe('288');
    press(edge as HTMLElement, 'Home');
    expect(app?.getAttribute('data-sidebar-width')).toBe('usual');
    expect(window.localStorage.getItem('belayterm.sidebarWidth')).toBeNull();
  });
});
