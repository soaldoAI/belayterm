/**
 * Serves the renderer from `app://belayterm/`, and nothing but the renderer.
 *
 * Why not `file://`: on a `file://` page, Chromium reads the CSP keyword `'self'` as "any
 * file: URL", so `script-src 'self'` would let injected markup load a script from anywhere on
 * disk. Here `'self'` is `app://belayterm` and this handler is the only thing that answers
 * for it, from the built bundle only. It also lets the packaged app turn off the
 * `GrantFileProtocolExtraPrivileges` fuse. Found by the security review of 2026-12-22.
 */
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { contentSecurityPolicy, stampStyleNonce } from './csp.js';

export const APP_SCHEME = 'app';
export const APP_HOST = 'belayterm';
export const APP_ORIGIN = `${APP_SCHEME}://${APP_HOST}`;
export const APP_ENTRY_URL = `${APP_ORIGIN}/index.html`;

/** What the bundle contains. Anything else is refused rather than guessed at. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
};

/**
 * The file a request may be answered from, or null. Pure, so the traversal checks are tested
 * without Electron: the host must be ours, the path must decode cleanly, must stay inside
 * `root` after resolution, and must have a known type.
 */
export function resolveAppFile(root: string, requestUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(requestUrl);
  } catch {
    return null;
  }
  if (url.protocol !== `${APP_SCHEME}:` || url.host !== APP_HOST || url.username !== '' || url.password !== '') {
    return null;
  }
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0') || pathname.includes('\\')) {
    return null;
  }
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolvedRoot = path.resolve(root);
  const file = path.resolve(resolvedRoot, relative);
  if (!file.startsWith(resolvedRoot + path.sep)) {
    return null;
  }
  return CONTENT_TYPES[path.extname(file).toLowerCase()] === undefined ? null : file;
}

/**
 * Answers one request, with the production CSP as a real header: `onHeadersReceived` is not
 * guaranteed to see responses produced by a protocol handler.
 *
 * The HTML page gets a nonce of its own, made here for this load and never reused: the header
 * allows `<style>` elements carrying it, and `stampStyleNonce` hands it to the page (csp.ts,
 * `styleNonce`, for why the terminal needs it). Everything else gets the policy without one.
 */
export async function serveAppRequest(root: string, requestUrl: string): Promise<Response> {
  const file = resolveAppFile(root, requestUrl);
  if (file === null) {
    return new Response(null, { status: 404 });
  }
  const body = await readFile(file).catch(() => null);
  if (body === null) {
    return new Response(null, { status: 404 });
  }
  const type = CONTENT_TYPES[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
  const headers = (csp: string): Record<string, string> => ({
    'Content-Type': type,
    'Content-Security-Policy': csp,
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
  });
  if (!type.startsWith('text/html')) {
    return new Response(body, { status: 200, headers: headers(contentSecurityPolicy('production')) });
  }
  const nonce = randomBytes(18).toString('base64');
  const page = stampStyleNonce(body.toString('utf8'), nonce);
  // Only promise the nonce in the header if the page actually carries it.
  const csp = page.includes(nonce)
    ? contentSecurityPolicy('production', { styleNonce: nonce })
    : contentSecurityPolicy('production');
  return new Response(page, { status: 200, headers: headers(csp) });
}
