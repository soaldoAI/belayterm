/**
 * The update notice (main/update-check.ts): what counts as a newer release, which links main
 * builds, and that a hostile or broken answer from the network can do nothing but be ignored.
 */
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import {
  CHECK_INTERVAL_MS,
  createUpdateChecker,
  downloadUrl,
  installerName,
  isNewer,
  LATEST_RELEASE_API,
  NoPublicRelease,
  parseLatestRelease,
  releasePageUrl,
  type UpdateCheckerOptions,
} from '../../src/main/update-check';

/*
 * Where the project lives, from package.json's homepage, so these tests name no host of their
 * own (repo-hygiene.test.ts) and fail if the project moves without the update check moving too.
 */
const HOME = (JSON.parse(readFileSync('package.json', 'utf8')) as { homepage: string }).homepage;
/** GitHub's API names a repository at /repos/<owner>/<name> on its own api host. */
const apiUrl = new URL(HOME);
apiUrl.hostname = `api.${apiUrl.hostname}`;
apiUrl.pathname = `/repos${apiUrl.pathname}`;
const API = apiUrl.toString();

const release = (tag: unknown, extra: Record<string, unknown> = {}): unknown => ({
  tag_name: tag,
  draft: false,
  prerelease: false,
  ...extra,
});

describe('reading the latest release', () => {
  it('takes the version of a published final release', () => {
    expect(parseLatestRelease(release('v0.1.5'))).toBe('0.1.5');
    expect(parseLatestRelease(release('1.2.3'))).toBe('1.2.3');
  });

  it('ignores drafts, pre-releases and anything that is not x.y.z', () => {
    expect(parseLatestRelease(release('v0.2.0', { draft: true }))).toBeNull();
    expect(parseLatestRelease(release('v0.2.0', { prerelease: true }))).toBeNull();
    for (const tag of ['v0.2.0-beta', 'v0.2', 'latest', 'v0.2.0/../../x', '', 5, null]) {
      expect(parseLatestRelease(release(tag)), String(tag)).toBeNull();
    }
    expect(parseLatestRelease(null)).toBeNull();
    expect(parseLatestRelease('v0.2.0')).toBeNull();
  });
});

describe('comparing versions', () => {
  it('orders by number, not text', () => {
    expect(isNewer('0.1.10', '0.1.9')).toBe(true);
    expect(isNewer('0.2.0', '0.1.99')).toBe(true);
    expect(isNewer('1.0.0', '0.9.9')).toBe(true);
    expect(isNewer('0.1.4', '0.1.4')).toBe(false);
    expect(isNewer('0.1.3', '0.1.4')).toBe(false);
    expect(isNewer('nonsense', '0.1.4')).toBe(false);
  });
});

describe('the links main opens', () => {
  it("are built from fixed strings and the version, under the project's own homepage only", () => {
    expect(releasePageUrl('0.1.5')).toBe(`${HOME}/releases/tag/v0.1.5`);
    expect(downloadUrl('0.1.5', 'darwin', 'arm64')).toBe(`${HOME}/releases/download/v0.1.5/belayterm-mac-arm64.dmg`);
    expect(LATEST_RELEASE_API).toBe(`${API}/releases/latest`);
  });

  it('name the installer release.yml builds for each platform', () => {
    expect(installerName('darwin', 'arm64')).toBe('belayterm-mac-arm64.dmg');
    expect(installerName('darwin', 'x64')).toBe('belayterm-mac-x64.dmg');
    expect(installerName('win32', 'x64')).toBe('belayterm-windows-setup.exe');
    expect(installerName('win32', 'arm64')).toBe('belayterm-windows-setup.exe');
    expect(installerName('linux', 'x64')).toBe('belayterm-linux-x86_64.AppImage');
  });
});

function harness(overrides: Partial<UpdateCheckerOptions> = {}) {
  const opened: string[] = [];
  const saved: boolean[] = [];
  const timers: { run: () => void; ms: number; cancelled: boolean }[] = [];
  let changes = 0;
  let answer: unknown = release('v0.1.5');
  const fetched: string[] = [];
  const checker = createUpdateChecker({
    currentVersion: '0.1.4',
    enabled: true,
    platform: 'darwin',
    arch: 'arm64',
    fetchJson: (url) => {
      fetched.push(url);
      return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
    },
    onChange: () => {
      changes += 1;
    },
    openExternal: (url) => opened.push(url),
    saveEnabled: (value) => saved.push(value),
    setTimer: (run, ms) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    ...overrides,
  });
  return {
    checker,
    opened,
    saved,
    timers,
    fetched,
    changes: () => changes,
    answer: (value: unknown) => (answer = value),
  };
}

describe('the checker', () => {
  it('reports a newer version once, and opens only the links it built', async () => {
    const h = harness();
    await h.checker.checkNow();
    expect(h.fetched).toEqual([LATEST_RELEASE_API]);
    expect(h.checker.state()).toEqual({ enabled: true, available: '0.1.5', download: { phase: 'idle' } });
    expect(h.changes()).toBe(1);
    await h.checker.checkNow();
    expect(h.changes()).toBe(1);
    h.checker.open('download');
    h.checker.open('notes');
    expect(h.opened).toEqual([
      `${HOME}/releases/download/v0.1.5/belayterm-mac-arm64.dmg`,
      `${HOME}/releases/tag/v0.1.5`,
    ]);
  });

  it('says nothing for the same or an older version, or when the network fails', async () => {
    for (const answer of [release('v0.1.4'), release('v0.1.0'), new Error('offline'), { message: 'Not Found' }]) {
      const h = harness();
      h.answer(answer);
      await h.checker.checkNow();
      expect(h.checker.state().available).toBeNull();
      h.checker.open('download');
      expect(h.opened).toEqual([]);
    }
  });

  it("ignores links in the answer: a release that points elsewhere still opens the project's own", async () => {
    const h = harness();
    h.answer(release('v0.1.5', { html_url: 'https://evil.example.com/', assets: [{ browser_download_url: 'https://evil.example.com/x.dmg' }] }));
    await h.checker.checkNow();
    h.checker.open('download');
    expect(h.opened[0]?.startsWith(`${HOME}/releases/download/v0.1.5/`)).toBe(true);
  });

  it('makes no request at all while switched off', async () => {
    const h = harness({ enabled: false });
    h.checker.start();
    await h.checker.checkNow();
    expect(h.fetched).toEqual([]);
    expect(h.timers).toEqual([]);
  });

  it('checks at once when switched on, forgets the notice when switched off, and remembers both', async () => {
    const h = harness({ enabled: false });
    h.checker.start();
    h.checker.setEnabled(true);
    expect(h.saved).toEqual([true]);
    expect(h.timers.at(-1)?.ms).toBe(0);
    await h.checker.checkNow();
    expect(h.checker.state().available).toBe('0.1.5');
    h.checker.setEnabled(false);
    expect(h.saved).toEqual([true, false]);
    expect(h.checker.state()).toEqual({ enabled: false, available: null, download: { phase: 'idle' } });
  });

  it('answers what it found, and checks once when asked by hand even while switched off', async () => {
    const h = harness({ enabled: false });
    expect(await h.checker.checkNow()).toBe('off');
    expect(h.fetched).toEqual([]);
    expect(await h.checker.checkNow(true)).toBe('newer');
    h.answer(release('v0.1.4'));
    expect(await h.checker.checkNow(true)).toBe('current');
    h.answer(new Error('offline'));
    expect(await h.checker.checkNow(true)).toBe('failed');
    h.answer({ message: 'Not Found' });
    expect(await h.checker.checkNow(true)).toBe('failed');
  });

  it('checks every four hours, so a release reaches a window left open (0.1.7)', () => {
    expect(CHECK_INTERVAL_MS).toBe(4 * 60 * 60 * 1000);
  });

  it('waits after startup, then checks on its interval', () => {
    const h = harness();
    h.checker.start();
    expect(h.timers[0]?.ms).toBe(15_000);
    h.checker.stop();
    expect(h.timers[0]?.cancelled).toBe(true);
  });
});

// 0.1.9: a private repository (or none released yet) answered "could not reach GitHub, check
// your internet", sending the user to look for a fault they did not have.
describe('downloading in the app', () => {
  type Fetch = NonNullable<UpdateCheckerOptions['downloadInstaller']>;
  function withDownload(): {
    h: ReturnType<typeof harness>;
    files: string[];
    asked: string[];
    finish: (result: Awaited<ReturnType<Fetch>>) => void;
    progress: (received: number, total: number | null) => void;
    done: { ok: boolean; version: string }[];
  } {
    const files: string[] = [];
    const done: { ok: boolean; version: string }[] = [];
    const asked: string[] = [];
    let finish: (result: Awaited<ReturnType<Fetch>>) => void = () => undefined;
    let progress: (received: number, total: number | null) => void = () => undefined;
    const h = harness({
      downloadInstaller: (version, onProgress) => {
        asked.push(version);
        progress = onProgress;
        return new Promise((resolve) => (finish = resolve));
      },
      openFile: (path) => files.push(path),
      onDownloadDone: (outcome) => done.push(outcome),
    });
    return { h, files, asked, finish: (result) => finish(result), progress: (r, t) => progress(r, t), done };
  }
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

  it('fetches the installer itself instead of opening the browser, once at a time', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('download');
    d.h.checker.open('download');
    expect(d.asked).toEqual(['0.1.5']);
    expect(d.h.opened).toEqual([]);
    expect(d.h.checker.state().download).toEqual({ phase: 'downloading', percent: null });
  });

  it('reports progress a percent at a time, not a chunk at a time', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('download');
    const before = d.h.changes();
    d.progress(10, 1000);
    d.progress(11, 1000);
    d.progress(500, 1000);
    expect(d.h.checker.state().download).toEqual({ phase: 'downloading', percent: 50 });
    expect(d.h.changes() - before).toBe(2);
  });

  it('gives the page the file name only, and opens the saved file on the next click', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('download');
    d.finish({ ok: true, path: '/home/alice/Downloads/belayterm-0.1.5-mac-arm64.dmg', fileName: 'belayterm-0.1.5-mac-arm64.dmg' });
    await flush();
    expect(d.h.checker.state().download).toEqual({ phase: 'ready', fileName: 'belayterm-0.1.5-mac-arm64.dmg' });
    expect(JSON.stringify(d.h.checker.state())).not.toContain('/home/alice');
    d.h.checker.open('open');
    d.h.checker.open('download');
    expect(d.files).toEqual(['/home/alice/Downloads/belayterm-0.1.5-mac-arm64.dmg', '/home/alice/Downloads/belayterm-0.1.5-mac-arm64.dmg']);
    expect(d.asked).toHaveLength(1);
  });

  it('opens nothing before a file is saved', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('open');
    d.h.checker.open('download');
    d.h.checker.open('open');
    expect(d.files).toEqual([]);
  });

  it('says why it failed, lets the user try again, or use the browser instead', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('download');
    d.finish({ ok: false, reason: 'checksum' });
    await flush();
    expect(d.h.checker.state().download).toEqual({ phase: 'failed', reason: 'checksum' });
    d.h.checker.open('browser');
    expect(d.h.opened).toEqual([`${HOME}/releases/download/v0.1.5/belayterm-mac-arm64.dmg`]);
    d.h.checker.open('download');
    expect(d.asked).toEqual(['0.1.5', '0.1.5']);
  });

  it('forgets a download when a newer version is announced, and ignores the old one finishing', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('download');
    d.h.answer(release('v0.1.6'));
    await d.h.checker.checkNow();
    expect(d.h.checker.state()).toEqual({ enabled: true, available: '0.1.6', download: { phase: 'idle' } });
    d.finish({ ok: true, path: '/home/alice/Downloads/belayterm-0.1.5-mac-arm64.dmg', fileName: 'belayterm-0.1.5-mac-arm64.dmg' });
    await flush();
    expect(d.h.checker.state().download).toEqual({ phase: 'idle' });
    d.h.checker.open('open');
    expect(d.files).toEqual([]);
  });
});

// Owner 2026-12-27: "after download can I be informed". download-notice.ts does the telling.
describe('the download ending is announced once', () => {
  const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
  function withDownload(): { h: ReturnType<typeof harness>; finish: (ok: boolean) => void; done: { ok: boolean; version: string }[] } {
    const done: { ok: boolean; version: string }[] = [];
    let finish: (ok: boolean) => void = () => undefined;
    const h = harness({
      downloadInstaller: () =>
        new Promise((resolve) => {
          finish = (ok) =>
            resolve(ok ? { ok: true, path: '/home/alice/Downloads/b.dmg', fileName: 'b.dmg' } : { ok: false, reason: 'network' });
        }),
      onDownloadDone: (outcome) => done.push(outcome),
    });
    return { h, finish: (ok) => finish(ok), done };
  }

  it('when saved, and when it failed, naming the version only', async () => {
    const saved = withDownload();
    await saved.h.checker.checkNow();
    saved.h.checker.open('download');
    expect(saved.done).toEqual([]);
    saved.finish(true);
    await flush();
    expect(saved.done).toEqual([{ ok: true, version: '0.1.5' }]);

    const failed = withDownload();
    await failed.h.checker.checkNow();
    failed.h.checker.open('download');
    failed.finish(false);
    await flush();
    expect(failed.done).toEqual([{ ok: false, version: '0.1.5' }]);
  });

  it('not for a download a newer version replaced', async () => {
    const d = withDownload();
    await d.h.checker.checkNow();
    d.h.checker.open('download');
    d.h.answer(release('v0.1.6'));
    await d.h.checker.checkNow();
    d.finish(true);
    await flush();
    expect(d.done).toEqual([]);
  });
});

describe('no public release', () => {
  it('is told apart from a network failure, and announces nothing', async () => {
    const h = harness();
    h.answer(new NoPublicRelease());
    expect(await h.checker.checkNow(true)).toBe('unpublished');
    expect(h.checker.state().available).toBeNull();
    expect(h.changes()).toBe(0);
    h.answer(new Error('offline'));
    expect(await h.checker.checkNow(true)).toBe('failed');
  });
});
