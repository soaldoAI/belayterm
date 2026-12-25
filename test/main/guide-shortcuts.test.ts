// RTM F-57: the guide's shortcut list and the real menu are one list, and its search finds things.
import type { MenuItemConstructorOptions } from 'electron';
import { describe, expect, it } from 'vitest';

import { buildMenuTemplate } from '../../src/main/menu';
import { GUIDE_SECTIONS } from '../../src/renderer/guide/guide-content';
import { keysText, SHORTCUT_GROUPS } from '../../src/renderer/guide/shortcuts';
import { searchGuide } from '../../src/renderer/components/GuideDialog';

/** Every labelled item with its accelerator and whether it is enabled, as each platform builds it. */
function menuItems(platform: NodeJS.Platform): Map<string, { accelerator: string | null; enabled: boolean }> {
  const template = buildMenuTemplate({
    platform,
    appName: 'belayterm',
    isDevelopment: false,
    onCommand: () => undefined,
    onOpenHelpLink: () => undefined,
    // Everything a session can offer, so every Session item is enabled.
    session: { open: true, hasWindow: true, canReopen: true },
  });
  const found = new Map<string, { accelerator: string | null; enabled: boolean }>();
  const walk = (items: readonly MenuItemConstructorOptions[]): void => {
    for (const item of items) {
      if (item.label !== undefined && item.role === undefined) {
        found.set(item.label, {
          accelerator: typeof item.accelerator === 'string' ? item.accelerator : null,
          enabled: item.enabled !== false,
        });
      }
      if (Array.isArray(item.submenu)) walk(item.submenu);
    }
  };
  walk(template);
  return found;
}

const listed = SHORTCUT_GROUPS.flatMap((group) => group.shortcuts);

describe.each([
  ['darwin', true],
  ['linux', false],
  ['win32', false],
] as const)('Keyboard Shortcuts on %s', (platform, isMac) => {
  const items = menuItems(platform);

  it('lists every working menu shortcut, under the same keys', () => {
    for (const [label, item] of items) {
      if (item.accelerator === null || !item.enabled) continue;
      const entry = listed.find((shortcut) => shortcut.menuLabel === label);
      expect(entry, `"${label}" has a shortcut the guide does not list`).toBeDefined();
      expect(isMac ? entry?.keys.mac : entry?.keys.other, label).toBe(item.accelerator);
    }
  });

  it('lists nothing the menu does not do: each one is an enabled item with that very shortcut', () => {
    for (const shortcut of listed.filter((each) => each.menuLabel !== undefined)) {
      const item = items.get(shortcut.menuLabel ?? '');
      expect(item?.enabled, `"${shortcut.menuLabel}" is not an enabled menu item`).toBe(true);
      expect(item?.accelerator ?? null, shortcut.menuLabel).toBe(isMac ? shortcut.keys.mac : shortcut.keys.other);
    }
  });
});

describe('the menu itself (0.1.10)', () => {
  it('offers New Host…, and no longer offers a Find that does nothing', () => {
    const items = menuItems('linux');
    expect(items.get('New Host…')).toEqual({ accelerator: 'CmdOrCtrl+N', enabled: true });
    expect(items.get('Find…')?.enabled).toBe(false);
    // The in-app guide replaces a Documentation link into a private repository.
    expect(items.has('Documentation')).toBe(false);
    expect(items.get('belayterm Guide')).toEqual({ accelerator: 'F1', enabled: true });
    expect(menuItems('darwin').get('belayterm Guide')).toEqual({ accelerator: null, enabled: true });
  });
});

describe('how keys are written', () => {
  it('as a Mac keyboard says them, and as everyone else’s does', () => {
    expect(keysText('CmdOrCtrl+Shift+A', true)).toBe('⌘⇧A');
    expect(keysText('CmdOrCtrl+Shift+A', false)).toBe('Ctrl+Shift+A');
    expect(keysText('CmdOrCtrl+,', true)).toBe('⌘,');
    expect(keysText('CmdOrCtrl+Plus', false)).toBe('Ctrl++');
    expect(keysText('Ctrl+C', true)).toBe('⌃C');
    expect(keysText('F1', false)).toBe('F1');
    expect(keysText('Up / Down, Home / End', true)).toBe('Up / Down, Home / End');
  });
});

describe('the guide', () => {
  it('has a page for each feature, each with something on it, under a unique id', () => {
    const ids = GUIDE_SECTIONS.map((section) => section.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of GUIDE_SECTIONS) expect(section.blocks.length, section.id).toBeGreaterThan(0);
    for (const feature of ['journal', 'detach', 'agents', 'add', 'edit', 'test', 'choose', 'trust', 'privacy', 'trouble', 'cloud']) {
      expect(ids).toContain(feature);
    }
  });

  it('finds pages by the words people use', () => {
    const ids = (query: string): string[] => searchGuide(query).map((section) => section.id);
    expect(ids('journal')[0]).toBe('journal');
    expect(ids('stop server')[0]).toBe('cloud');
    expect(ids('ec2')).toContain('cloud');
    expect(ids('detach kill')).toContain('detach');
    expect(ids('ssh-add')).toContain('trouble');
    expect(ids('Claude Code')).toContain('agents');
    expect(ids('hotkeys')).toEqual(['shortcuts']);
    expect(ids('zzz-not-a-word')).toEqual([]);
    expect(ids('   ')).toHaveLength(GUIDE_SECTIONS.length + 1);
  });
});
