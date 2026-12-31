/**
 * RTM F-65: Start/Stop for cloud servers, in the real App against a recorded stand-in for
 * `window.belayterm`. Settings switches it on per host; the sidebar shows the server's state
 * and Start; the host menu has Start, Stop… and Check. Main decides everything else.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BelaytermApi, CloudInfo, CloudResult, HostList, HostStateEvent, HostSummary } from '@shared/ipc';

import { App } from '../../src/renderer/App';
import { CLOUD_POLL_MS } from '../../src/renderer/api/useCloud';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const summary = (alias: string, cloud: CloudInfo | null): HostSummary => ({
  id: alias,
  alias,
  address: `${alias}.example.com`,
  skippedMatch: false,
  user: 'alice',
  port: 22,
  jumpHosts: [],
  usesProxyCommand: cloud !== null,
  keyFiles: [],
  shown: true,
  editable: false,
  adoptable: false,
  alsoInOwnConfig: false,
  cloud,
  state: 'idle',
  reason: null,
  failedHop: null,
});

interface Harness {
  calls: { method: string; args: unknown[] }[];
  /** What main answers status with next; start and stop answer their own. */
  status: CloudResult;
  start: CloudResult;
  stop: CloudResult;
  list: HostList;
  /** Plays a connection state change into the window, as main sends it. */
  setState: (event: HostStateEvent) => void;
}

let container: HTMLDivElement;
let root: Root;
let harness: Harness;

function install(hosts: HostSummary[]): Harness {
  const h: Harness = {
    calls: [],
    status: { ok: true, state: 'stopped' },
    start: { ok: true, state: 'pending' },
    stop: { ok: true, state: 'stopping' },
    list: { configProblem: null, choice: 'all', sort: 'own', hosts },
    setState: () => undefined,
  };
  const record = (method: string, args: unknown[]): void => {
    h.calls.push({ method, args });
  };
  const api = {
    getInfo: () => new Promise(() => undefined),
    secrets: { take: () => Promise.resolve({ ok: false as const, problem: 'empty' as const }), prepare: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), send: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), drop: () => Promise.resolve() },    tasks: { get: () => Promise.resolve({ tasks: [], last: null }), prepare: () => Promise.resolve({ ok: false, problem: 'failed' }), start: () => Promise.resolve({ ok: false, problem: 'expired' }), forget: () => Promise.resolve({ tasks: [], last: null }) },
    approvals: { read: () => Promise.resolve({ ok: true, prompt: null }), answer: () => Promise.resolve({ ok: true }) },
    folders: { get: () => Promise.resolve({}), set: () => Promise.resolve(), find: () => Promise.resolve([]) },
    window: { minimize: () => undefined, maximize: () => undefined, close: () => undefined, paste: () => undefined, resolveClose: () => undefined, setSessionMenu: () => undefined },
    onMenuCommand: () => () => undefined,
    hosts: {
      list: () => Promise.resolve(structuredClone(h.list)),
      setOrder: () => Promise.reject(new Error('not in this test')),
      setSort: () => Promise.reject(new Error('not in this test')),
      setShown: () => Promise.resolve(structuredClone(h.list)),
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      onState: (handler: (event: HostStateEvent) => void) => {
        h.setState = (event) => act(() => handler(event));
        return () => undefined;
      },
      previewNew: () => Promise.resolve({ ok: false, errors: {} }),
      addNew: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      parsePasted: () => Promise.resolve({ ok: false, problem: 'not in this test' }),
      getEditable: () => Promise.resolve(null),
      previewEdit: () => Promise.resolve({ ok: false, errors: {} }),
      saveEdit: () => Promise.resolve({ ok: false, problem: 'not-editable' }),
      remove: () => Promise.resolve({ ok: false, problem: 'not-editable' }),
      adopt: () => Promise.resolve({ ok: false as const, problem: 'cancelled' as const }),
      lookUpHostKey: () => Promise.resolve(null),
      trustHostKey: () => Promise.resolve(false),
      useDefaultKey: () => Promise.resolve({ ok: false as const, problem: 'cancelled' as const }),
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
      setEnabled: (...args: unknown[]) => {
        record('setEnabled', args);
        h.list = {
          ...h.list,
          hosts: h.list.hosts.map((host) =>
            host.id === args[0] && host.cloud !== null ? { ...host, cloud: { ...host.cloud, enabled: args[1] as boolean } } : host,
          ),
        };
        return Promise.resolve(structuredClone(h.list));
      },
      status: (...args: unknown[]) => {
        record('status', args);
        return Promise.resolve(h.status);
      },
      start: (...args: unknown[]) => {
        record('start', args);
        return Promise.resolve(h.start);
      },
      stop: (...args: unknown[]) => {
        record('stop', args);
        return Promise.resolve(h.stop);
      },
    },
    sessions: {
      list: () => Promise.resolve({ ok: true, sessions: [] }),
      create: () => Promise.resolve({ ok: true, sessions: [] }),
      rename: () => Promise.resolve({ ok: true, sessions: [] }),
    },
    settings: {
      getAppearance: () => Promise.resolve('dark'),
      setAppearance: () => Promise.resolve(),
      getUpdates: () => Promise.resolve({ enabled: false, available: null, download: { phase: 'idle' as const } }),
      setUpdateCheck: () => Promise.resolve(),
      openUpdate: () => Promise.resolve(),
      checkUpdates: () => Promise.resolve({ outcome: 'current', available: null }),
      getAttention: () => Promise.resolve({ needs: true, done: false }),
      getSystemMeter: () => Promise.resolve(false),
      setSystemMeter: (on: boolean) => Promise.resolve(on),
      getSystemUsage: () => Promise.resolve(null),
      setAttention: () => Promise.resolve({ needs: true, done: false }),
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
  } satisfies BelaytermApi;
  (window as { belayterm?: BelaytermApi }).belayterm = api;
  return h;
}

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await act(() => Promise.resolve());
  }
}

/** `status`: main's first answer, when a test needs it to be something else. */
async function render(hosts: HostSummary[], status?: CloudResult): Promise<void> {
  harness = install(hosts);
  if (status !== undefined) {
    harness.status = status;
  }
  act(() => root.render(createElement(App)));
  await settle();
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: BelaytermApi }).belayterm;
  vi.useRealTimers();
});

const AWS_OFF: CloudInfo = { provider: 'aws', enabled: false, cliFound: true };
const AWS_ON: CloudInfo = { provider: 'aws', enabled: true, cliFound: true };

const hostRow = (alias: string): HTMLElement =>
  [...container.querySelectorAll<HTMLElement>('.bt-tree__host')].find((row) => row.querySelector('.bt-tree__name')?.textContent === alias)!;
const startButton = (alias: string): HTMLButtonElement | null => hostRow(alias).querySelector('.bt-start-server');

async function openSettings(): Promise<HTMLElement> {
  act(() => container.querySelector<HTMLButtonElement>('.bt-settings-button')!.click());
  await settle();
  return container.querySelector<HTMLElement>('.bt-dialog--wide')!;
}

async function menuItem(alias: string, label: string): Promise<HTMLButtonElement | undefined> {
  act(() => {
    hostRow(alias).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: 10, clientY: 10 }));
  });
  await settle();
  return [...document.querySelectorAll<HTMLButtonElement>('.bt-contextmenu__item')].find((item) => item.textContent === label);
}

describe('Settings → Cloud servers', () => {
  it('is not there when no host is a cloud server', async () => {
    await render([summary('web', null)]);
    expect((await openSettings()).textContent).not.toContain('Cloud servers');
  });

  it('switches Start/Stop on for one host, off by default', async () => {
    await render([summary('web', null), summary('ec2', AWS_OFF)]);
    const page = await openSettings();
    expect(page.textContent).toContain('Cloud servers');
    const toggle = page.querySelector<HTMLInputElement>('.bt-settings__cloud-switch')!;
    expect(page.querySelectorAll('.bt-settings__cloud-switch')).toHaveLength(1);
    expect(toggle.checked).toBe(false);
    act(() => toggle.click());
    await settle();
    expect(harness.calls[0]).toEqual({ method: 'setEnabled', args: ['ec2', true] });
    expect(page.querySelector<HTMLInputElement>('.bt-settings__cloud-switch')!.checked).toBe(true);
  });

  it('says to install the AWS CLI instead of offering a switch that cannot work', async () => {
    await render([summary('ec2', { provider: 'aws', enabled: false, cliFound: false })]);
    const page = await openSettings();
    expect(page.querySelector('.bt-settings__cloud-switch')).toBeNull();
    expect(page.querySelector('.bt-settings__cloud-missing')?.textContent).toContain('install the AWS CLI');
  });
});

describe('Start/Stop where the user is looking (owner 2026-12-26)', () => {
  const failed = (alias: string, cloud: CloudInfo, reason: HostSummary['reason']): HostSummary => ({
    ...summary(alias, cloud),
    state: 'failed',
    reason,
  });
  const closeMenu = (): void =>
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

  it('is offered from the host menu, and switches it on as Settings does', async () => {
    await render([summary('ec2', AWS_OFF), summary('web', null)]);
    expect(await menuItem('web', 'Allow Start/Stop for this server')).toBeUndefined();
    closeMenu();
    const allow = await menuItem('ec2', 'Allow Start/Stop for this server');
    act(() => allow!.click());
    await settle();
    expect(harness.calls).toEqual([
      { method: 'setEnabled', args: ['ec2', true] },
      // Switched on: asked once, as for a host switched on in Settings, so Start can show.
      { method: 'status', args: ['ec2'] },
    ]);
    expect(startButton('ec2')).not.toBeNull();
    expect(await menuItem('ec2', 'Allow Start/Stop for this server')).toBeUndefined();
  });

  it('is not offered when the AWS CLI is missing', async () => {
    await render([summary('ec2', { provider: 'aws', enabled: false, cliFound: false })]);
    expect(await menuItem('ec2', 'Allow Start/Stop for this server')).toBeUndefined();
  });

  it('is offered on the row when connecting failed the way a stopped server fails', async () => {
    await render([failed('ec2', AWS_OFF, 'proxy-aws-target-offline')]);
    expect(hostRow('ec2').textContent).toContain('If this server is stopped, belayterm can start it.');
    act(() => hostRow('ec2').querySelector<HTMLButtonElement>('.bt-allow-cloud')!.click());
    await settle();
    expect(harness.calls[0]).toEqual({ method: 'setEnabled', args: ['ec2', true] });
    expect(hostRow('ec2').querySelector('.bt-allow-cloud')).toBeNull();
    expect(startButton('ec2')).not.toBeNull();
  });

  it('is not offered on the row for a failure a stopped server does not cause', async () => {
    await render([failed('a', AWS_OFF, 'host-key-changed'), failed('b', AWS_OFF, 'auth-rejected'), summary('c', AWS_OFF)]);
    for (const alias of ['a', 'b', 'c']) {
      expect(hostRow(alias).querySelector('.bt-allow-cloud')).toBeNull();
    }
  });

  it('asks AWS again when a switched-on host fails to connect, so Start shows on the row', async () => {
    await render([summary('ec2', AWS_ON)], { ok: true, state: 'running' });
    expect(startButton('ec2')).toBeNull();
    harness.status = { ok: true, state: 'stopped' };
    harness.setState({ id: 'ec2', state: 'failed', reason: 'proxy-aws-target-offline', failedHop: null });
    await settle();
    expect(harness.calls.filter((call) => call.method === 'status')).toHaveLength(2);
    expect(startButton('ec2')).not.toBeNull();
    // The same failure again asks nothing more.
    harness.setState({ id: 'ec2', state: 'failed', reason: 'proxy-aws-target-offline', failedHop: null });
    await settle();
    expect(harness.calls.filter((call) => call.method === 'status')).toHaveLength(2);
  });
});

describe('the sidebar', () => {
  it('asks nothing, and shows nothing, for a cloud host the user has not switched on', async () => {
    await render([summary('ec2', AWS_OFF)]);
    expect(harness.calls).toEqual([]);
    expect(hostRow('ec2').querySelector('.bt-tree__cloud')).toBeNull();
    expect(await menuItem('ec2', 'Start server')).toBeUndefined();
  });

  it('shows a stopped server, and Start starts it and follows it until it runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    await render([summary('ec2', AWS_ON)]);
    expect(harness.calls).toEqual([{ method: 'status', args: ['ec2'] }]);
    expect(hostRow('ec2').textContent).toContain('server stopped');

    act(() => startButton('ec2')!.click());
    await settle();
    expect(harness.calls.at(-1)).toEqual({ method: 'start', args: ['ec2'] });
    expect(hostRow('ec2').textContent).toContain('server starting…');
    expect(startButton('ec2')).toBeNull();

    harness.status = { ok: true, state: 'pending' };
    await act(() => vi.advanceTimersByTimeAsync(CLOUD_POLL_MS));
    await settle();
    expect(hostRow('ec2').textContent).toContain('server starting…');

    harness.status = { ok: true, state: 'running' };
    await act(() => vi.advanceTimersByTimeAsync(CLOUD_POLL_MS));
    await settle();
    expect(hostRow('ec2').textContent).toContain('server running');
    const asked = harness.calls.length;
    await act(() => vi.advanceTimersByTimeAsync(CLOUD_POLL_MS * 3));
    // Running: no more questions.
    expect(harness.calls).toHaveLength(asked);
  });

  it('offers Stop… only while it runs, and leaves it be when the user says no', async () => {
    await render([summary('ec2', AWS_ON)]);
    expect((await menuItem('ec2', 'Stop server…'))?.disabled).toBe(true);
    act(() => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    harness.status = { ok: true, state: 'running' };
    const check = await menuItem('ec2', 'Check server status');
    act(() => check!.click());
    await settle();
    expect(hostRow('ec2').textContent).toContain('server running');

    harness.stop = { ok: false, problem: 'cancelled' };
    const stop = await menuItem('ec2', 'Stop server…');
    expect(stop?.disabled).toBe(false);
    act(() => stop!.click());
    await settle();
    expect(harness.calls.at(-1)).toEqual({ method: 'stop', args: ['ec2'] });
    expect(hostRow('ec2').textContent).toContain('server running');
    expect(hostRow('ec2').textContent).not.toContain('stopping');
  });

  it('says in words why AWS did not answer', async () => {
    await render([summary('ec2', AWS_ON)], { ok: false, problem: 'expired' });
    expect(hostRow('ec2').textContent).toContain('Your AWS sign-in has expired. Run aws sso login');
  });
});

