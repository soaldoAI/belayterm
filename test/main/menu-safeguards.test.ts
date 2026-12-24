/**
 * File → Close must ASK, never close.
 *
 * This is the highest-value assertion in the suite after the sandbox and CSP checks, and it
 * exists because the bug it guards against is invisible: a menu accelerator is handled in the
 * MAIN process and never reaches the renderer's keydown handler, so `role: 'close'` on
 * CmdOrCtrl+W closes the window with the session still attached. The detach-vs-kill dialog
 * (DESIGN.md §4.3) would still be in the codebase, still look present, and be bypassable by the
 * most ordinary keystroke there is. CLAUDE.md calls this "the single most likely way a user
 * loses work with this class of app".
 *
 * Two independent layers, because one of them can be defeated by a rewrite:
 *   - behavioural: the real menu template is built and inspected, for all three platforms;
 *   - static: `role: 'close'` must not appear anywhere in src/main at all, including in code
 *     the template builder does not produce. (Comments are stripped first, so menu.ts's
 *     "Deliberately NOT `role: 'close'`" note does not trip it.)
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';

import { MAIN_EVENTS } from '@shared/ipc';

import {
  callSafely,
  exportedFunctions,
  loadMainModules,
  type MainExport,
} from '../helpers/main-modules';
import { joinCode, readSources } from '../helpers/source';

vi.mock('electron', async () => (await import('../helpers/electron-mock')).electronMock());

const PLATFORMS: readonly NodeJS.Platform[] = ['darwin', 'win32', 'linux'];

/** Structural, so the test does not depend on main's own exported option/item types. */
interface MenuItemLike {
  label?: string;
  role?: string;
  accelerator?: string;
  enabled?: boolean;
  type?: string;
  click?: (item: unknown, window: unknown) => void;
  submenu?: readonly MenuItemLike[];
}

interface BuiltMenu {
  readonly platform: NodeJS.Platform;
  readonly items: readonly MenuItemLike[];
  /** Commands pushed to the renderer when every clickable item is clicked. */
  readonly commandsFromClicks: readonly string[];
}

function flatten(items: readonly MenuItemLike[]): MenuItemLike[] {
  return items.flatMap((item) => [item, ...flatten(item.submenu ?? [])]);
}

function looksLikeMenu(value: unknown): value is readonly MenuItemLike[] {
  return (
    Array.isArray(value) &&
    value.length > 0 &&
    value.every(
      (item) =>
        typeof item === 'object' &&
        item !== null &&
        ('label' in item || 'role' in item || 'type' in item),
    )
  );
}

/** Build the template for one platform, recording what each click pushes. */
function build(builder: MainExport, platform: NodeJS.Platform): BuiltMenu | null {
  const commands: string[] = [];
  const result = callSafely(builder.fn, [
    {
      platform,
      appName: 'belayterm',
      isDevelopment: false,
      onCommand: (_parent: unknown, command: string) => commands.push(command),
      onOpenHelpLink: () => undefined,
    },
  ]);
  if (!result.ok || !looksLikeMenu(result.value)) return null;
  const items = result.value;
  for (const item of flatten(items)) {
    if (typeof item.click === 'function') item.click(item, undefined);
  }
  return { platform, items, commandsFromClicks: commands };
}

let builder: MainExport | undefined;
let considered: string[] = [];
let menus: BuiltMenu[] = [];

beforeAll(async () => {
  const { modules } = await loadMainModules();
  const candidates = exportedFunctions(modules).filter(
    (candidate) => /menu|template/i.test(candidate.name) && candidate.fn.length >= 1,
  );
  considered = candidates.map((candidate) => `${candidate.rel}#${candidate.name}`);
  builder = candidates.find((candidate) => build(candidate, 'darwin') !== null);
  if (builder !== undefined) {
    menus = PLATFORMS.map((platform) => build(builder as MainExport, platform)).filter(
      (menu): menu is BuiltMenu => menu !== null,
    );
  }
});

describe('the application menu template', () => {
  it('can be built without launching Electron', () => {
    expect(
      builder?.name,
      `No exported function in src/main/** builds a menu template. Looked at: ${considered.join(', ') || '(none)'}. A menu that can only be inspected by launching a GUI is a menu whose safeguards cannot be tested.`,
    ).toBeDefined();
  });

  it('builds for all three platforms', () => {
    expect(menus.map((menu) => menu.platform)).toEqual([...PLATFORMS]);
  });
});

describe('the File → Close safeguard', () => {
  it('has a close item at all', () => {
    for (const menu of menus) {
      const closeItems = flatten(menu.items).filter((item) =>
        /close/i.test(item.label ?? ''),
      );
      expect(
        closeItems.length,
        `${menu.platform}: no Close item in the menu (DESIGN.md §4.4 lists one under File)`,
      ).toBeGreaterThan(0);
    }
  });

  it('gives that item NO role', () => {
    for (const menu of menus) {
      for (const item of flatten(menu.items).filter((candidate) =>
        /close/i.test(candidate.label ?? ''),
      )) {
        expect(
          item.role,
          `${menu.platform}: the "${item.label ?? ''}" item has role "${item.role ?? ''}". A role closes the window in main, with the session attached, and the renderer never hears about it — the exact work-loss reflex DESIGN.md §4.3 exists to catch.`,
        ).toBeUndefined();
      }
    }
  });

  it('asks the renderer instead, on CmdOrCtrl+W', () => {
    for (const menu of menus) {
      const closeItem = flatten(menu.items).find(
        (item) => /close/i.test(item.label ?? '') && item.accelerator !== undefined,
      );
      expect(closeItem?.accelerator, `${menu.platform}: Close should be on CmdOrCtrl+W`).toBe(
        'CmdOrCtrl+W',
      );
      expect(
        typeof closeItem?.click,
        `${menu.platform}: Close must have a click handler, since it has no role`,
      ).toBe('function');
      expect(
        menu.commandsFromClicks,
        `${menu.platform}: clicking Close must push menu:closeRequest and nothing else`,
      ).toContain('menu:closeRequest');
    }
  });

  it('carries no role: close anywhere in the menu', () => {
    // Not just the item labelled "Close": a second, role-bearing item added anywhere would
    // reintroduce the bypass under a different name.
    for (const menu of menus) {
      const roles = flatten(menu.items)
        .map((item) => item.role)
        .filter((role): role is string => role !== undefined);
      expect(
        roles.filter((role) => role.toLowerCase() === 'close'),
        `${menu.platform}: an item carries role: 'close'`,
      ).toEqual([]);
    }
  });

  it('carries no role: close anywhere in src/main either', () => {
    // The static backstop, for a close that is wired outside the template builder.
    const code = joinCode(readSources('src/main'));
    expect(
      /role\s*:\s*['"]close['"]/.test(code),
      "src/main contains role: 'close'. Closing must go through the renderer's answer on window:resolveClose, never through an Electron role.",
    ).toBe(false);
  });
});

// 0.1.8: each Session item is enabled only when what it acts on is there.
describe('the Session menu', () => {
  function sessionItems(state?: { open: boolean; hasWindow: boolean; canReopen: boolean }): Map<string, boolean> {
    const result = callSafely((builder as MainExport).fn, [
      {
        platform: 'darwin',
        appName: 'belayterm',
        isDevelopment: false,
        onCommand: () => undefined,
        onOpenHelpLink: () => undefined,
        ...(state === undefined ? {} : { session: state }),
      },
    ]);
    const items = flatten(result.ok && looksLikeMenu(result.value) ? result.value : []);
    const menu = items.find((item) => item.label === 'Session');
    return new Map((menu?.submenu ?? []).filter((item) => item.label !== undefined).map((item) => [item.label ?? '', item.enabled !== false]));
  }

  it('offers nothing while nothing is open and nothing can be reopened', () => {
    for (const enabled of sessionItems().values()) expect(enabled).toBe(false);
  });

  it('offers Detach, New Window, Rename and Kill Window for an open session with a window', () => {
    const items = sessionItems({ open: true, hasWindow: true, canReopen: false });
    expect(Object.fromEntries(items)).toEqual({
      Attach: false,
      Detach: true,
      'Detach All': false,
      'New Window': true,
      'Rename Session…': true,
      'Kill Window…': true,
    });
  });

  it('offers Kill Window… only when a window is shown', () => {
    expect(sessionItems({ open: true, hasWindow: false, canReopen: false }).get('Kill Window…')).toBe(false);
  });

  it('offers Attach only when the last session can be reopened', () => {
    const items = sessionItems({ open: false, hasWindow: false, canReopen: true });
    expect(items.get('Attach')).toBe(true);
    expect(items.get('Detach')).toBe(false);
  });
});

describe('menu coverage of the push channel', () => {
  it('wires every MAIN_EVENTS command to a menu item', () => {
    // Phase 1's claim is that the route is proven end to end. Clicking every item in the built
    // template should therefore account for every command in the contract.
    for (const menu of menus) {
      const pushed = new Set(menu.commandsFromClicks);
      for (const event of MAIN_EVENTS) {
        expect(
          pushed.has(event),
          `${menu.platform}: no menu item pushes "${event}". If a command is deliberately pushed from somewhere other than the menu, this expectation needs revisiting — do not delete it silently.`,
        ).toBe(true);
      }
    }
  });

  it('pushes nothing that is not in MAIN_EVENTS', () => {
    for (const menu of menus) {
      const unexpected = [...new Set(menu.commandsFromClicks)].filter(
        (command) => !(MAIN_EVENTS as readonly string[]).includes(command),
      );
      expect(unexpected, `${menu.platform}: a menu item pushes an unenumerated command`).toEqual(
        [],
      );
    }
  });
});
