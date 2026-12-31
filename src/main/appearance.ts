/**
 * Light, dark or follow the OS — View → Appearance.
 *
 * Done entirely in main through `nativeTheme.themeSource`: Chromium then reports the chosen
 * scheme to the page as `prefers-color-scheme`, which the renderer's tokens already follow,
 * and the window chrome changes with it. The Settings page reads and sets it over
 * `settings:getAppearance` / `settings:setAppearance`; main stays the one place it lives.
 *
 * The choice is remembered in `<userData>/preferences.json`, beside the update-check switch
 * and the host choice, and nothing else. Each value is read back through its own check, so a hand-edited or
 * corrupt file falls back to the default instead of reaching `nativeTheme` unchecked.
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { APPEARANCES, HOST_SORTS, type Appearance, type HostChoice, type HostSort } from '../shared/ipc.js';
import { isEmptyLayout, parseFolderLayouts, type FolderLayout, type FolderLayouts } from '../shared/folder-layout.js';
import { parseHostChoice } from './host-choice.js';

export { APPEARANCES, type Appearance };

/** Dark by default: a terminal app is looked at all day, and that is what was asked for. */
export const DEFAULT_APPEARANCE: Appearance = 'dark';

export function parseAppearance(value: unknown): Appearance | null {
  return typeof value === 'string' && (APPEARANCES as readonly string[]).includes(value)
    ? (value as Appearance)
    : null;
}

const PREFERENCES_FILE = 'preferences.json';

/** The whole preferences object, or {} when there is none or it is unreadable. */
function readPreferences(userDataDir: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(readFileSync(join(userDataDir, PREFERENCES_FILE), 'utf8'));
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // First launch, or an unreadable file: neither is worth more than the defaults.
  }
  return {};
}

/** Changes one preference and keeps the others. */
function writePreference(userDataDir: string, key: string, value: unknown): void {
  try {
    const next = { ...readPreferences(userDataDir), [key]: value };
    writeFileSync(join(userDataDir, PREFERENCES_FILE), `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  } catch {
    // Not remembering a preference is not worth interrupting anyone for.
  }
}

export function loadAppearance(userDataDir: string): Appearance {
  return parseAppearance(readPreferences(userDataDir)['appearance']) ?? DEFAULT_APPEARANCE;
}

export function saveAppearance(userDataDir: string, appearance: Appearance): void {
  writePreference(userDataDir, 'appearance', appearance);
}

/** The daily update check (update-check.ts): on unless the user switched it off. */
export function loadUpdateCheck(userDataDir: string): boolean {
  return readPreferences(userDataDir)['updateCheck'] !== false;
}

export function saveUpdateCheck(userDataDir: string, enabled: boolean): void {
  writePreference(userDataDir, 'updateCheck', enabled);
}

/**
 * Which hosts to show (RTM F-12): a list of aliases, or "all". Aliases are names the user's own
 * `~/.ssh/config` already holds, kept here so that hiding a host never edits that file. Read
 * back through the same check the IPC channel uses; anything else counts as unanswered.
 */
export function loadHostChoice(userDataDir: string): HostChoice | null {
  return parseHostChoice(readPreferences(userDataDir)['hosts']);
}

export function saveHostChoice(userDataDir: string, choice: HostChoice): void {
  writePreference(userDataDir, 'hosts', choice);
}

/** Most hosts anyone keeps; a longer list is not one a person wrote. */
const MAX_CLOUD_HOSTS = 1000;

/**
 * The hosts whose cloud server the user let belayterm start and stop (RTM F-65): aliases
 * only. Off for every host until switched on. Anything malformed reads as "none".
 */
export function parseCloudHosts(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > MAX_CLOUD_HOSTS) {
    return [];
  }
  return value.filter((alias): alias is string => typeof alias === 'string' && alias.length > 0 && alias.length <= 255);
}

/** RTM F-06a: hosts whose default key may be loaded into the agent. Aliases, as above. */
export function loadDefaultKeyHosts(userDataDir: string): string[] {
  return parseCloudHosts(readPreferences(userDataDir)['defaultKeyHosts']);
}

export function saveDefaultKeyHosts(userDataDir: string, aliases: readonly string[]): void {
  writePreference(userDataDir, 'defaultKeyHosts', [...aliases]);
}

/**
 * The user's own sidebar order (RTM F-12c): aliases, as for the host choice. Hosts not in it
 * keep their config order, after the ones that are. Anything malformed reads as "none".
 */
export function loadHostOrder(userDataDir: string): string[] {
  return parseCloudHosts(readPreferences(userDataDir)['hostOrder']);
}

export function saveHostOrder(userDataDir: string, aliases: readonly string[]): void {
  writePreference(userDataDir, 'hostOrder', [...aliases]);
}

/** One of the Sort menu's words, and nothing else: what main stores and accepts over IPC. */
export function isHostSort(value: unknown): value is HostSort {
  return typeof value === 'string' && (HOST_SORTS as readonly string[]).includes(value);
}

/**
 * The sidebar's sort: the user's own order unless changed. Before 0.1.15 there was only the
 * "Connected first" switch, so a saved `connectedFirst: true` still means `connected`.
 */
export function loadHostSort(userDataDir: string): HostSort {
  const saved = readPreferences(userDataDir);
  if (isHostSort(saved['hostSort'])) {
    return saved['hostSort'];
  }
  return saved['connectedFirst'] === true ? 'connected' : 'own';
}

export function saveHostSort(userDataDir: string, sort: HostSort): void {
  writePreference(userDataDir, 'hostSort', sort);
}

export function loadCloudHosts(userDataDir: string): string[] {
  return parseCloudHosts(readPreferences(userDataDir)['cloudHosts']);
}

export function saveCloudHosts(userDataDir: string, aliases: readonly string[]): void {
  writePreference(userDataDir, 'cloudHosts', [...aliases]);
}

/**
 * The agent bridge (agent-bridge/bridge.ts): whether it is on, its port, and its token
 * ENCRYPTED by the OS keychain (Electron safeStorage), base64. Never the token itself: where
 * the keychain cannot encrypt, the token is not kept at all and a new one is made each start.
 */
export interface BridgePreferences {
  enabled: boolean;
  port: number | null;
  sealedToken: string | null;
}

export function loadBridgePreferences(userDataDir: string): BridgePreferences {
  const value = readPreferences(userDataDir)['agentBridge'];
  const record = typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  const port = record['port'];
  const sealed = record['sealedToken'];
  return {
    enabled: record['enabled'] === true,
    port: typeof port === 'number' && Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : null,
    sealedToken: typeof sealed === 'string' && /^[A-Za-z0-9+/=]{1,4096}$/.test(sealed) ? sealed : null,
  };
}

export function saveBridgePreferences(userDataDir: string, preferences: BridgePreferences): void {
  writePreference(userDataDir, 'agentBridge', preferences);
}

/**
 * One preference, unchecked, for a module that keeps its own parser beside its own logic
 * (ai/ai-settings.ts). The caller must check every field it reads back.
 */
/**
 * Needs attention's notifications (owner 2026-12-27). `needs` (waiting for input, an agent
 * that stopped, or failed)
 * is on unless switched off; `done` (something finished) is off unless switched on, since a
 * shell returning to its prompt is common.
 */
export function loadAttention(userDataDir: string): { needs: boolean; done: boolean } {
  const saved = readPreferences(userDataDir)['attention'];
  const record = typeof saved === 'object' && saved !== null ? (saved as Record<string, unknown>) : {};
  return { needs: record['needs'] !== false, done: record['done'] === true };
}

export function saveAttention(userDataDir: string, settings: { needs: boolean; done: boolean }): void {
  writePreference(userDataDir, 'attention', { needs: settings.needs, done: settings.done });
}

/** The CPU and memory meter in the sidebar (RTM F-27g): shown unless switched off. */
export function loadSystemMeter(userDataDir: string): boolean {
  return readPreferences(userDataDir)['systemMeter'] !== false;
}

export function saveSystemMeter(userDataDir: string, shown: boolean): void {
  writePreference(userDataDir, 'systemMeter', shown);
}

export function loadPreference(userDataDir: string, key: string): unknown {
  return readPreferences(userDataDir)[key];
}

export function savePreference(userDataDir: string, key: string, value: unknown): void {
  writePreference(userDataDir, key, value);
}

/**
 * The user's own folder groups per host (RTM F-27c, F-27d). Read back through the shared
 * check, so a hand-edited entry that fails it is dropped rather than shown.
 */
export function loadFolderLayouts(userDataDir: string): FolderLayouts {
  return parseFolderLayouts(readPreferences(userDataDir)['folderLayouts']);
}

/** Sets one host's layout; an empty one removes the host's entry. */
export function saveFolderLayout(userDataDir: string, hostId: string, layout: FolderLayout): void {
  const next: FolderLayouts = { ...loadFolderLayouts(userDataDir) };
  if (isEmptyLayout(layout)) {
    delete next[hostId];
  } else {
    next[hostId] = layout;
  }
  writePreference(userDataDir, 'folderLayouts', next);
}
