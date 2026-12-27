/**
 * Fetches one release file for the in-app download (update-download.ts), following GitHub's
 * redirect to its storage host ONLY while every hop is a release host.
 *
 * Regression (owner 2026-12-27, "cannot download": "GitHub sent something that is not a
 * belayterm installer"): this used `net.fetch` with `redirect: 'follow'`, whose Response has
 * an EMPTY `url` in Electron (checked against GitHub with Electron 45), so the final-host check
 * in update-download.ts refused every download. `redirect: 'manual'` in `net.fetch` only
 * rejects ("Redirect was cancelled"). `net.request` reports each redirect before following it,
 * so the hop is checked here and the real final URL is handed on for the check there.
 *
 * No cookies, no credentials, a generic User-Agent; a whole installer on a slow line gets half
 * an hour.
 */
import { Readable } from 'node:stream';

import { RELEASE_HOSTS, type DownloadResponse } from './update-download.js';

/** GitHub answers with one redirect; a few more is still a release, a loop is not. */
export const MAX_REDIRECTS = 5;
const TIMEOUT_MS = 30 * 60_000;

export function isReleaseUrl(text: string): boolean {
  try {
    const url = new URL(text);
    return url.protocol === 'https:' && RELEASE_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

/** The parts of Electron's ClientRequest this uses. */
export interface ReleaseRequest {
  setHeader(name: string, value: string): void;
  on(event: 'redirect', listener: (statusCode: number, method: string, redirectUrl: string) => void): unknown;
  on(event: 'response', listener: (response: ReleaseIncoming) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  followRedirect(): void;
  abort(): void;
  end(): void;
}

/** Electron's IncomingMessage: a Node Readable with a status and headers. */
export type ReleaseIncoming = Readable & {
  statusCode: number;
  headers: Record<string, string | string[]>;
};

export type MakeRequest = (options: {
  url: string;
  method: 'GET';
  redirect: 'manual';
  credentials: 'omit';
  useSessionCookies: false;
}) => ReleaseRequest;

export function fetchReleaseFile(makeRequest: MakeRequest, url: string): Promise<DownloadResponse> {
  return new Promise((resolve, reject) => {
    if (!isReleaseUrl(url)) {
      reject(new Error('not a release URL'));
      return;
    }
    let finalUrl = url;
    let redirects = 0;
    let settled = false;
    const request = makeRequest({ url, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    const timer = setTimeout(() => {
      request.abort();
      fail(new Error('timed out'));
    }, TIMEOUT_MS);
    function fail(error: Error): void {
      clearTimeout(timer);
      if (!settled) {
        settled = true;
        reject(error);
      }
    }
    request.setHeader('User-Agent', 'belayterm');
    request.on('redirect', (_statusCode, _method, redirectUrl) => {
      redirects += 1;
      if (redirects > MAX_REDIRECTS || !isReleaseUrl(redirectUrl)) {
        // Never followed: nothing is fetched from a host that is not GitHub's.
        request.abort();
        fail(new Error('redirect refused'));
        return;
      }
      finalUrl = redirectUrl;
      request.followRedirect();
    });
    request.on('response', (response) => {
      if (settled) return;
      settled = true;
      response.on('end', () => clearTimeout(timer));
      response.on('error', () => clearTimeout(timer));
      const status = response.statusCode;
      resolve({
        ok: status >= 200 && status < 300,
        status,
        url: finalUrl,
        headers: {
          get(name) {
            const value = response.headers[name.toLowerCase()];
            return Array.isArray(value) ? (value[0] ?? null) : (value ?? null);
          },
        },
        body: Readable.toWeb(response) as ReadableStream<Uint8Array>,
      });
    });
    request.on('error', fail);
    request.end();
  });
}
