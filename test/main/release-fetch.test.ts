/**
 * The in-app download's fetch (release-fetch.ts). Regression for "cannot download" (owner
 * 2026-12-27): Electron's net.fetch hands back an EMPTY url after following GitHub's redirect,
 * so update-download.ts refused every real download. This follows redirects itself, checks
 * every hop is a release host BEFORE following it, and reports the real final URL.
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import { readFileSync } from 'node:fs';

import { fetchReleaseFile, isReleaseUrl, MAX_REDIRECTS, type MakeRequest, type ReleaseIncoming, type ReleaseRequest } from '../../src/main/release-fetch';
import { RELEASE_HOSTS, releaseFileUrl } from '../../src/main/update-download';
import { repoPath } from '../helpers/source';

/** Built from the app's own constants: real hosts are not written out in tests (repo-hygiene). */
const RELEASE = releaseFileUrl('1.0.0', 'SHA256SUMS.txt');
const onHost = (host: string | undefined, path = '/asset'): string => {
  const url = new URL(RELEASE);
  url.hostname = host ?? '';
  url.pathname = path;
  return url.toString();
};
const STORAGE = `${onHost(RELEASE_HOSTS[2])}?sig=x`;

interface FakeRequest extends ReleaseRequest {
  options: Parameters<MakeRequest>[0];
  headers: Record<string, string>;
  followed: number;
  aborted: boolean;
  ended: boolean;
}

/** A request that redirects through `hops`, then answers `status` with `body`. */
function fakeServer(hops: string[], status = 200, body = 'abc', headers: Record<string, string> = { 'content-length': '3' }): { make: MakeRequest; made: FakeRequest[] } {
  const made: FakeRequest[] = [];
  const make: MakeRequest = (options) => {
    const emitter = new EventEmitter();
    let hop = 0;
    const respond = (): void => {
      const incoming = Object.assign(Readable.from([Buffer.from(body)]), { statusCode: status, headers }) as ReleaseIncoming;
      emitter.emit('response', incoming);
    };
    const next = (): void => {
      if (hop < hops.length) {
        const to = hops[hop];
        hop += 1;
        emitter.emit('redirect', 302, 'GET', to);
      } else {
        respond();
      }
    };
    const request: FakeRequest = {
      options,
      headers: {},
      followed: 0,
      aborted: false,
      ended: false,
      setHeader: (name, value) => {
        request.headers[name] = value;
      },
      on: ((event: string, listener: (...args: unknown[]) => void) => {
        emitter.on(event, listener);
        return request;
      }) as FakeRequest['on'],
      followRedirect: () => {
        request.followed += 1;
        queueMicrotask(next);
      },
      abort: () => {
        request.aborted = true;
      },
      end: () => {
        request.ended = true;
        queueMicrotask(next);
      },
    };
    made.push(request);
    return request;
  };
  return { make, made };
}

async function text(stream: ReadableStream<Uint8Array> | null): Promise<string> {
  let out = '';
  for await (const chunk of stream as unknown as AsyncIterable<Uint8Array>) out += Buffer.from(chunk).toString();
  return out;
}

describe('fetchReleaseFile', () => {
  it('follows GitHub\'s redirect to its storage and reports the REAL final URL (regression: it was empty)', async () => {
    const { make, made } = fakeServer([STORAGE]);
    const response = await fetchReleaseFile(make, RELEASE);
    expect(response.url).toBe(STORAGE);
    expect(response).toMatchObject({ ok: true, status: 200 });
    expect(response.headers.get('Content-Length')).toBe('3');
    expect(await text(response.body)).toBe('abc');
    expect(made[0]?.followed).toBe(1);
  });

  it('asks without cookies or credentials, with a generic User-Agent, and follows nothing by itself', async () => {
    const { make, made } = fakeServer([]);
    await fetchReleaseFile(make, RELEASE);
    expect(made[0]?.options).toEqual({ url: RELEASE, method: 'GET', redirect: 'manual', credentials: 'omit', useSessionCookies: false });
    expect(made[0]?.headers).toEqual({ 'User-Agent': 'belayterm' });
  });

  it('never follows a redirect to a host that is not GitHub\'s', async () => {
    for (const to of ['https://example.com/belayterm.dmg', STORAGE.replace(/^https:/, 'http:'), onHost(`${RELEASE_HOSTS[2] ?? ''}.example.com`), 'not a url']) {
      const { make, made } = fakeServer([to]);
      await expect(fetchReleaseFile(make, RELEASE), to).rejects.toThrow('redirect refused');
      expect(made[0]?.followed).toBe(0);
      expect(made[0]?.aborted).toBe(true);
    }
  });

  it('gives up on a redirect loop', async () => {
    const { make, made } = fakeServer(Array.from({ length: MAX_REDIRECTS + 1 }, () => STORAGE));
    await expect(fetchReleaseFile(make, RELEASE)).rejects.toThrow('redirect refused');
    expect(made[0]?.followed).toBe(MAX_REDIRECTS);
  });

  it('asks nothing of a URL that is not a release host\'s', async () => {
    const { make, made } = fakeServer([]);
    await expect(fetchReleaseFile(make, 'https://example.com/x')).rejects.toThrow();
    expect(made).toEqual([]);
  });

  it('passes a failed answer on as not ok, for update-download.ts to report', async () => {
    const { make } = fakeServer([STORAGE], 404, 'Not Found', {});
    const response = await fetchReleaseFile(make, RELEASE);
    expect(response).toMatchObject({ ok: false, status: 404, url: STORAGE });
    expect(response.headers.get('content-length')).toBeNull();
  });

  it('knows the release hosts and nothing else', () => {
    for (const host of RELEASE_HOSTS) expect(isReleaseUrl(onHost(host)), host).toBe(true);
    expect(isReleaseUrl(onHost(`api.${RELEASE_HOSTS[0] ?? ''}`))).toBe(false);
    expect(isReleaseUrl(onHost(RELEASE_HOSTS[0]).replace(/^https:/, 'http:'))).toBe(false);
    expect(isReleaseUrl('https://example.com/x')).toBe(false);
    expect(isReleaseUrl('')).toBe(false);
  });

  it('is what the app downloads through: net.request, never net.fetch for a release file', () => {
    const index = readFileSync(repoPath('src', 'main', 'index.ts'), 'utf8');
    expect(index).toMatch(/fetch: \(url\) => fetchReleaseFile\(\(options\) => net\.request\(options\) as unknown as ReleaseRequest, url\),/);
    expect(index).not.toMatch(/function fetchReleaseFile/);
  });
});
