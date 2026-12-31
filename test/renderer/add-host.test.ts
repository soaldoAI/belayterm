/**
 * The Add host dialog, and "Check identity and trust…" in the sidebar, against a recorded
 * stand-in for main. What matters here is what the page SENDS: fields (never config text),
 * pasted text only to be parsed, and for trust a host id and the fingerprint main handed out.
 * Main's side of each is tested in test/main/host-files.test.ts and the integration suite.
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AddHostResult, BelaytermApi, HostList, NewHost, NewHostPreview, ParsedHostResult, UseDefaultKeyResult } from '@shared/ipc';

import { App } from '../../src/renderer/App';
import { AddHostDialog, AI_REQUEST, toNewHost } from '../../src/renderer/components/AddHostDialog';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

interface Main {
  previews: NewHost[];
  adds: NewHost[];
  pastes: string[];
  lookUps: string[];
  trusts: unknown[][];
  defaultKeys: string[];
  defaultKeyAnswer: UseDefaultKeyResult;
  addAnswer: AddHostResult;
  parseAnswer: ParsedHostResult;
  list: HostList;
}

let main: Main;
let container: HTMLDivElement;
let root: Root;

const preview = (host: NewHost): NewHostPreview =>
  host.alias === '' || host.hostName === '' || host.user === ''
    ? { ok: false, errors: host.alias === '' ? { alias: 'Needs a name.' } : {} }
    : { ok: true, text: `Host ${host.alias}\n    HostName ${host.hostName}\n    User ${host.user}\n`, addsInclude: true };

function install(): void {
  main = {
    previews: [],
    adds: [],
    pastes: [],
    lookUps: [],
    trusts: [],
    defaultKeys: [],
    defaultKeyAnswer: { ok: true },
    addAnswer: { ok: true, backup: true },
    parseAnswer: { ok: false, problem: 'not set' },
    list: { configProblem: null, choice: 'all', sort: 'own', hosts: [] },
  };
  const api: BelaytermApi = {
    getInfo: () => new Promise(() => undefined),
    secrets: { take: () => Promise.resolve({ ok: false as const, problem: 'empty' as const }), prepare: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), send: () => Promise.resolve({ ok: false as const, problem: 'failed' as const }), drop: () => Promise.resolve() },    tasks: { get: () => Promise.resolve({ tasks: [], last: null }), prepare: () => Promise.resolve({ ok: false, problem: 'failed' }), start: () => Promise.resolve({ ok: false, problem: 'expired' }), forget: () => Promise.resolve({ tasks: [], last: null }) },
    approvals: { read: () => Promise.resolve({ ok: true, prompt: null }), answer: () => Promise.resolve({ ok: true }) },
    folders: { get: () => Promise.resolve({}), set: () => Promise.resolve(), find: () => Promise.resolve([]) },
    window: { minimize: () => undefined, maximize: () => undefined, close: () => undefined, paste: () => undefined, resolveClose: () => undefined, setSessionMenu: () => undefined },
    onMenuCommand: () => () => undefined,
    hosts: {
      list: () => Promise.resolve(structuredClone(main.list)),
      setOrder: () => Promise.reject(new Error('not in this test')),
      setSort: () => Promise.reject(new Error('not in this test')),
      setShown: () => Promise.resolve(structuredClone(main.list)),
      connect: () => Promise.resolve(),
      disconnect: () => Promise.resolve(),
      onState: () => () => undefined,
      previewNew: (host) => {
        main.previews.push(host);
        return Promise.resolve(preview(host));
      },
      addNew: (host) => {
        main.adds.push(host);
        return Promise.resolve(main.addAnswer);
      },
      parsePasted: (text) => {
        main.pastes.push(text);
        return Promise.resolve(main.parseAnswer);
      },
      getEditable: () => Promise.resolve(null),
      previewEdit: () => Promise.resolve({ ok: false, errors: {} }),
      saveEdit: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      remove: () => Promise.resolve({ ok: false, problem: 'cancelled' }),
      adopt: () => Promise.resolve({ ok: false as const, problem: 'cancelled' as const }),
      lookUpHostKey: (id) => {
        main.lookUps.push(id);
        return Promise.resolve({ fingerprint: `SHA256:${'Q'.repeat(43)}`, keyType: 'ssh-ed25519' });
      },
      trustHostKey: (...args: unknown[]) => {
        main.trusts.push(args);
        return Promise.resolve(true);
      },
      useDefaultKey: (id: string) => {
        main.defaultKeys.push(id);
        return Promise.resolve(main.defaultKeyAnswer);
      },
    },
    sessions: {
      list: () => Promise.resolve({ ok: true, sessions: [] }),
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
  };
  (window as { belayterm?: BelaytermApi }).belayterm = api;
}

async function settle(ms = 0): Promise<void> {
  if (ms > 0) {
    await act(() => new Promise((resolve) => setTimeout(resolve, ms)));
  }
  for (let i = 0; i < 5; i += 1) {
    await act(() => Promise.resolve());
  }
}

beforeEach(() => {
  install();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  delete (window as { belayterm?: BelaytermApi }).belayterm;
});

const field = (name: string): HTMLInputElement | HTMLTextAreaElement =>
  container.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[data-field="${name}"]`)!;
const button = (label: string): HTMLButtonElement =>
  [...container.querySelectorAll('button')].find((candidate) => candidate.textContent?.trim() === label)!;

/** Types as a user does: React only hears about it through the native setter and an input event. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = element instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(prototype, 'value')?.set?.call(element, value);
    element.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

describe('the Add host form', () => {
  let added: string[];
  let closed: number;
  beforeEach(() => {
    added = [];
    closed = 0;
    act(() =>
      root.render(
        createElement(AddHostDialog, {
          onAdded: (alias: string) => added.push(alias),
          onClose: () => (closed += 1),
        }),
      ),
    );
  });

  async function fill(values: Record<string, string>): Promise<void> {
    for (const [name, value] of Object.entries(values)) {
      type(field(name), value);
    }
    await settle(200);
  }

  it('sends main the fields, never config text, and shows the text main answers', async () => {
    await fill({ alias: 'web1', hostName: '10.0.0.42', user: 'alice' });
    const last = main.previews.at(-1);
    expect(last).toEqual({
      template: 'plain',
      alias: 'web1',
      hostName: '10.0.0.42',
      user: 'alice',
      port: null,
      identityFile: null,
      jumpHost: null,
      region: null,
      profile: null,
      project: null,
      zone: null,
    });
    expect(container.querySelector('.bt-addhost__text')?.textContent).toBe('Host web1\n    HostName 10.0.0.42\n    User alice\n');
    expect(container.textContent).toContain('Include belayterm.conf');
  });

  it('asks for the AWS fields under AWS, and sends none of the others', async () => {
    act(() => container.querySelector<HTMLButtonElement>('[data-value="aws-ssm"]')?.click());
    expect(field('region')).toBeDefined();
    expect(container.querySelector('[data-field="port"]')).toBeNull();
    await fill({ alias: 'ec2', hostName: 'i-0123456789abcdef0', user: 'ubuntu', region: 'ap-southeast-2' });
    expect(main.previews.at(-1)).toMatchObject({ template: 'aws-ssm', region: 'ap-southeast-2', profile: null, port: null, jumpHost: null });
  });

  it('adds through main, then hands back the name so the list is read again', async () => {
    await fill({ alias: 'web1', hostName: '10.0.0.42', user: 'alice' });
    act(() => button('Add host…').click());
    await settle();
    expect(main.adds).toHaveLength(1);
    expect(added).toEqual(['web1']);
  });

  it('stays open, unchanged, when the user says no in main’s dialog', async () => {
    main.addAnswer = { ok: false, problem: 'cancelled' };
    await fill({ alias: 'web1', hostName: '10.0.0.42', user: 'alice' });
    act(() => button('Add host…').click());
    await settle();
    expect(added).toEqual([]);
    expect((field('alias') as HTMLInputElement).value).toBe('web1');
  });

  it('does not send Add with boxes missing, and says what they need', async () => {
    act(() => button('Add host…').click());
    await settle(200);
    expect(main.adds).toEqual([]);
    expect(container.textContent).toContain('Needs a name.');
  });

  it('fills the form from a pasted answer, which main only parses', async () => {
    main.parseAnswer = {
      ok: true,
      host: {
        template: 'jump',
        alias: 'db1',
        hostName: '10.0.0.50',
        user: 'alice',
        port: null,
        identityFile: null,
        jumpHost: 'bastion',
        region: null,
        profile: null,
        project: null,
        zone: null,
      },
    };
    act(() => {
      const details = container.querySelector('details');
      if (details !== null) details.open = true;
    });
    type(field('pasted'), 'Host db1\n  HostName 10.0.0.50\n  User alice\n  ProxyJump bastion');
    act(() => button('Fill in from this').click());
    await settle(200);
    expect(main.pastes).toEqual(['Host db1\n  HostName 10.0.0.50\n  User alice\n  ProxyJump bastion']);
    expect(main.adds).toEqual([]);
    expect((field('jumpHost') as HTMLInputElement).value).toBe('bastion');
    expect(container.querySelector('[data-value="jump"]')?.getAttribute('aria-checked')).toBe('true');
  });

  it('shows why a paste was refused', async () => {
    main.parseAnswer = { ok: false, problem: 'belayterm cannot add a `localcommand` line yet.' };
    type(field('pasted'), 'Host x\n  LocalCommand touch /tmp/x');
    act(() => button('Fill in from this').click());
    await settle();
    expect(container.textContent).toContain('cannot add a `localcommand` line');
  });

  it('closes on Cancel without asking main for anything', () => {
    act(() => button('Cancel').click());
    expect(closed).toBe(1);
    expect(main.adds).toEqual([]);
  });

  it("asks the AI for exactly the shape belayterm can read back", () => {
    expect(AI_REQUEST).toContain('aws ssm start-session --target %h --document-name AWS-StartSSHSession --parameters portNumber=%p');
    expect(AI_REQUEST).toContain('no passwords, no private key contents');
  });
});

describe('turning a draft into fields', () => {
  it('sends a bad port as NaN for main to name, and empty optionals as null', () => {
    const draft = { alias: 'a', hostName: 'b', user: 'c', port: '22x', identityFile: ' ', jumpHost: '', region: 'r', profile: '', project: '', zone: '' };
    expect(toNewHost('plain', draft)).toMatchObject({ port: Number.NaN, identityFile: null, region: null });
  });
});

describe('a server not seen before', () => {
  it('offers "Check identity and trust…", which looks the key up then hands main back its fingerprint', async () => {
    main.list = {
      configProblem: null,
      choice: 'all', sort: 'own',
      hosts: [
        {
          id: 'new-box',
          alias: 'new-box',
          address: '10.0.0.9',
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
          state: 'failed',
          reason: 'host-key-unknown',
          failedHop: null,
        },
      ],
    };
    act(() => root.render(createElement(App)));
    await settle();
    expect(container.textContent).toContain('has not seen this server before');
    act(() => button('Check identity and trust…').click());
    await settle();
    expect(main.lookUps).toEqual(['new-box']);
    expect(main.trusts).toEqual([['new-box', `SHA256:${'Q'.repeat(43)}`]]);
  });

  it('offers "Use my default key…" for a host that names no key, and says why it could not when main cannot load keys (RTM F-06a)', async () => {
    // Regression (2026-12-28): a host failed with "the key your config names" when the config
    // named none, and offered no way on.
    main.list = {
      configProblem: null,
      choice: 'all', sort: 'own',
      hosts: [
        {
          id: 'nokey-box', alias: 'nokey-box', address: '10.0.0.7', skippedMatch: false, user: 'alice', port: 22,
          jumpHosts: [], usesProxyCommand: false, keyFiles: [], shown: true, editable: false, adoptable: false,
          alsoInOwnConfig: false, cloud: null, state: 'failed', reason: 'default-key-not-in-agent', failedHop: null,
        },
      ],
    };
    main.defaultKeyAnswer = { ok: false, problem: 'cannot-load' };
    act(() => root.render(createElement(App)));
    await settle();
    expect(container.textContent).toContain('your default SSH key is not loaded in your SSH agent');
    expect(container.textContent).not.toContain('the key your config names');
    act(() => button('Use my default key…').click());
    await settle();
    expect(main.defaultKeys).toEqual(['nokey-box']);
    expect(container.textContent).toContain('ssh-add ~/.ssh/id_ed25519');
  });

  it('offers Add host from the + button and the empty list', async () => {
    act(() => root.render(createElement(App)));
    await settle();
    act(() => container.querySelector<HTMLButtonElement>('.bt-add-first-host')?.click());
    await settle();
    expect(container.querySelector('.bt-addhost')).not.toBeNull();
  });
});
