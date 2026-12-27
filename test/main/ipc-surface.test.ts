/**
 * Every channel in the contract is handled, and nothing else is.
 *
 * These assertions read `src/main/**` as text rather than importing it, because importing the
 * main process means booting Electron. Reading the source answers the questions that matter at
 * this stage: is each enumerated channel registered, has anything unenumerated crept in, and is
 * the preload surface exactly `BelaytermApi`?
 *
 * While the main workstream is still writing these files these tests FAIL. That is intended —
 * see test/README.md. A test that passed because `src/main/` was empty would be worse than
 * having no test at all.
 */
import { describe, expect, it } from 'vitest';

import { ATTACH_EVENTS, HOST_EVENTS, IPC_CHANNELS, LOCAL_EVENTS, MAIN_EVENTS } from '@shared/ipc';

import {
  EXPECTED_API_KEYS,
  EXPECTED_BRIDGE_KEY,
  EXPECTED_HOSTS_KEYS,
  EXPECTED_CLOUD_KEYS,
  EXPECTED_LOCAL_KEYS,
  EXPECTED_BRIDGE_KEYS,
  EXPECTED_AI_KEYS,
  EXPECTED_SESSIONS_KEYS,
  EXPECTED_WINDOW_KEYS,
} from '../fixtures/ipc-surface';
import {
  firstCallArguments,
  joinCode,
  objectLiteralAfter,
  readSources,
  resolveObjectArgument,
  splitTopLevelArguments,
  stringLiterals,
  topLevelKeys,
  type SourceFile,
} from '../helpers/source';

/** Both directions of the contract: invokes, menu commands, and the data-carrying pushes. */
const CONTRACT_NAMES: readonly string[] = [...IPC_CHANNELS, ...MAIN_EVENTS, ...HOST_EVENTS, ...ATTACH_EVENTS, ...LOCAL_EVENTS];

/** The namespaces the contract actually uses, so `node:path` is not mistaken for a channel. */
const CHANNEL_NAMESPACES = new Set(CONTRACT_NAMES.map((name) => name.split(':')[0]));

const isChannelShaped = (literal: string): boolean => {
  const [namespace, verb, ...rest] = literal.split(':');
  return (
    rest.length === 0 &&
    namespace !== undefined &&
    verb !== undefined &&
    CHANNEL_NAMESPACES.has(namespace) &&
    /^[a-z][a-zA-Z0-9]*$/.test(verb)
  );
};

/** Not in either direction of the contract. */
const notInContract = (literals: readonly string[]): string[] => [
  ...new Set(literals.filter((literal) => !CONTRACT_NAMES.includes(literal))),
];

/** Not an invoke channel — stricter, for things only the renderer→main direction may name. */
const notAnInvokeChannel = (literals: readonly string[]): string[] => [
  ...new Set(literals.filter((literal) => !(IPC_CHANNELS as readonly string[]).includes(literal))),
];

/** Every `menu:`-shaped string literal in a file, as a sorted unique list. */
const menuLiterals = (code: string): string[] =>
  [...new Set(stringLiterals(code).filter((literal) => literal.startsWith('menu:')))].sort();

const mainSources = readSources('src/main');
const mainCode = joinCode(mainSources);

const allSources = readSources('src');
const preload: SourceFile | undefined = allSources.find((file) =>
  file.code.includes('exposeInMainWorld'),
);

/** The object literal actually handed to `exposeInMainWorld`, inline or via a `const`. */
function exposedSurface(): string | null {
  const code = preload?.code ?? '';
  const args = firstCallArguments(code, 'exposeInMainWorld');
  if (args === null) return null;
  const second = splitTopLevelArguments(args)[1];
  if (second === undefined) return null;
  return resolveObjectArgument(code, second);
}

describe('the main process', () => {
  it('has source files', () => {
    expect(
      mainSources.length,
      'src/main/ is empty or missing — the main workstream has not landed its files yet, so none of the IPC or security assertions below can be verified.',
    ).toBeGreaterThan(0);
  });

  it('registers handlers on ipcMain', () => {
    expect(
      /\bipcMain\b/.test(mainCode),
      'no reference to ipcMain in src/main/ — nothing is listening on the enumerated channels',
    ).toBe(true);
  });

  it('handles every channel in IPC_CHANNELS', () => {
    const literals = new Set(stringLiterals(mainCode));
    for (const channel of IPC_CHANNELS) {
      expect(
        literals.has(channel),
        `channel "${channel}" is in the contract but never appears in src/main/ — ipc.ts: "Every channel listed here must have a handler in main that VALIDATES its input."`,
      ).toBe(true);
    }
  });

  it('registers nothing on ipcMain that is not in the contract', () => {
    const registered = [
      ...mainCode.matchAll(/ipcMain\s*\.\s*(?:handle|handleOnce|on|once)\s*\(\s*['"]([^'"]+)['"]/g),
    ].map((match) => match[1] ?? '');
    expect(
      notAnInvokeChannel(registered),
      'an ipcMain registration uses a name that is not in IPC_CHANNELS. "Anything not in this union is rejected" (src/shared/ipc.ts). A MAIN_EVENTS name here would mean main is listening on its own push channel.',
    ).toEqual([]);
  });

  it('uses no channel-shaped string outside the contract', () => {
    // Catches a channel added to a handler table rather than to a direct ipcMain call, and a
    // typo in a `menu:` push, which no ipcMain registration would ever reveal.
    expect(
      notInContract(stringLiterals(mainCode).filter(isChannelShaped)),
      'src/main/ uses an app:/window:/menu: string that is in neither IPC_CHANNELS nor MAIN_EVENTS — both directions of the surface must stay enumerated',
    ).toEqual([]);
  });
});

describe('the main-to-renderer direction', () => {
  it('wires every MAIN_EVENTS command somewhere in main', () => {
    const literals = new Set(stringLiterals(mainCode));
    for (const event of MAIN_EVENTS) {
      expect(
        literals.has(event),
        `"${event}" is in MAIN_EVENTS but nothing in src/main/ ever names it. An event main cannot push is a menu item that does nothing.`,
      ).toBe(true);
    }
  });

  it('wires every HOST_EVENTS and ATTACH_EVENTS push somewhere in main', () => {
    const literals = new Set(stringLiterals(mainCode));
    for (const event of [...HOST_EVENTS, ...ATTACH_EVENTS, ...LOCAL_EVENTS]) {
      expect(literals.has(event), `"${event}" is in HOST_EVENTS but main never sends it`).toBe(true);
    }
  });

  it('never listens on its own push channels', () => {
    const registered = [
      ...mainCode.matchAll(/ipcMain\s*\.\s*(?:handle|handleOnce|on|once)\s*\(\s*['"]([^'"]+)['"]/g),
    ].map((match) => match[1] ?? '');
    const pushes: readonly string[] = [...HOST_EVENTS, ...ATTACH_EVENTS, ...LOCAL_EVENTS];
    expect(registered.filter((name) => pushes.includes(name))).toEqual([]);
  });

  it('is consumed by the renderer using the contract names', () => {
    // A renderer that listens for 'menu:toggleSideBar' compiles, runs, and silently does
    // nothing for ever. Nothing in main would reveal it, so it is checked from here.
    const rendererCode = joinCode(readSources('src/renderer', ['.ts', '.tsx']));
    expect(
      notInContract(menuLiterals(rendererCode)),
      'src/renderer names a menu: command that is not in MAIN_EVENTS',
    ).toEqual([]);
  });

  it('pushes through a single funnel', () => {
    // One `webContents.send` call site means every push goes through a name the compiler has
    // checked against MainEvent, instead of a bare string at eleven call sites.
    const senders = mainSources.filter((file) => /webContents\s*\.\s*send\s*\(/.test(file.code));
    expect(
      senders.map((file) => file.rel),
      'main should push menu commands from exactly one module, so the channel name is type-checked once',
    ).toHaveLength(1);
  });
});

describe('the preload bridge', () => {
  it('exists', () => {
    expect(
      preload?.rel,
      'no file under src/ calls contextBridge.exposeInMainWorld — the renderer has no door to main',
    ).toBeDefined();
  });

  it('exposes exactly one world object', () => {
    const calls = (preload?.code.match(/exposeInMainWorld/g) ?? []).length;
    expect(calls, 'exactly one exposeInMainWorld call is expected in Phase 1').toBe(1);
  });

  it('exposes it as window.belayterm', () => {
    const args = firstCallArguments(preload?.code ?? '', 'exposeInMainWorld') ?? '';
    expect(
      stringLiterals(args)[0],
      'the global name must match the `declare global` block in src/shared/ipc.ts',
    ).toBe(EXPECTED_BRIDGE_KEY);
  });

  it('exposes exactly the BelaytermApi surface', () => {
    const literal = exposedSurface();
    expect(
      literal,
      'could not resolve the object handed to exposeInMainWorld. It should be an inline literal or a `const` in the same file, so the exposed surface can be read at a glance.',
    ).not.toBeNull();
    expect(topLevelKeys(literal ?? '').sort()).toEqual([...EXPECTED_API_KEYS].sort());
  });

  it('exposes exactly the window sub-surface', () => {
    const literal = exposedSurface() ?? '';
    const windowIndex = literal.search(/\bwindow\s*:/);
    const nested =
      windowIndex === -1
        ? null
        : objectLiteralAfter(literal, literal.indexOf(':', windowIndex) + 1);
    expect(nested, 'BelaytermApi.window should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_WINDOW_KEYS].sort());
  });

  it('exposes exactly the hosts sub-surface', () => {
    const literal = exposedSurface() ?? '';
    const hostsIndex = literal.search(/\bhosts\s*:/);
    const nested =
      hostsIndex === -1 ? null : objectLiteralAfter(literal, literal.indexOf(':', hostsIndex) + 1);
    expect(nested, 'BelaytermApi.hosts should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_HOSTS_KEYS].sort());
  });

  it('exposes exactly the cloud sub-surface (RTM F-65)', () => {
    const literal = exposedSurface() ?? '';
    const index = literal.search(/\bcloud\s*:/);
    const nested = index === -1 ? null : objectLiteralAfter(literal, literal.indexOf(':', index) + 1);
    expect(nested, 'BelaytermApi.cloud should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_CLOUD_KEYS].sort());
  });

  it('exposes exactly the bridge sub-surface (the agent bridge), with nothing that reads the token', () => {
    const literal = exposedSurface() ?? '';
    const index = literal.search(/\bbridge\s*:\s*\{/);
    const nested = index === -1 ? null : objectLiteralAfter(literal, literal.indexOf(':', index) + 1);
    expect(nested, 'BelaytermApi.bridge should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_BRIDGE_KEYS].sort());
  });

  it('exposes exactly the ai sub-surface, with nothing that reads or takes a key', () => {
    const literal = exposedSurface() ?? '';
    const index = literal.search(/\bai\s*:\s*\{/);
    const nested = index === -1 ? null : objectLiteralAfter(literal, literal.indexOf(':', index) + 1);
    expect(nested, 'BelaytermApi.ai should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_AI_KEYS].sort());
  });

  it('exposes exactly the local sub-surface (the terminal panel)', () => {
    const literal = exposedSurface() ?? '';
    const index = literal.search(/\blocal\s*:\s*\{/);
    const nested = index === -1 ? null : objectLiteralAfter(literal, literal.indexOf(':', index) + 1);
    expect(nested, 'BelaytermApi.local should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_LOCAL_KEYS].sort());
  });

  it('exposes exactly the sessions sub-surface', () => {
    const literal = exposedSurface() ?? '';
    const index = literal.search(/\bsessions\s*:/);
    const nested = index === -1 ? null : objectLiteralAfter(literal, literal.indexOf(':', index) + 1);
    expect(nested, 'BelaytermApi.sessions should be an inline object literal').not.toBeNull();
    expect(topLevelKeys(nested ?? '').sort()).toEqual([...EXPECTED_SESSIONS_KEYS].sort());
  });

  it('sends session requests with a host id, plus a name for create, and nothing else', () => {
    const code = preload?.code ?? '';
    const list = /invoke\(\s*'sessions:list'\s*,([^)]*)\)/.exec(code);
    expect(list, 'the preload never invokes sessions:list').not.toBeNull();
    expect(splitTopLevelArguments(list?.[1] ?? '').map((argument) => argument.trim())).toEqual(['hostId']);
    // Every call site, not the first: since 0.1.11 one sends a folder too (owner 2026-12-26).
    const creates = [...code.matchAll(/invoke\(\s*'sessions:create'\s*,([^)]*)\)/g)].map((match) =>
      splitTopLevelArguments(match[1] ?? '').map((argument) => argument.trim()),
    );
    expect(creates).toEqual([
      ['hostId', 'name'],
      ['hostId', 'name', 'folder'],
    ]);
  });

  it('sends a connection request with one argument and no more', () => {
    // The bridge is where "the renderer cannot say where to connect" is made true. A second
    // argument to either invoke would be a place to put a hostname.
    const code = preload?.code ?? '';
    for (const channel of ['hosts:connect', 'hosts:disconnect']) {
      const call = new RegExp(`invoke\\(\\s*'${channel}'\\s*,([^)]*)\\)`).exec(code);
      expect(call, `the preload never invokes ${channel}`).not.toBeNull();
      expect(splitTopLevelArguments(call?.[1] ?? '').map((argument) => argument.trim())).toEqual(['id']);
    }
    expect(/invoke\(\s*'hosts:list'\s*\)/.test(code), 'hosts:list must be invoked with no arguments').toBe(
      true,
    );
  });

  it('subscribes to exactly the HOST_EVENTS and ATTACH_EVENTS lists', () => {
    const hostPushes = [
      ...new Set(
        stringLiterals(preload?.code ?? '').filter((literal) =>
          (HOST_EVENTS as readonly string[]).includes(literal),
        ),
      ),
    ].sort();
    expect(hostPushes).toEqual([...HOST_EVENTS].sort());
    expect(
      /Exclude<\s*HostEvent\s*,/.test(preload?.code ?? ''),
      'the preload should carry an Exclude<HostEvent, …> assertion so a new push cannot be forgotten',
    ).toBe(true);
    const attachPushes = [
      ...new Set(
        stringLiterals(preload?.code ?? '').filter((literal) =>
          (ATTACH_EVENTS as readonly string[]).includes(literal),
        ),
      ),
    ].sort();
    expect(attachPushes).toEqual([...ATTACH_EVENTS].sort());
    expect(
      /Exclude<\s*AttachEventChannel\s*,/.test(preload?.code ?? ''),
      'the preload should carry an Exclude<AttachEventChannel, …> assertion so a new push cannot be forgotten',
    ).toBe(true);
    const localPushes = [
      ...new Set(
        stringLiterals(preload?.code ?? '').filter((literal) =>
          (LOCAL_EVENTS as readonly string[]).includes(literal),
        ),
      ),
    ].sort();
    expect(localPushes).toEqual([...LOCAL_EVENTS].sort());
    expect(
      /Exclude<\s*LocalEventChannel\s*,/.test(preload?.code ?? ''),
      'the preload should carry an Exclude<LocalEventChannel, …> assertion so a new push cannot be forgotten',
    ).toBe(true);
  });

  it('does not hand the renderer a raw ipcRenderer', () => {
    const literal = exposedSurface() ?? '';
    expect(
      /(?:\.\.\.|:\s*|^\{\s*|,\s*)ipcRenderer\s*[,}]/.test(literal),
      'the exposed surface must be named functions, never the ipcRenderer object itself — that would make every channel reachable, enumerated or not (DESIGN.md §3)',
    ).toBe(false);
    const args = firstCallArguments(preload?.code ?? '', 'exposeInMainWorld') ?? '';
    expect(splitTopLevelArguments(args)[1]).not.toBe('ipcRenderer');
  });

  it('uses only enumerated channels', () => {
    expect(
      notInContract(stringLiterals(preload?.code ?? '').filter(isChannelShaped)),
      'the preload references a name that is in neither IPC_CHANNELS nor MAIN_EVENTS',
    ).toEqual([]);
  });

  /*
   * The preload cannot value-import MAIN_EVENTS: a value import makes the file an ES module,
   * `tsc` then emits a bare `export {}`, and that is a syntax error in the classic script a
   * sandboxed preload is — the bridge would die silently. So the list is written out by hand,
   * which means it can drift from the contract. Main guards that at compile time with
   * `satisfies` + `Exclude`; the two tests below are the runtime backstop, and they fail
   * without waiting for a typecheck.
   */
  it('subscribes to exactly the MAIN_EVENTS list', () => {
    expect(
      menuLiterals(preload?.code ?? ''),
      'the preload\'s hand-written command list has drifted from MAIN_EVENTS. A command the preload does not know about is a menu item that silently does nothing.',
    ).toEqual([...MAIN_EVENTS].sort());
  });

  it('keeps the compile-time completeness guard', () => {
    const code = preload?.code ?? '';
    expect(
      /satisfies\s+readonly\s+MainEvent\[\]/.test(code),
      'the hand-written list should be `satisfies readonly MainEvent[]`, which rejects a name that is not a MainEvent',
    ).toBe(true);
    expect(
      /Exclude<\s*MainEvent\s*,/.test(code),
      'the hand-written list should also carry an `Exclude<MainEvent, …>` assertion, which rejects a MainEvent missing FROM the list — `satisfies` alone does not catch that direction',
    ).toBe(true);
  });

  it('unsubscribes everything it subscribed', () => {
    const code = preload?.code ?? '';
    expect(/ipcRenderer\s*\.\s*on\s*\(/.test(code), 'nothing subscribes to the push channels').toBe(
      true,
    );
    expect(
      /removeListener\s*\(/.test(code),
      'onMenuCommand returns an unsubscriber by contract; a no-op would leave a remounted React effect firing twice',
    ).toBe(true);
  });
});
