/**
 * Dev mode cannot be switched on in a packaged build, and cannot load a page from elsewhere.
 *
 * Regression for the security review of 2026-12-22: `BELAYTERM_DEV_SERVER_URL` alone used to
 * turn a packaged app into dev mode and load whatever URL it named, with the preload bridge
 * attached — so anyone who could set an environment variable for the user could drive their
 * SSH connections from a page of their own.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';

const packaged = vi.hoisted(() => ({ value: false }));

vi.mock('electron', async () => {
  const { electronMock } = await import('../helpers/electron-mock');
  const base = electronMock();
  return {
    ...base,
    app: new Proxy(base['app'] as object, {
      get: (target, key): unknown => (key === 'isPackaged' ? packaged.value : (Reflect.get(target, key) as unknown)),
    }),
  };
});

async function loadEnv(environment: Record<string, string | undefined>, isPackaged: boolean) {
  vi.resetModules();
  packaged.value = isPackaged;
  for (const [key, value] of Object.entries(environment)) {
    vi.stubEnv(key, value as string);
  }
  return import('../../src/main/env');
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('dev mode', () => {
  it('is never on in a packaged build, whatever the environment says', async () => {
    const env = await loadEnv({ BELAYTERM_DEV_SERVER_URL: 'http://attacker.example.com/', NODE_ENV: 'development' }, true);
    expect(env.isDevelopment).toBe(false);
  });

  it('is on when unpackaged and asked for', async () => {
    expect((await loadEnv({ NODE_ENV: 'development' }, false)).isDevelopment).toBe(true);
  });
});

describe('the dev server URL', () => {
  it.each([
    ['http://localhost:5173', 'http://localhost:5173'],
    ['http://127.0.0.1:4000/', 'http://127.0.0.1:4000'],
    [' http://localhost:5173 ', 'http://localhost:5173'],
  ])('accepts loopback %j', async (value, expected) => {
    const { parseDevServerUrl } = await loadEnv({}, false);
    expect(parseDevServerUrl(value)).toBe(expected);
  });

  it.each([
    'http://attacker.example.com:5173',
    'https://localhost:5173',
    'http://localhost.example.com:5173',
    'http://user:pass@localhost:5173',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not a url',
    'http://10.0.0.5:5173',
  ])('falls back to the default for %j', async (value) => {
    const { parseDevServerUrl } = await loadEnv({}, false);
    expect(parseDevServerUrl(value)).toBe('http://localhost:5173');
  });
});
