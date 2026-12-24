/**
 * The `app://belayterm/` handler: the only thing that answers for the renderer's origin, so
 * the only thing standing between the page's `'self'` and the rest of the disk.
 *
 * Runs the real resolver and the real server against a real directory. A traversal that gets
 * a path out of the bundle is the bug this file exists to catch.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { APP_ENTRY_URL, APP_HOST, APP_ORIGIN, resolveAppFile, serveAppRequest } from '../../src/main/app-protocol';
import { contentSecurityPolicy, STYLE_NONCE_META, stampStyleNonce } from '../../src/main/csp';

const base = mkdtempSync(path.join(tmpdir(), 'belayterm-app-'));
const root = path.join(base, 'renderer');
mkdirSync(path.join(root, 'assets'), { recursive: true });
writeFileSync(path.join(root, 'index.html'), '<!doctype html><title>t</title>');
writeFileSync(path.join(root, 'assets', 'index-abc.js'), 'export {};');
writeFileSync(path.join(root, 'assets', 'index-abc.css'), 'body{}');
writeFileSync(path.join(root, 'assets', 'notes.txt'), 'not part of a bundle');
// A sibling whose name starts with the root's: `startsWith(root)` without the separator would let it through.
mkdirSync(path.join(base, 'renderer-secrets'));
writeFileSync(path.join(base, 'renderer-secrets', 'key.js'), 'secret');
writeFileSync(path.join(base, 'outside.js'), 'secret');

afterAll(() => rmSync(base, { recursive: true, force: true }));

const CSP = contentSecurityPolicy('production');

/** index.html as the build writes it: Vite escapes `'` in the meta's content as `&#39;`. */
function builtPage(policy = contentSecurityPolicy('production', { forMetaTag: true })): string {
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy.replace(/'/g, '&#39;')}">${STYLE_NONCE_META}<title>t</title></head></html>`;
}
const stampedRoot = path.join(base, 'stamped');
mkdirSync(path.join(stampedRoot, 'assets'), { recursive: true });
writeFileSync(path.join(stampedRoot, 'index.html'), builtPage());
writeFileSync(path.join(stampedRoot, 'assets', 'index-abc.js'), 'export {};');
const tamperedRoot = path.join(base, 'tampered');
mkdirSync(tamperedRoot);
writeFileSync(path.join(tamperedRoot, 'index.html'), builtPage("default-src 'none'; style-src 'self' 'unsafe-inline'"));

describe('which file a request is answered from', () => {
  it('serves the entry page, and / as the entry page', () => {
    expect(resolveAppFile(root, APP_ENTRY_URL)).toBe(path.join(root, 'index.html'));
    expect(resolveAppFile(root, `${APP_ORIGIN}/`)).toBe(path.join(root, 'index.html'));
  });

  it('serves the built assets', () => {
    expect(resolveAppFile(root, `${APP_ORIGIN}/assets/index-abc.js`)).toBe(path.join(root, 'assets', 'index-abc.js'));
    expect(resolveAppFile(root, `${APP_ORIGIN}/assets/index-abc.css`)).toBe(path.join(root, 'assets', 'index-abc.css'));
  });

  // Some of these never reach the resolver as a traversal: the URL parser folds `..` and `%2e%2e`
  // away first. The property is the same either way — nothing outside the bundle, and nothing
  // served — so that is what is asserted, for every spelling.
  const outside = (file: string | null): boolean => file !== null && !file.startsWith(root + path.sep);
  it.each([
    ['a plain ..', `${APP_ORIGIN}/../outside.js`],
    ['an encoded ..', `${APP_ORIGIN}/%2e%2e/outside.js`],
    ['an encoded slash', `${APP_ORIGIN}/assets%2f..%2f..%2foutside.js`],
    ['a double-encoded ..', `${APP_ORIGIN}/%252e%252e/outside.js`],
    ['a backslash', `${APP_ORIGIN}/..%5coutside.js`],
    ['a NUL', `${APP_ORIGIN}/index.html%00.js`],
    ['a sibling that shares the prefix', `${APP_ORIGIN}/%2e%2e/renderer-secrets/key.js`],
    ['an encoded sibling', `${APP_ORIGIN}/x%2f..%2f..%2frenderer-secrets%2fkey.js`],
    ['broken percent-encoding', `${APP_ORIGIN}/%E0%A4%A.js`],
  ])('never leaves the bundle for %s, and serves nothing', async (_label, url) => {
    expect(outside(resolveAppFile(root, url))).toBe(false);
    const response = await serveAppRequest(root, url);
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('');
  });

  it('refuses, outright, a path that resolves outside the bundle', () => {
    // These survive URL parsing as an escape (encoded separators), so the containment check is what stops them.
    expect(resolveAppFile(root, `${APP_ORIGIN}/assets%2f..%2f..%2foutside.js`)).toBeNull();
    expect(resolveAppFile(root, `${APP_ORIGIN}/x%2f..%2f..%2frenderer-secrets%2fkey.js`)).toBeNull();
  });

  it.each([
    ['another host', 'app://other/index.html'],
    ['no host', 'app:///index.html'],
    ['credentials', `app://alice:pw@${APP_HOST}/index.html`],
    ['another scheme', 'file:///index.html'],
    ['https', 'https://box.example.com/index.html'],
    ['not a URL', 'index.html'],
  ])('refuses %s', (_label, url) => {
    expect(resolveAppFile(root, url)).toBeNull();
  });

  it('refuses a file type the bundle does not contain, rather than guessing', () => {
    expect(resolveAppFile(root, `${APP_ORIGIN}/assets/notes.txt`)).toBeNull();
  });

  it('ignores a query string and a fragment', () => {
    expect(resolveAppFile(root, `${APP_ENTRY_URL}?x=1#y`)).toBe(path.join(root, 'index.html'));
  });
});

describe('the response', () => {
  it('carries the CSP as a real header, and nosniff, on the page and on scripts', async () => {
    for (const url of [APP_ENTRY_URL, `${APP_ORIGIN}/assets/index-abc.js`]) {
      const response = await serveAppRequest(root, url);
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Security-Policy')).toBe(CSP);
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    }
  });

  it('types a module script as JavaScript, which Chromium requires before it will run one', async () => {
    const response = await serveAppRequest(root, `${APP_ORIGIN}/assets/index-abc.js`);
    expect(response.headers.get('Content-Type')).toMatch(/^text\/javascript/);
  });

  it('answers 404, with no body, for a traversal and for a file that is not there', async () => {
    for (const url of [`${APP_ORIGIN}/%2e%2e/outside.js`, `${APP_ORIGIN}/assets/missing.js`]) {
      const response = await serveAppRequest(root, url);
      expect(response.status).toBe(404);
      expect(await response.text()).toBe('');
    }
  });
});

/*
 * The terminal (xterm.js) writes its styles into <style> elements at run time. Each page load
 * gets a nonce that only those may carry (csp.ts, `styleNonce`): the policy must name it, the
 * page must carry the same one, it must never repeat, and anything unexpected must leave the
 * page exactly as strict as before.
 */
describe('the per-page style nonce', () => {
  const nonceIn = (text: string | null): string | null => /'nonce-([A-Za-z0-9+/=]+)'/.exec(text ?? '')?.[1] ?? null;

  it('puts the same fresh nonce in the header and in the page', async () => {
    const response = await serveAppRequest(stampedRoot, APP_ENTRY_URL);
    const header = response.headers.get('Content-Security-Policy');
    const nonce = nonceIn(header);
    expect(nonce).not.toBeNull();
    expect(header).toBe(contentSecurityPolicy('production', { styleNonce: nonce ?? '' }));
    const page = await response.text();
    expect(page).toContain(`<meta name="bt-style-nonce" content="${nonce ?? ''}">`);
    expect(page).toContain(`&#39;nonce-${nonce ?? ''}&#39;`);
  });

  it('never gives two page loads the same nonce', async () => {
    const seen = new Set<string | null>();
    for (let load = 0; load < 20; load += 1) {
      seen.add(nonceIn((await serveAppRequest(stampedRoot, APP_ENTRY_URL)).headers.get('Content-Security-Policy')));
    }
    expect(seen.size).toBe(20);
    expect(seen.has(null)).toBe(false);
  });

  it('gives scripts and stylesheets the policy without one', async () => {
    const response = await serveAppRequest(stampedRoot, `${APP_ORIGIN}/assets/index-abc.js`);
    expect(response.headers.get('Content-Security-Policy')).toBe(CSP);
  });

  it('adds none to a page whose CSP meta is not exactly the production policy, and leaves it unchanged', async () => {
    const response = await serveAppRequest(tamperedRoot, APP_ENTRY_URL);
    expect(response.headers.get('Content-Security-Policy')).toBe(CSP);
    expect(await response.text()).toBe(builtPage("default-src 'none'; style-src 'self' 'unsafe-inline'"));
  });

  it('adds none to a page with no CSP meta at all', async () => {
    const response = await serveAppRequest(root, APP_ENTRY_URL);
    expect(response.headers.get('Content-Security-Policy')).toBe(CSP);
  });

  it('refuses anything that is not base64 of a random value, rather than writing it into a policy', () => {
    for (const bad of ['', 'short', "abc'; script-src *", 'A'.repeat(200), 'AAAAAAAAAAAAAAAA AAAAAAAA']) {
      expect(stampStyleNonce(builtPage(), bad)).toBe(builtPage());
      expect(() => contentSecurityPolicy('production', { styleNonce: bad })).toThrow();
    }
  });

  it('does not stamp a page that carries the nonce meta twice', () => {
    const doubled = builtPage().replace(STYLE_NONCE_META, STYLE_NONCE_META + STYLE_NONCE_META);
    expect(stampStyleNonce(doubled, 'AAAAAAAAAAAAAAAAAAAAAAAA')).toBe(doubled);
  });

  it('never puts a nonce in the development policy, where it would switch off unsafe-inline for Vite', () => {
    expect(contentSecurityPolicy('development', { styleNonce: 'AAAAAAAAAAAAAAAAAAAAAAAA' })).not.toContain('nonce-');
  });
});
