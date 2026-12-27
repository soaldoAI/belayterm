/**
 * The Electron stand-in must have every `app` method index.ts calls. Regression: index.ts
 * began calling app.setAppUserModelId on Windows (download-notice.ts, 2026-12-27) and every
 * test that starts index.ts failed on Windows CI only, "app.setAppUserModelId is not a
 * function", because the stand-in lacked it and Linux and macOS never reach that line.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import { electronMock } from '../helpers/electron-mock';
import { repoPath } from '../helpers/source';

describe('the Electron stand-in', () => {
  it('has every app method index.ts calls, whichever system the test runs on', () => {
    const index = readFileSync(repoPath('src', 'main', 'index.ts'), 'utf8');
    const called = new Set([...index.matchAll(/\bapp\??\.(\w+)\??\.?\(/g)].map((match) => match[1] ?? ''));
    const app = electronMock()['app'] as Record<string, unknown>;
    expect(called.size).toBeGreaterThan(5);
    for (const name of called) {
      expect(typeof app[name], `electron-mock's app has no ${name}()`).toBe('function');
    }
  });
});
