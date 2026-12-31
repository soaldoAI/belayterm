/**
 * The Settings page: every connection's details, read from main, the appearance switch,
 * which main owns, and the update notice with its switch. Runs the real App against a recorded stand-in for `window.belayterm`.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AdoptHostResult, Appearance, BelaytermApi, BridgeConnectResult, BridgeState, EditHostResult, HostList, HostStateEvent, HostSummary, MainEvent, NewHost, SystemUsage, UpdateCheckResult, UpdateState } from '@shared/ipc';

import { BRIDGE_COPIES } from '@shared/ipc';

import { App } from '../../src/renderer/App';
import { METER_REFRESH_MS } from '../../src/renderer/components/SystemMeter';
import { AGENTS } from '../../src/renderer/components/AgentBridgeSettings';
import { applyChoice } from '../helpers/host-choice-fake';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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

const DB_FIELDS: NewHost = {
  template: 'jump',
  alias: 'db',
  hostName: '10.0.0.5',
  user: 'postgres',
  port: null,
  identityFile: null,
  jumpHost: 'bastion',
  region: null,
  profile: null,
  project: null,
  zone: null,
};

const HOSTS: HostList = {
  configProblem: null,
  choice: 'all', sort: 'own',
  hosts: [
    // One of the user's own, which belayterm could copy: its Edit copies it first.
    summary('web', { port: 2222, keyFiles: ['id_ed25519'], state: 'connected', adoptable: true }),
    summary('db', { address: '10.0.0.5', user: 'postgres', jumpHosts: ['bastion', 'inner'], editable: true, alsoInOwnConfig: true }),
    summary('cloud', { usesProxyCommand: true, state: 'failed', reason: 'proxy-command-failed' }),
  ],
};

interface Harness {
  setCalls: unknown[][];
  getCalls: number;
  /** What main would answer `getAppearance` with next. */
  mainAppearance: Appearance;
  /** What main would answer `getUpdates` with next. */
  mainUpdates: UpdateState;
  updateSwitches: unknown[][];
  updateOpens: unknown[][];
  /** What main would answer `checkUpdates` with next, and how often it was asked. */
  checkResult: UpdateCheckResult;
  checks: number;
  menu(command: MainEvent): void;
  /** Host calls the Settings page made: setShown, connect, disconnect. */
  hostCalls: { method: string; args: unknown[] }[];
  /** Pushes a host state change, as main does. */
  hostState(event: HostStateEvent): void;
  /** What main answers saveEdit and remove with. */
  editAnswer: EditHostResult;
  adoptAnswer: AdoptHostResult;
  /** The agent bridge as main has it; every call the page made to it. */
  bridge: BridgeState;
  bridgeCalls: { method: string; args: unknown[] }[];
  connectAnswer: BridgeConnectResult;
  /** Needs attention's notification switches as main has them; every set the page made. */
  attention: { needs: boolean; done: boolean };
  attentionSets: unknown[][];
  /** The CPU and memory meter: its switch, what main measures, how often it was asked. */
  meter: { shown: boolean; usage: SystemUsage; asked: number };
}

let container: HTMLDivElement;
let root: Root;
let harness: Harness;

function install(): Harness {
  const menuHandlers = new Set<(command: MainEvent) => void>();
  const stateHandlers = new Set<(event: HostStateEvent) => void>();
  let list = structuredClone(HOSTS);
  const h: Harness = {
    setCalls: [],
    getCalls: 0,
    mainAppearance: 'dark',
    mainUpdates: { enabled: true, available: null, download: { phase: 'idle' } },
    updateSwitches: [],
    updateOpens: [],
    checkResult: { outcome: 'current', available: null },
    hostCalls: [],
    editAnswer: { ok: true },
    adoptAnswer: { ok: true },
    bridge: { enabled: false, running: false, port: 41923, problem: null, tokenKept: 'keychain', allowedAgents: 0 },
    bridgeCalls: [],
    connectAnswer: { ok: true },
    attention: { needs: true, done: false },
    attentionSets: [],
    meter: { shown: true, usage: { cpuPercent: 12, memoryUsedKb: 6 * 1024 * 1024, memoryTotalKb: 16 * 1024 * 1024 }, asked: 0 },
    hostState: (event) => {
      act(() => {
        for (const handler of stateHandlers) handler(event);
      });
    },
    checks: 0,
    menu(command) {
      act(() => menuHandlers.forEach((handler) => handler(command)));
    },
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
      paste: () => undefined,
      resolveClose: () => undefined,
      setSessionMenu: () => undefined,
    },
    onMenuCommand: (handler) => {
      menuHandlers.add(handler);
      return () => menuHandlers.delete(handler);
    },
    bridge: {
      get: () => Promise.resolve(structuredClone(h.bridge)),
      set: (enabled: boolean) => {
        h.bridgeCalls.push({ method: 'set', args: [enabled] });
        h.bridge = { ...h.bridge, enabled, running: enabled };
        return Promise.resolve(structuredClone(h.bridge));
      },
      copy: (which) => {
        h.bridgeCalls.push({ method: 'copy', args: [which] });
        return Promise.resolve();
      },
      connect: (which) => {
        h.bridgeCalls.push({ method: 'connect', args: [which] });
        h.bridge = { ...h.bridge, enabled: true, running: true };
        return Promise.resolve(h.connectAnswer);
      },
      newToken: () => {
        h.bridgeCalls.push({ method: 'newToken', args: [] });
        return Promise.resolve(structuredClone(h.bridge));
      },
    },
    // Settings → AI has its own tests (ai-settings.test.ts); here it never answers.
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
      open: () => new Promise(() => undefined),
      detach: () => Promise.resolve(),
      input: () => Promise.resolve(),
      resize: () => Promise.resolve(),
      fitHere: () => Promise.resolve(),
      selectWindow: () => Promise.resolve(),
      newWindow: () => Promise.resolve(),
      killWindow: () => Promise.resolve(),
      killSession: () => Promise.resolve(),
      renameWindow: () => Promise.resolve(),
      setJournal: () => Promise.resolve(),
      windowFolder: () => Promise.resolve(null),
      pasteImage: () => Promise.resolve({ ok: false as const, problem: 'no-image' as const }),
      dropImage: () => Promise.resolve({ ok: false as const, problem: 'not-image' as const }),
      openLink: () => Promise.resolve('refused' as const),
      onEvent: () => () => undefined,
    },
    hosts: {
      list: () => Promise.resolve(structuredClone(list)),
      setOrder: () => Promise.reject(new Error('not in this test')),
      setSort: () => Promise.reject(new Error('not in this test')),
      setShown: (choice) => {
        h.hostCalls.push({ method: 'setShown', args: [choice] });
        list = applyChoice(list, choice);
        return Promise.resolve(structuredClone(list));
      },
      connect: (...args: unknown[]) => {
        h.hostCalls.push({ method: 'connect', args });
        return Promise.resolve();
      },
      disconnect: (...args: unknown[]) => {
        h.hostCalls.push({ method: 'disconnect', args });
        return Promise.resolve();
      },
      onState: (handler) => {
        stateHandlers.add(handler);
        return () => stateHandlers.delete(handler);
      },
      previewNew: () => Promise.resolve({ ok: false, errors: {} }),
      addNew: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      parsePasted: () => Promise.resolve({ ok: false, problem: 'not in this test' }),
      // RTM F-12b: 'db' is the one host belayterm added, so the only one it can edit.
      getEditable: (id) => Promise.resolve(id === 'db' ? structuredClone(DB_FIELDS) : null),
      previewEdit: (_id, host) =>
        Promise.resolve({ ok: true, text: `Host ${host.alias}\n    HostName ${host.hostName}\n    User ${host.user}\n`, addsInclude: false }),
      saveEdit: (...args: unknown[]) => {
        h.hostCalls.push({ method: 'saveEdit', args });
        return Promise.resolve(h.editAnswer);
      },
      remove: (...args: unknown[]) => {
        h.hostCalls.push({ method: 'remove', args });
        return Promise.resolve(h.editAnswer);
      },
      adopt: (...args: unknown[]) => {
        h.hostCalls.push({ method: 'adopt', args });
        return Promise.resolve(h.adoptAnswer);
      },
      lookUpHostKey: () => Promise.resolve(null),
      trustHostKey: () => Promise.resolve(false),
      useDefaultKey: () => Promise.resolve({ ok: false as const, problem: 'cancelled' as const }),
    },
    sessions: {
      list: () => Promise.resolve({ ok: true, sessions: [] }),
      create: () => Promise.resolve({ ok: true, sessions: [] }),
      rename: () => Promise.resolve({ ok: true as const, sessions: [] }),
    },
    settings: {
      getAppearance: () => {
        h.getCalls += 1;
        return Promise.resolve(h.mainAppearance);
      },
      setAppearance: (...args: unknown[]) => {
        h.setCalls.push(args);
        h.mainAppearance = args[0] as Appearance;
        return Promise.resolve();
      },
      getUpdates: () => Promise.resolve(structuredClone(h.mainUpdates)),
      setUpdateCheck: (...args: unknown[]) => {
        h.updateSwitches.push(args);
        h.mainUpdates = { enabled: args[0] as boolean, available: null, download: { phase: 'idle' } };
        return Promise.resolve();
      },
      openUpdate: (...args: unknown[]) => {
        h.updateOpens.push(args);
        return Promise.resolve();
      },
      checkUpdates: (...args: unknown[]) => {
        expect(args).toEqual([]);
        h.checks += 1;
        return Promise.resolve(structuredClone(h.checkResult));
      },
      getAttention: () => Promise.resolve({ ...h.attention }),
      getSystemMeter: () => Promise.resolve(h.meter.shown),
      setSystemMeter: (on: boolean) => {
        h.meter.shown = on;
        return Promise.resolve(on);
      },
      getSystemUsage: () => {
        h.meter.asked += 1;
        return Promise.resolve(h.meter.shown ? h.meter.usage : null);
      },
      setAttention: (...args: unknown[]) => {
        h.attentionSets.push(args);
        const [which, on] = args as ['needs' | 'done', boolean];
        h.attention = { ...h.attention, [which]: on };
        return Promise.resolve({ ...h.attention });
      },
    },
  };
  (window as { belayterm?: BelaytermApi }).belayterm = api;
  return h;
}

/** Lets the bridge's promises settle and React commit what they set. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await act(() => Promise.resolve());
  }
}

beforeEach(async () => {
  harness = install();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() => root.render(createElement(App)));
  await settle();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: BelaytermApi }).belayterm;
});

const settingsButton = (): HTMLButtonElement =>
  container.querySelector<HTMLButtonElement>('.bt-settings-button')!;
const dialog = (): HTMLElement | null => container.querySelector('.bt-dialog--wide');
const segment = (value: Appearance): HTMLButtonElement =>
  dialog()!.querySelector<HTMLButtonElement>(`.bt-settings__segment[data-value="${value}"]`)!;
const rowCells = (alias: string): string[] =>
  [...dialog()!.querySelectorAll(`tr[data-host="${alias}"] > *`)].map((cell) => cell.textContent?.trim() ?? '');

async function openFromSidebar(): Promise<void> {
  act(() => settingsButton().click());
  await settle();
}

describe('opening Settings', () => {
  it('opens from the sidebar button', async () => {
    expect(dialog()).toBeNull();
    await openFromSidebar();
    expect(dialog()?.textContent).toContain('Settings');
  });

  it('opens from File → Preferences… (menu:showSettings)', async () => {
    harness.menu('menu:showSettings');
    await settle();
    expect(dialog()).not.toBeNull();
  });

  it('closes with Done', async () => {
    await openFromSidebar();
    const done = [...dialog()!.querySelectorAll('button')].find((button) => button.textContent === 'Done')!;
    act(() => done.click());
    expect(dialog()).toBeNull();
  });
});

describe('connections', () => {
  it('lists every host from the config, in the order main gave them', async () => {
    await openFromSidebar();
    const aliases = [...dialog()!.querySelectorAll('tbody tr')].map((row) => row.getAttribute('data-host'));
    expect(aliases).toEqual(['web', 'db', 'cloud']);
  });

  it('shows address, user, port, route, key and status for each', async () => {
    await openFromSidebar();
    // 0.1.10 added the Show box (first, no text) and the Test button (last); 0.1.11 Edit on the user's own hosts too.
    expect(rowCells('web')).toEqual(['', 'web', 'web.example.com', 'alice', '2222', 'Direct', 'id_ed25519', '● connected', 'TestEdit']);
    expect(rowCells('db').slice(2, 6)).toEqual(['10.0.0.5', 'postgres', '22', 'Via bastion → inner']);
    expect(rowCells('db')[6]).toBe('Any key in the agent');
    expect(rowCells('cloud')[5]).toBe('Proxy command');
  });

  it('says why a failed host failed, as the sidebar does', async () => {
    await openFromSidebar();
    const status = dialog()!.querySelector<HTMLElement>('tr[data-host="cloud"] .bt-settings__status')!;
    expect(status.dataset['state']).toBe('failed');
    expect(status.title).not.toBe('');
  });
});

// RTM F-57: Help → belayterm Guide and Help → Keyboard Shortcuts, plus File → New Host….
describe('the guide', () => {
  const guide = (): HTMLElement | null =>
    [...document.querySelectorAll<HTMLElement>('.bt-dialog')].find((node) => node.querySelector('.bt-guide') !== null) ?? null;
  const page = (): string => guide()?.querySelector<HTMLElement>('.bt-guide__page')?.dataset['section'] ?? '';
  const topics = (): string[] => [...(guide()?.querySelectorAll('.bt-guide__topic') ?? [])].map((node) => node.textContent ?? '');
  function search(text: string): void {
    act(() => {
      const box = guide()!.querySelector<HTMLInputElement>('.bt-guide__search')!;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, text);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('opens from the menu at the start, and from the sidebar link', async () => {
    harness.menu('menu:showGuide');
    await settle();
    expect(page()).toBe('start');
    act(() => [...guide()!.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Done')!.click());
    expect(guide()).toBeNull();
    act(() => container.querySelector<HTMLButtonElement>('.bt-guide-button')!.click());
    expect(page()).toBe('start');
  });

  it('opens at the shortcuts, written for this keyboard', async () => {
    harness.menu('menu:showShortcuts');
    await settle();
    expect(page()).toBe('shortcuts');
    // jsdom's user agent is not a Mac's: Ctrl, and F1 for the guide.
    const text = guide()!.querySelector('.bt-guide__page')!.textContent ?? '';
    expect(text).toContain('Ctrl+Shift+D');
    expect(text).toContain('F1');
    expect(text).not.toContain('⌘');
  });

  it('searches, and says so when nothing matches', async () => {
    harness.menu('menu:showGuide');
    await settle();
    search('journal');
    expect(topics()).toContain('Journal: a record of what happened');
    expect(page()).toBe('journal');
    expect(guide()!.textContent).toContain('.belayterm/journal');
    search('zzz-not-a-word');
    expect(topics()).toEqual([]);
    expect(guide()!.textContent).toContain('Nothing in the guide matches');
  });

  it('File → New Host… opens Add host', async () => {
    harness.menu('menu:addHost');
    await settle();
    expect(document.querySelector('.bt-addhost')).not.toBeNull();
  });
});

// RTM F-12b: Edit, for hosts belayterm added; the others are edited in ~/.ssh/config itself.
describe('Connections: Make editable (owner 2026-12-26)', () => {
  const adoptButton = (alias: string): HTMLButtonElement | null =>
    dialog()?.querySelector<HTMLButtonElement>(`tr[data-host="${alias}"] .bt-settings__adopt`) ?? null;

  it('is offered on a host of the user\'s own that belayterm can copy, and nowhere else', async () => {
    await openFromSidebar();
    expect(adoptButton('web')?.textContent).toBe('Edit');
    expect(adoptButton('web')?.getAttribute('aria-label')).toBe('Edit web');
    expect(adoptButton('db')).toBeNull();
    expect(adoptButton('cloud')).toBeNull();
  });

  it('asks main by the host id alone, then opens the edit form for it', async () => {
    harness.adoptAnswer = { ok: true };
    await openFromSidebar();
    await act(async () => {
      adoptButton('web')!.click();
      await Promise.resolve();
    });
    expect(harness.hostCalls.filter((call) => call.method === 'adopt')).toEqual([{ method: 'adopt', args: ['web'] }]);
    expect(dialog()!.querySelector('tr[data-host="web"] [role="status"]')).toBeNull();
  });

  it('says why when it could not, and nothing when the user cancelled', async () => {
    harness.adoptAnswer = { ok: false, problem: 'not-adoptable' };
    await openFromSidebar();
    await act(async () => {
      adoptButton('web')!.click();
      await Promise.resolve();
    });
    expect(dialog()!.querySelector('tr[data-host="web"] [role="status"]')?.textContent).toBe(
      'Not copied: this entry changed, or uses settings belayterm cannot edit.',
    );
    harness.adoptAnswer = { ok: false, problem: 'cancelled' };
    await act(async () => {
      adoptButton('web')!.click();
      await Promise.resolve();
    });
    expect(dialog()!.querySelector('tr[data-host="web"] [role="status"]')).toBeNull();
  });

  it('marks an editable host that is also in the user\'s own config, and no other', async () => {
    await openFromSidebar();
    expect(dialog()!.querySelector('tr[data-host="db"] .bt-settings__also')?.textContent?.trim()).toBe('also in your ~/.ssh/config');
    expect(dialog()!.querySelector('tr[data-host="web"] .bt-settings__also')).toBeNull();
  });
});

describe('Connections: editing a host belayterm added', () => {
  const editButton = (alias: string): HTMLButtonElement | null =>
    dialog()?.querySelector<HTMLButtonElement>(`tr[data-host="${alias}"] .bt-settings__edit`) ?? null;
  const editDialog = (): HTMLElement | null =>
    [...document.querySelectorAll<HTMLElement>('.bt-dialog')].find((node) => node.querySelector('.bt-addhost') !== null) ?? null;
  const footerButton = (label: string): HTMLButtonElement | undefined =>
    [...(editDialog()?.querySelectorAll<HTMLButtonElement>('button') ?? [])].find((button) => button.textContent === label);
  const input = (field: string): HTMLInputElement => editDialog()!.querySelector<HTMLInputElement>(`input[data-field="${field}"]`)!;
  async function openEdit(): Promise<void> {
    await openFromSidebar();
    act(() => editButton('db')!.click());
    await settle();
  }
  function type(field: string, value: string): void {
    act(() => {
      const box = input(field);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(box, value);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it('offers Edit only on the hosts belayterm added', async () => {
    await openFromSidebar();
    expect(editButton('db')).not.toBeNull();
    expect(editButton('web')).toBeNull();
    expect(editButton('cloud')).toBeNull();
    // Owner 2026-12-26: the others are not a dead end; Make editable is how they get Edit.
    expect(dialog()!.textContent).toContain('first asks to copy it into its own file');
  });

  it('opens the form filled in from main, and saves the changed fields', async () => {
    await openEdit();
    expect(editDialog()!.textContent).toContain('Edit db');
    expect(input('hostName').value).toBe('10.0.0.5');
    expect(input('jumpHost').value).toBe('bastion');
    // No "ask an AI" in an edit: the fields are already the host's own.
    expect(editDialog()!.querySelector('.bt-addhost__ai')).toBeNull();
    type('user', 'admin');
    // The form asks main for its preview 150 ms after the last keystroke.
    await act(() => new Promise((resolve) => setTimeout(resolve, 200)));
    await settle();
    await act(async () => {
      footerButton('Save…')!.click();
      await Promise.resolve();
    });
    expect(harness.hostCalls.at(-1)).toEqual({ method: 'saveEdit', args: ['db', { ...DB_FIELDS, user: 'admin' }] });
    await settle();
    // Back to Settings once saved.
    expect(editDialog()).toBeNull();
    expect(dialog()).not.toBeNull();
  });

  it('removes, through main', async () => {
    await openEdit();
    await act(async () => {
      footerButton('Remove host…')!.click();
      await Promise.resolve();
    });
    expect(harness.hostCalls.at(-1)).toEqual({ method: 'remove', args: ['db'] });
  });

  it('says why when main would not, and keeps the form open', async () => {
    harness.editAnswer = { ok: false, problem: 'connected' };
    await openEdit();
    await act(async () => {
      footerButton('Remove host…')!.click();
      await Promise.resolve();
    });
    expect(editDialog()!.textContent).toContain('Disconnect this host first');
    harness.editAnswer = { ok: false, problem: 'cancelled' };
    await act(async () => {
      footerButton('Save…')!.click();
      await Promise.resolve();
    });
    expect(editDialog()).not.toBeNull();
  });
});

// RTM F-12 / F-12a: what the sidebar shows, and Test, in Settings → Connections.
describe('Connections: show and test', () => {
  const rowOf = (alias: string): HTMLElement => dialog()!.querySelector<HTMLElement>(`tr[data-host="${alias}"]`)!;
  const status = (alias: string): HTMLElement => rowOf(alias).querySelector<HTMLElement>('.bt-settings__status')!;
  const toolbarButton = (label: string): HTMLButtonElement | undefined =>
    [...dialog()!.querySelectorAll<HTMLButtonElement>('.bt-settings__toolbar button')].find((b) => b.textContent === label);
  const sidebarHosts = (): string[] =>
    [...container.querySelectorAll('.bt-tree__host > .bt-tree__row .bt-tree__name')].map((node) => node.textContent ?? '');

  it('unticking Show hides the host from the sidebar, and Show all brings it back', async () => {
    await openFromSidebar();
    await act(async () => {
      rowOf('db').querySelector<HTMLInputElement>('input[type="checkbox"]')!.click();
      await Promise.resolve();
    });
    expect(harness.hostCalls.at(-1)).toEqual({ method: 'setShown', args: [{ aliases: ['web', 'cloud'] }] });
    expect(sidebarHosts()).toEqual(['web', 'cloud']);
    expect(rowOf('db').dataset['shown']).toBe('false');
    expect(dialog()!.textContent).toContain('Showing 2 of 3');
    await act(async () => {
      toolbarButton('Show all')!.click();
      await Promise.resolve();
    });
    expect(harness.hostCalls.at(-1)).toEqual({ method: 'setShown', args: [{ all: true }] });
    expect(sidebarHosts()).toEqual(['web', 'db', 'cloud']);
  });

  it('Test on a working host logs in, says it works, and logs out again', async () => {
    await openFromSidebar();
    act(() => rowOf('db').querySelector<HTMLButtonElement>('.bt-settings__test')!.click());
    expect(harness.hostCalls).toEqual([{ method: 'connect', args: ['db'] }]);
    expect(status('db').textContent).toContain('testing');
    harness.hostState({ id: 'db', state: 'connecting', reason: null, failedHop: null });
    harness.hostState({ id: 'db', state: 'connected', reason: null, failedHop: null });
    expect(status('db').dataset['test']).toBe('ok');
    expect(status('db').textContent).toContain('Works');
    expect(harness.hostCalls.at(-1)).toEqual({ method: 'disconnect', args: ['db'] });
  });

  it('Test on a failing host says why, in words, and leaves nothing to disconnect', async () => {
    await openFromSidebar();
    act(() => rowOf('db').querySelector<HTMLButtonElement>('.bt-settings__test')!.click());
    harness.hostState({ id: 'db', state: 'connecting', reason: null, failedHop: null });
    harness.hostState({ id: 'db', state: 'offline', reason: 'refused', failedHop: null });
    expect(status('db').dataset['test']).toBe('failed');
    expect(status('db').textContent?.length).toBeGreaterThan(10);
    expect(harness.hostCalls.some((call) => call.method === 'disconnect')).toBe(false);
  });

  it('Test on a host already connected says so, and does not disconnect it', async () => {
    await openFromSidebar();
    act(() => rowOf('web').querySelector<HTMLButtonElement>('.bt-settings__test')!.click());
    expect(status('web').dataset['test']).toBe('ok');
    expect(harness.hostCalls).toEqual([]);
  });

  it('Test all tests the hosts not yet connected, a few at a time', async () => {
    await openFromSidebar();
    await act(async () => {
      toolbarButton('Test all')!.click();
      await Promise.resolve();
    });
    await settle();
    expect(harness.hostCalls.filter((call) => call.method === 'connect').map((call) => call.args[0])).toEqual(['db', 'cloud']);
    expect(status('web').dataset['test']).toBe('ok');
  });
});

describe('appearance', () => {
  it("shows the appearance main has in force, and only that one as chosen", async () => {
    harness.mainAppearance = 'light';
    await openFromSidebar();
    expect(segment('light').getAttribute('aria-checked')).toBe('true');
    expect(segment('dark').getAttribute('aria-checked')).toBe('false');
    expect(segment('system').getAttribute('aria-checked')).toBe('false');
  });

  it('asks main to change it, with the one word and nothing else, then shows what main reports', async () => {
    await openFromSidebar();
    act(() => segment('light').click());
    await settle();
    expect(harness.setCalls).toEqual([['light']]);
    expect(segment('light').getAttribute('aria-checked')).toBe('true');
  });

  it('follows a change made from View → Appearance while the page is open', async () => {
    await openFromSidebar();
    expect(segment('dark').getAttribute('aria-checked')).toBe('true');
    harness.mainAppearance = 'system';
    harness.menu('menu:appearanceChanged');
    await settle();
    expect(segment('system').getAttribute('aria-checked')).toBe('true');
  });

  it('does not ask main for it until Settings is opened', () => {
    expect(harness.getCalls).toBe(0);
  });
});

describe('the update notice', () => {
  const notice = (): HTMLElement | null => container.querySelector('.bt-update');
  const button = (label: string): HTMLButtonElement =>
    [...notice()!.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!;

  async function announce(version: string): Promise<void> {
    harness.mainUpdates = { enabled: true, available: version, download: { phase: 'idle' } };
    harness.menu('menu:updatesChanged');
    await settle();
  }

  it('shows nothing while main has found nothing newer', () => {
    expect(notice()).toBeNull();
  });

  it("appears when main says a newer version exists, and names it", async () => {
    await announce('0.1.6');
    expect(notice()?.textContent).toContain('belayterm 0.1.6 is available');
  });

  it('asks main to open the download or the notes by a word, never a URL', async () => {
    await announce('0.1.6');
    act(() => button('Download').click());
    act(() => button("What's new").click());
    await settle();
    expect(harness.updateOpens).toEqual([['download'], ['notes']]);
  });

  async function downloadIs(version: string, download: UpdateState['download']): Promise<void> {
    harness.mainUpdates = { enabled: true, available: version, download };
    harness.menu('menu:updatesChanged');
    await settle();
  }

  it('shows the download under way, then offers to open what main saved', async () => {
    await downloadIs('0.1.11', { phase: 'downloading', percent: 42 });
    expect(notice()?.textContent).toContain('Downloading belayterm 0.1.11 — 42%');
    expect(notice()?.querySelector('progress')?.value).toBe(42);
    await downloadIs('0.1.11', { phase: 'ready', fileName: 'belayterm-0.1.11-mac-arm64.dmg' });
    expect(notice()?.textContent).toContain('belayterm-0.1.11-mac-arm64.dmg');
    expect(notice()?.textContent).toContain('belayterm closes so the installer can replace it');
    expect(notice()?.textContent).toContain('Your sessions keep running on your servers');
    act(() => button('Install (closes belayterm)').click());
    await settle();
    expect(harness.updateOpens).toEqual([['open']]);
  });

  // Owner 2026-12-27: Open installer left belayterm running, so the install said it was in use.
  it('says Install closes belayterm on macOS and Windows, and only shows the file on Linux', async () => {
    await downloadIs('0.1.11', { phase: 'ready', fileName: 'belayterm-0.1.11-windows-setup.exe' });
    expect(button('Install (closes belayterm)')).toBeDefined();
    await downloadIs('0.1.12', { phase: 'ready', fileName: 'belayterm-0.1.12-linux-x86_64.AppImage' });
    expect(notice()?.textContent).not.toContain('closes');
    act(() => button('Show in folder').click());
    await settle();
    expect(harness.updateOpens).toEqual([['open']]);
  });

  it('says why a download failed, and offers to try again or use the browser', async () => {
    await downloadIs('0.1.11', { phase: 'failed', reason: 'checksum' });
    expect(notice()?.textContent).toContain("did not match the release's checksum");
    act(() => button('Try again').click());
    act(() => button('Use the browser').click());
    await settle();
    expect(harness.updateOpens).toEqual([['download'], ['browser']]);
  });

  // Main reports every percent; each report must not undo the user's Later.
  it('stays hidden after Later while the download runs, and comes back once it is saved', async () => {
    await downloadIs('0.1.11', { phase: 'downloading', percent: 10 });
    act(() => button('Later').click());
    expect(notice()).toBeNull();
    await downloadIs('0.1.11', { phase: 'downloading', percent: 11 });
    expect(notice()).toBeNull();
    await downloadIs('0.1.11', { phase: 'ready', fileName: 'belayterm-0.1.11-mac-arm64.dmg' });
    expect(notice()).not.toBeNull();
  });

  it('hides on Later, and comes back for a newer version', async () => {
    await announce('0.1.6');
    act(() => button('Later').click());
    expect(notice()).toBeNull();
    await announce('0.1.7');
    expect(notice()?.textContent).toContain('0.1.7');
  });

  it('switches the daily check from Settings, and shows what main then reports', async () => {
    await openFromSidebar();
    const box = (): HTMLInputElement => dialog()!.querySelector<HTMLInputElement>('[aria-labelledby="bt-settings-updates"] .bt-settings__check input')!;
    expect(box().checked).toBe(true);
    act(() => box().click());
    await settle();
    expect(harness.updateSwitches).toEqual([[false]]);
    expect(box().checked).toBe(false);
  });
});

// Owner, 2026-12-23: "in About have an option to update to the new version, and if already
// updated just say you have the new version".
describe('About: is there a newer version?', () => {
  const line = (): HTMLElement | null => container.querySelector('.bt-about__update');
  const button = (label: string): HTMLButtonElement =>
    [...line()!.querySelectorAll('button')].find((candidate) => candidate.textContent === label)!;
  async function openAbout(): Promise<void> {
    harness.menu('menu:showAbout');
    await settle();
  }

  it('checks once on opening, and says so when this is the latest', async () => {
    await openAbout();
    expect(harness.checks).toBe(1);
    expect(line()?.dataset.update).toBe('current');
    expect(line()?.textContent).toContain('You have the latest version');
  });

  it('offers the download, by a word, when a newer version exists', async () => {
    harness.checkResult = { outcome: 'newer', available: '0.1.8' };
    await openAbout();
    expect(line()?.textContent).toContain('belayterm 0.1.8 is available');
    act(() => button('Download 0.1.8').click());
    act(() => button("What's new").click());
    await settle();
    expect(harness.updateOpens).toEqual([['download'], ['notes']]);
  });

  it('shows a version main already found without asking GitHub again', async () => {
    harness.mainUpdates = { enabled: true, available: '0.1.8', download: { phase: 'idle' } };
    harness.menu('menu:updatesChanged');
    await settle();
    await openAbout();
    expect(harness.checks).toBe(0);
    expect(button('Download 0.1.8')).toBeDefined();
  });

  // 0.1.9: a private repository is not a network fault, and must not be described as one.
  it('says when GitHub has no public release, without blaming the connection', async () => {
    harness.checkResult = { outcome: 'unpublished', available: null };
    await openAbout();
    expect(line()?.textContent).toContain('no public release');
    expect(line()?.textContent).not.toContain('Could not reach');
  });

  it('says when GitHub could not be reached, and lets the user try again', async () => {
    harness.checkResult = { outcome: 'failed', available: null };
    await openAbout();
    expect(line()?.textContent).toContain('Could not reach GitHub');
    harness.checkResult = { outcome: 'current', available: null };
    act(() => button('Try again').click());
    await settle();
    expect(harness.checks).toBe(2);
    expect(line()?.dataset.update).toBe('current');
  });

  it('asks nobody by itself when the daily check is switched off: only on Check now', async () => {
    harness.mainUpdates = { enabled: false, available: null, download: { phase: 'idle' } };
    harness.menu('menu:updatesChanged');
    await settle();
    await openAbout();
    expect(harness.checks).toBe(0);
    expect(line()?.textContent).toContain('Automatic update checks are off');
    act(() => button('Check now').click());
    await settle();
    expect(harness.checks).toBe(1);
    expect(line()?.dataset.update).toBe('current');
  });
});

describe('Needs attention (owner 2026-12-27)', () => {
  it('is in the sidebar, and opens from it and from View → Needs Attention', async () => {
    await settle();
    const entry = document.querySelector<HTMLButtonElement>('.bt-attention-entry');
    expect(entry?.textContent).toBe('Nothing needs you');
    act(() => entry!.click());
    await settle();
    expect(document.querySelector('.bt-attention')).not.toBeNull();
    act(() => [...document.querySelectorAll<HTMLButtonElement>('button')].find((b) => b.textContent === 'Done')!.click());
    expect(document.querySelector('.bt-attention')).toBeNull();
    harness.menu('menu:showAttention');
    await settle();
    expect(document.querySelector('.bt-attention')).not.toBeNull();
  });

  it('keeps its notification switches in main', async () => {
    await openFromSidebar();
    const needs = dialog()?.querySelector<HTMLInputElement>('.bt-notify__needs');
    const done = dialog()?.querySelector<HTMLInputElement>('.bt-notify__done');
    expect(needs?.checked).toBe(true);
    expect(done?.checked).toBe(false);
    act(() => done!.click());
    await settle();
    expect(harness.attentionSets).toEqual([['done', true]]);
    expect(dialog()?.querySelector<HTMLInputElement>('.bt-notify__done')?.checked).toBe(true);
  });

  it('puts the agent bridge under Advanced, closed', async () => {
    await openFromSidebar();
    const advanced = dialog()?.querySelector<HTMLDetailsElement>('.bt-settings__advanced');
    expect(advanced?.open).toBe(false);
    expect(advanced?.querySelector('.bt-agent-bridge')).not.toBeNull();
  });
});

describe('the CPU and memory meter (RTM F-27g)', () => {
  const meter = (): HTMLElement | null => container.querySelector('.bt-meter');
  const gauges = (): HTMLElement[] => [...container.querySelectorAll<HTMLElement>('.bt-meter [role="meter"]')];
  const setVisibility = (state: 'visible' | 'hidden'): void => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
    act(() => {
      document.dispatchEvent(new Event('visibilitychange'));
    });
  };

  afterEach(() => {
    Reflect.deleteProperty(document, 'visibilityState');
  });

  it('says whose figures they are, in words a screen reader gets too', () => {
    expect(meter()?.textContent).toBe('This computerCPU 12%Memory 38%');
    expect(meter()?.getAttribute('aria-label')).toBe('This computer');
    expect(gauges().map((gauge) => [gauge.getAttribute('aria-label'), gauge.getAttribute('aria-valuenow')])).toEqual([['CPU', '12'], ['Memory', '38']]);
    expect(gauges()[1]?.title).toBe("6.0 of 16.0 GB of this computer's memory in use");
    // It changes every few seconds: announcing that would drown out everything else.
    expect(meter()?.closest('[aria-live]')).toBeNull();
  });

  it('asks nothing while the window is hidden, and at once when it is back', async () => {
    setVisibility('hidden');
    await settle();
    const asked = harness.meter.asked;
    await act(() => new Promise((resolve) => setTimeout(resolve, METER_REFRESH_MS + 300)));
    expect(harness.meter.asked).toBe(asked);
    harness.meter.usage = { ...harness.meter.usage, cpuPercent: null };
    setVisibility('visible');
    await settle();
    expect(harness.meter.asked).toBe(asked + 1);
    // No CPU figure yet: a dash, never 0%.
    expect(meter()?.textContent).toContain('CPU –');
    expect(gauges().map((gauge) => gauge.getAttribute('aria-label'))).toEqual(['Memory']);
  }, 10_000);

  it('goes, and stops asking, when switched off in Settings', async () => {
    await openFromSidebar();
    const box = dialog()?.querySelector<HTMLInputElement>('.bt-settings__meter');
    expect(box?.checked).toBe(true);
    act(() => box!.click());
    await settle();
    expect(harness.meter.shown).toBe(false);
    expect(meter()).toBeNull();
    expect(dialog()?.querySelector<HTMLInputElement>('.bt-settings__meter')?.checked).toBe(false);
  });
});

describe('the agent bridge (RTM F-48h)', () => {
  it('lists every agent belayterm has a setup for, each with all three steps', () => {
    expect(AGENTS.map((agent) => agent.id)).toEqual([...BRIDGE_COPIES]);
    for (const agent of AGENTS) {
      expect(agent.copyLabel, agent.id).toMatch(/^Copy /);
      expect(agent.paste.length, agent.id).toBeGreaterThan(20);
      expect(agent.ask, agent.id).toContain('while I was away');
    }
  });

  const section = (): HTMLElement | null => dialog()?.querySelector<HTMLElement>('.bt-agent-bridge') ?? null;
  const pick = (id: string): void => {
    const select = section()!.querySelector<HTMLSelectElement>('.bt-agent-bridge__agent')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, id);
      select.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  const button = (name: string): HTMLButtonElement | undefined =>
    [...(section()?.querySelectorAll('button') ?? [])].find((each) => each.textContent === name);

  it('is off at first, and offers nothing to copy until it is on', async () => {
    await openFromSidebar();
    expect(section()?.querySelector<HTMLInputElement>('.bt-agent-bridge__switch')?.checked).toBe(false);
    expect(section()?.textContent).toContain('Off. No program can reach belayterm.');
    expect(button('Copy the Claude Code command')).toBeUndefined();
  });

  it('switches on, says where it listens, and copies through main, never seeing the token', async () => {
    await openFromSidebar();
    act(() => section()!.querySelector<HTMLInputElement>('.bt-agent-bridge__switch')!.click());
    await settle();
    expect(harness.bridgeCalls).toContainEqual({ method: 'set', args: [true] });
    expect(section()?.textContent).toContain('127.0.0.1:41923, for programs on this computer only');
    expect(section()?.textContent).toContain('system keychain');
    // Copy stays, for an agent belayterm cannot find (owner 2026-12-27: Connect comes first).
    act(() => button('Copy the setup instead')!.click());
    await settle();
    expect(section()?.textContent).toContain('Copied. Paste it into a terminal');
    pick('codex');
    act(() => button('Copy the setup instead')!.click());
    await settle();
    expect(section()?.querySelector('.bt-agent-bridge__note')?.textContent).toContain('.codex/config.toml');
    pick('gemini');
    act(() => button('Copy the setup instead')!.click());
    await settle();
    pick('config');
    expect(section()?.querySelector('.bt-agent-bridge__connect')).toBeNull();
    expect(section()?.querySelector('.bt-agent-bridge__ask')?.textContent).toContain('while_away');
    act(() => button('Copy MCP config')!.click());
    await settle();
    expect(harness.bridgeCalls.filter((call) => call.method === 'copy').map((call) => call.args[0])).toEqual(['claude-code', 'codex', 'gemini', 'config']);
    expect(section()?.textContent).toContain('Copied.');
    // The token is never on the page, whatever is picked.
    expect(section()?.innerHTML).not.toMatch(/Bearer/);
    act(() => button('New token')!.click());
    await settle();
    expect(harness.bridgeCalls).toContainEqual({ method: 'newToken', args: [] });
    expect(section()?.textContent).toContain('cut off');
  });

  it('connects an agent in one click, switching the bridge on, and says what to do next', async () => {
    await openFromSidebar();
    expect(section()?.querySelector<HTMLInputElement>('.bt-agent-bridge__switch')?.checked).toBe(false);
    act(() => button('Connect Claude Code')!.click());
    await settle();
    expect(harness.bridgeCalls).toContainEqual({ method: 'connect', args: ['claude-code'] });
    expect(section()?.querySelector<HTMLInputElement>('.bt-agent-bridge__switch')?.checked).toBe(true);
    expect(section()?.querySelector('.bt-agent-bridge__result')?.textContent).toContain('Connected. If Claude Code is open, start it again');
    expect(section()?.querySelector('.bt-agent-bridge__result')?.textContent).toContain('/mcp__belayterm__while_away');
    expect(section()?.innerHTML).not.toMatch(/Bearer/);
  });

  it.each([
    [{ ok: false, problem: 'not-found' }, 'gemini', 'could not find Gemini CLI (Google) on this computer'],
    [{ ok: false, problem: 'cannot-edit' }, 'cursor', '~/.cursor/mcp.json already has a belayterm entry'],
    [{ ok: false, problem: 'failed' }, 'grok', 'Grok Build (xAI) did not accept the setup'],
  ] as const)('says plainly when Connect could not do it (%o, %s), and offers the copy', async (answer, agent, words) => {
    harness.connectAnswer = answer;
    await openFromSidebar();
    pick(agent);
    act(() => section()!.querySelector<HTMLButtonElement>('.bt-agent-bridge__connect')!.click());
    await settle();
    expect(harness.bridgeCalls).toContainEqual({ method: 'connect', args: [agent] });
    expect(section()?.querySelector('.bt-agent-bridge__result--problem')?.textContent).toContain(words);
    expect(button('Copy the setup instead')).toBeDefined();
  });

  it('says when the token lasts only until quit, and when the port is taken', async () => {
    harness.bridge = { enabled: true, running: false, port: 41923, problem: 'port-in-use', tokenKept: 'until-quit', allowedAgents: 0 };
    await openFromSidebar();
    expect(section()?.textContent).toContain('port 41923 is in use');
    expect(section()?.textContent).toContain('lasts until belayterm quits');
  });
});
