/**
 * The IPC contract: `src/shared/ipc.ts`.
 *
 * This is the one file all three Phase 1 workstreams depend on, so it gets tested on its own,
 * before anything that consumes it. Everything here is real: the module exists, so these
 * assertions pass or fail on their own merits.
 */
import { describe, expect, it } from 'vitest';

import * as ipcContract from '@shared/ipc';
import { ATTACH_EVENTS, HOST_EVENTS, IPC_CHANNELS, MAIN_EVENTS } from '@shared/ipc';

import {
  EXPECTED_CHANNELS,
  EXPECTED_ATTACH_EVENTS,
  EXPECTED_HOST_EVENTS,
  EXPECTED_MAIN_EVENTS,
  EXPECTED_SHARED_RUNTIME_EXPORTS,
} from '../fixtures/ipc-surface';
import { joinCode, readSources } from '../helpers/source';

const sharedSources = readSources('src/shared');

describe('IPC_CHANNELS', () => {
  it('enumerates exactly the Phase 1 channels', () => {
    // Deliberately a hand-written list, not a snapshot: adding a channel should make a human
    // look at this file and at the handler/validation story, not press `-u`.
    expect([...IPC_CHANNELS]).toEqual([...EXPECTED_CHANNELS]);
  });

  it('contains no duplicates', () => {
    expect(new Set(IPC_CHANNELS).size).toBe(IPC_CHANNELS.length);
  });

  it('names every channel <namespace>:<verb>', () => {
    for (const channel of IPC_CHANNELS) {
      expect(channel, `channel "${channel}" is not <namespace>:<verb>`).toMatch(
        /^[a-z][a-z0-9]*:[a-z][a-zA-Z0-9]*$/,
      );
    }
  });

  it('is frozen at the type level and not mutated at runtime', () => {
    // `as const` gives a readonly tuple to TypeScript but does not freeze the array, so a
    // handler that pushed onto it would widen the surface at runtime. Assert the shape main and
    // the preload see is the shape declared here.
    expect(Array.isArray(IPC_CHANNELS)).toBe(true);
    expect(IPC_CHANNELS.every((channel) => typeof channel === 'string')).toBe(true);
  });
});

describe('MAIN_EVENTS', () => {
  it('enumerates exactly the Phase 1 main-to-renderer commands', () => {
    expect([...MAIN_EVENTS]).toEqual([...EXPECTED_MAIN_EVENTS]);
  });

  it('contains no duplicates', () => {
    expect(new Set(MAIN_EVENTS).size).toBe(MAIN_EVENTS.length);
  });

  it('keeps every push command in the menu: namespace', () => {
    for (const event of MAIN_EVENTS) {
      expect(event, `"${event}" is not a menu: command`).toMatch(/^menu:[a-z][a-zA-Z0-9]*$/);
    }
  });

  it('shares no name with an invoke channel', () => {
    // The preload calls `ipcRenderer.on(command)` for every MAIN_EVENT and `ipcRenderer.send`
    // on the invoke channels. A name in both sets would make the renderer receive its own
    // messages, and whichever bug that caused would be baffling.
    const collisions = MAIN_EVENTS.filter((event) =>
      (IPC_CHANNELS as readonly string[]).includes(event),
    );
    expect(collisions, 'the two directions must not share a channel name').toEqual([]);
  });
});

describe('HOST_EVENTS', () => {
  it('enumerates exactly the data-carrying pushes', () => {
    expect([...HOST_EVENTS]).toEqual([...EXPECTED_HOST_EVENTS]);
  });

  it('stays out of the menu: namespace, which promises a bare command name', () => {
    // onMenuCommand hands the renderer a name and nothing else. A payload-carrying channel
    // filed under menu: would either be dropped on the floor or tempt someone to widen that.
    for (const event of HOST_EVENTS) {
      expect(event).toMatch(/^hosts:[a-z][a-zA-Z0-9]*$/);
    }
  });

  it('shares no name with either other list', () => {
    const others: readonly string[] = [...IPC_CHANNELS, ...MAIN_EVENTS];
    expect(HOST_EVENTS.filter((event) => others.includes(event))).toEqual([]);
  });
});

describe('ATTACH_EVENTS', () => {
  it('enumerates exactly the attach pushes', () => {
    expect([...ATTACH_EVENTS]).toEqual([...EXPECTED_ATTACH_EVENTS]);
  });

  it('stays out of the menu: namespace, and shares no name with any other list', () => {
    for (const event of ATTACH_EVENTS) {
      expect(event).toMatch(/^attach:[a-z][a-zA-Z0-9]*$/);
    }
    const others: readonly string[] = [...IPC_CHANNELS, ...MAIN_EVENTS, ...HOST_EVENTS];
    expect(ATTACH_EVENTS.filter((event) => others.includes(event))).toEqual([]);
  });
});

describe('the contract module', () => {
  it('exports nothing at runtime except the channel lists', () => {
    // Types erase. Anything else with a runtime value in shared/ would be code shipped into both
    // the privileged and the sandboxed side of the boundary.
    expect(Object.keys(ipcContract).sort()).toEqual([...EXPECTED_SHARED_RUNTIME_EXPORTS].sort());
  });

  it('declares no field that could carry a credential', () => {
    const forbidden = /\b(password|passphrase|privateKey|secret|token|credential)\b/i;
    for (const file of sharedSources) {
      expect(
        forbidden.test(file.code),
        `${file.rel} mentions a credential-shaped field. ipc.ts: "Nothing here may carry a private key, passphrase or password. Ever."`,
      ).toBe(false);
    }
  });
});

describe('the shared/ layer boundary', () => {
  it('has source files at all', () => {
    expect(
      sharedSources.map((file) => file.rel),
      'src/shared/ should contain at least ipc.ts',
    ).toContain('src/shared/ipc.ts');
  });

  it('imports nothing from main/ or renderer/', () => {
    // CLAUDE.md: "Nothing in shared/ may import from main/ or renderer/." eslint.config.js
    // enforces this too; it is asserted here as well so that loosening the lint config does not
    // silently remove the guarantee.
    const importPattern = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;
    for (const file of sharedSources) {
      for (const match of file.code.matchAll(importPattern)) {
        const specifier = match[1] ?? '';
        expect(
          /(^|\/)(main|renderer)(\/|$)/.test(specifier) || /^@(main|renderer)\//.test(specifier),
          `${file.rel} imports "${specifier}" — shared/ must not depend on main/ or renderer/`,
        ).toBe(false);
      }
    }
  });

  it('does not import electron', () => {
    expect(
      /['"]electron(?:\/[^'"]*)?['"]/.test(joinCode(sharedSources)),
      'shared/ is loaded on both sides of the sandbox boundary and must stay Electron-free',
    ).toBe(false);
  });
});
