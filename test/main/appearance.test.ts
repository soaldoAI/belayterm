import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_APPEARANCE,
  loadAppearance,
  loadHostChoice,
  loadUpdateCheck,
  parseAppearance,
  saveAppearance,
  saveHostChoice,
  saveUpdateCheck,
} from '../../src/main/appearance';
import { buildMenuTemplate } from '../../src/main/menu';
import type { MenuItemConstructorOptions } from 'electron';

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'belayterm-appearance-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('appearance preference', () => {
  it('defaults to dark', () => {
    expect(DEFAULT_APPEARANCE).toBe('dark');
    expect(loadAppearance(scratch())).toBe('dark');
  });

  it('accepts exactly system, light and dark', () => {
    for (const ok of ['system', 'light', 'dark']) expect(parseAppearance(ok)).toBe(ok);
    for (const bad of ['Dark', 'black', '', ' dark', null, 1, {}, ['dark']]) {
      expect(parseAppearance(bad)).toBeNull();
    }
  });

  it('round-trips through the file, readable by the owner only', () => {
    const dir = scratch();
    saveAppearance(dir, 'light');
    expect(loadAppearance(dir)).toBe('light');
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'preferences.json')).mode & 0o077).toBe(0);
    }
  });

  it('falls back to the default on a corrupt or hand-edited file', () => {
    const dir = scratch();
    for (const content of ['not json', '"dark"', 'null', '{"appearance":"purple"}']) {
      writeFileSync(join(dir, 'preferences.json'), content);
      expect(loadAppearance(dir)).toBe('dark');
    }
  });

  it('stores nothing but the appearance', () => {
    const dir = scratch();
    saveAppearance(dir, 'system');
    expect(JSON.parse(readFileSync(join(dir, 'preferences.json'), 'utf8'))).toEqual({
      appearance: 'system',
    });
  });
});

describe('View → Appearance', () => {
  function appearanceItems(
    options: Partial<Parameters<typeof buildMenuTemplate>[0]>,
  ): MenuItemConstructorOptions[] {
    const template = buildMenuTemplate({
      platform: 'darwin',
      appName: 'belayterm',
      isDevelopment: false,
      onCommand: () => undefined,
      onOpenHelpLink: () => undefined,
      ...options,
    });
    const view = template.find((menu) => menu.label === 'View');
    const submenu = view?.submenu as MenuItemConstructorOptions[];
    const item = submenu.find((entry) => entry.label === 'Appearance');
    return item?.submenu as MenuItemConstructorOptions[];
  }

  it('offers the three choices as radio items, the current one checked', () => {
    const items = appearanceItems({ appearance: 'light', onSetAppearance: () => undefined });
    expect(items.map((item) => [item.label, item.type, item.checked])).toEqual([
      ['Match System', 'radio', false],
      ['Light', 'radio', true],
      ['Dark', 'radio', false],
    ]);
  });

  it('reports the clicked choice to main', () => {
    const chosen: string[] = [];
    const items = appearanceItems({ appearance: 'dark', onSetAppearance: (a) => chosen.push(a) });
    for (const item of items) {
      (item.click as () => void)();
    }
    expect(chosen).toEqual(['system', 'light', 'dark']);
  });
});

describe('the update-check switch, kept beside the appearance', () => {
  it('is on until switched off, and each preference survives saving the other', () => {
    const dir = scratch();
    expect(loadUpdateCheck(dir)).toBe(true);
    saveAppearance(dir, 'light');
    saveUpdateCheck(dir, false);
    expect(loadUpdateCheck(dir)).toBe(false);
    expect(loadAppearance(dir)).toBe('light');
    saveAppearance(dir, 'system');
    expect(loadUpdateCheck(dir)).toBe(false);
    saveUpdateCheck(dir, true);
    expect(loadAppearance(dir)).toBe('system');
  });

  it('stays on for anything but an explicit false in a hand-edited file', () => {
    const dir = scratch();
    for (const value of ['"no"', '0', 'null', '{}']) {
      writeFileSync(join(dir, 'preferences.json'), `{"updateCheck": ${value}}`);
      expect(loadUpdateCheck(dir), value).toBe(true);
    }
    writeFileSync(join(dir, 'preferences.json'), '[false]');
    expect(loadUpdateCheck(dir)).toBe(true);
  });
});

// RTM F-12: the host choice lives here, beside the other two, and never in ~/.ssh.
describe('the host choice, kept beside the other preferences', () => {
  it('is unanswered until saved, survives the others being saved, and is written 0600', () => {
    const dir = scratch();
    expect(loadHostChoice(dir)).toBeNull();
    saveHostChoice(dir, { aliases: ['web'] });
    saveAppearance(dir, 'light');
    saveUpdateCheck(dir, false);
    expect(loadHostChoice(dir)).toEqual({ aliases: ['web'] });
    saveHostChoice(dir, { all: true });
    expect(loadHostChoice(dir)).toEqual({ all: true });
    expect(loadAppearance(dir)).toBe('light');
    // Windows has no POSIX mode bits (Node reports 0o666 there; the profile's ACL guards it),
    // as host-files.test.ts's expectMode notes. First public CI run, 2026-12-24.
    if (process.platform !== 'win32') {
      expect(statSync(join(dir, 'preferences.json')).mode & 0o777).toBe(0o600);
    }
  });

  it('counts a hand-edited value it cannot read as unanswered, so the question is asked again', () => {
    const dir = scratch();
    for (const value of ['true', '"all"', '{"all": false}', '{"aliases": "web"}', '{"aliases": [1]}']) {
      writeFileSync(join(dir, 'preferences.json'), `{"hosts": ${value}}`);
      expect(loadHostChoice(dir), value).toBeNull();
    }
  });
});
