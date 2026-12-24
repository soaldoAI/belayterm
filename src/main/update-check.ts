/**
 * "A new version is available": the one request belayterm makes on its own.
 *
 * Once at startup (after a short delay) and then every four hours, main asks GitHub's public API for
 * the latest release of this repository and compares its version with the running one. The
 * request carries nothing about the user: no id, no hostnames, no settings — a fixed URL and a
 * generic User-Agent. It can be switched off in Settings, and is described in the README.
 *
 * It never installs anything (CLAUDE.md rule 4: updates come only from signed releases, and
 * the builds are not yet signed). It tells the window a version number; the user clicks, and
 * the browser downloads the installer for this platform from the release.
 *
 * Nothing from the response is trusted beyond a version number: the links main opens are built
 * here, from fixed strings and that number, never taken from the JSON.
 */

export const REPOSITORY = 'soaldoAI/belayterm';
export const LATEST_RELEASE_API = `https://api.github.com/repos/${REPOSITORY}/releases/latest`;

/** First check this long after startup: the window and the user's hosts come first. */
export const FIRST_CHECK_DELAY_MS = 15_000;
/**
 * Four hours, not a day (owner, 2026-12-23): a Mac left open across the 0.1.7 release never
 * heard of it, because its one check ran half an hour before the release and the next was a
 * day away. Six requests a day stays far inside GitHub's 60-an-hour anonymous limit.
 */
export const CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000;
/** A release document is a few kilobytes; anything far larger is not one. */
export const MAX_RESPONSE_BYTES = 1024 * 1024;

const VERSION = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

import type { UpdateState } from '../shared/ipc.js';

export type { UpdateState };

/** The version of a published, final release, or null for anything else. */
export function parseLatestRelease(body: unknown): string | null {
  if (typeof body !== 'object' || body === null) {
    return null;
  }
  const release = body as { tag_name?: unknown; draft?: unknown; prerelease?: unknown };
  if (release.draft !== false || release.prerelease !== false || typeof release.tag_name !== 'string') {
    return null;
  }
  const version = release.tag_name.startsWith('v') ? release.tag_name.slice(1) : release.tag_name;
  return VERSION.test(version) ? version : null;
}

/** True when `candidate` is a later version than `current`. Both must be x.y.z. */
export function isNewer(candidate: string, current: string): boolean {
  const a = candidate.match(VERSION);
  const b = current.match(VERSION);
  if (a === null || b === null) {
    return false;
  }
  for (let index = 1; index <= 3; index += 1) {
    const difference = Number(a[index]) - Number(b[index]);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return false;
}

/** The installer a user of this platform downloads; the names release.yml gives them. */
export function installerName(platform: NodeJS.Platform, arch: string): string {
  if (platform === 'darwin') {
    return arch === 'arm64' ? 'belayterm-mac-arm64.dmg' : 'belayterm-mac-x64.dmg';
  }
  if (platform === 'win32') {
    return 'belayterm-windows-setup.exe';
  }
  return 'belayterm-linux-x86_64.AppImage';
}

export function releasePageUrl(version: string): string {
  return `https://github.com/${REPOSITORY}/releases/tag/v${version}`;
}

export function downloadUrl(version: string, platform: NodeJS.Platform, arch: string): string {
  return `https://github.com/${REPOSITORY}/releases/download/v${version}/${installerName(platform, arch)}`;
}

/** What one check found: a newer version, nothing newer, no answer, or not asked (off). */
export type CheckOutcome = 'newer' | 'current' | 'failed' | 'unpublished' | 'off';

/**
 * Thrown by `fetchJson` when GitHub answers 404: it was reached, and there is no public
 * release to read. That is a private repository, or one with no release yet, and saying
 * "check your internet" about it sends the user looking for a fault they do not have.
 */
export class NoPublicRelease extends Error {
  constructor() {
    super('no public release');
    this.name = 'NoPublicRelease';
  }
}

export interface UpdateCheckerOptions {
  currentVersion: string;
  enabled: boolean;
  platform: NodeJS.Platform;
  arch: string;
  /** GETs a URL and answers its parsed JSON, or rejects. Electron's net.fetch in the app. */
  fetchJson: (url: string) => Promise<unknown>;
  /** Called when `available` changes. */
  onChange: () => void;
  /** Opens one of the two URLs this module builds, in the user's browser. */
  openExternal: (url: string) => void;
  /** Remembers the Settings switch. */
  saveEnabled: (enabled: boolean) => void;
  setTimer?: (run: () => void, ms: number) => { cancel(): void };
}

export interface UpdateChecker {
  state(): UpdateState;
  setEnabled(enabled: boolean): void;
  /** Opens the newer release's page, or its installer for this platform. No-op when none. */
  open(which: 'notes' | 'download'): void;
  /**
   * Runs one check now; never rejects. `manual` (Help → Check for Updates…) checks even with
   * the automatic check switched off: the user asked, this once.
   */
  checkNow(manual?: boolean): Promise<CheckOutcome>;
  start(): void;
  stop(): void;
}

const defaultTimer = (run: () => void, ms: number): { cancel(): void } => {
  const handle = setTimeout(run, ms);
  handle.unref?.();
  return { cancel: () => clearTimeout(handle) };
};

export function createUpdateChecker(options: UpdateCheckerOptions): UpdateChecker {
  const setTimer = options.setTimer ?? defaultTimer;
  let enabled = options.enabled;
  let available: string | null = null;
  let timer: { cancel(): void } | null = null;
  let running = false;

  const schedule = (ms: number): void => {
    timer?.cancel();
    timer = running && enabled ? setTimer(() => void checkNow().finally(() => schedule(CHECK_INTERVAL_MS)), ms) : null;
  };

  async function checkNow(manual = false): Promise<CheckOutcome> {
    if (!enabled && !manual) {
      return 'off';
    }
    let latest: string | null = null;
    try {
      latest = parseLatestRelease(await options.fetchJson(LATEST_RELEASE_API));
    } catch (error) {
      // Offline, rate-limited, or GitHub is down: try again later, say nothing now.
      return error instanceof NoPublicRelease ? 'unpublished' : 'failed';
    }
    if (latest === null) {
      return 'failed';
    }
    const next = isNewer(latest, options.currentVersion) ? latest : null;
    if (next !== available) {
      available = next;
      options.onChange();
    }
    return next === null ? 'current' : 'newer';
  }

  return {
    state: () => ({ enabled, available }),
    setEnabled(value) {
      if (value === enabled) {
        return;
      }
      enabled = value;
      options.saveEnabled(value);
      if (!enabled && available !== null) {
        available = null;
        options.onChange();
      }
      schedule(enabled ? 0 : CHECK_INTERVAL_MS);
    },
    open(which) {
      if (available === null) {
        return;
      }
      options.openExternal(
        which === 'notes' ? releasePageUrl(available) : downloadUrl(available, options.platform, options.arch),
      );
    },
    checkNow,
    start() {
      running = true;
      schedule(FIRST_CHECK_DELAY_MS);
    },
    stop() {
      running = false;
      timer?.cancel();
      timer = null;
    },
  };
}
