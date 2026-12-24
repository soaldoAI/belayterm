/**
 * The session-wide header hook (security.ts, `applyResponseHeaderPolicy`).
 *
 * Two jobs that pull in different directions, so both are pinned: every response the session
 * sees gets our CSP — except the pages our own app:// handler served, which already carry a
 * policy with a nonce made for that page load. Overwriting that one would block the terminal's
 * styles; leaving any other response alone would let it set its own policy.
 */
import { describe, expect, it } from 'vitest';

import type { Session } from 'electron';

import { APP_ENTRY_URL, APP_ORIGIN } from '../../src/main/app-protocol';
import { contentSecurityPolicy } from '../../src/main/csp';
import { applyResponseHeaderPolicy } from '../../src/main/security';

type Listener = (
  details: { url: string; responseHeaders?: Record<string, string[]> },
  callback: (response: { responseHeaders?: Record<string, string[]> }) => void,
) => void;

function install(mode: 'production' | 'development'): Listener {
  let listener: Listener | null = null;
  const session = {
    webRequest: {
      onHeadersReceived: (installed: Listener) => {
        listener = installed;
      },
    },
  } as unknown as Session;
  applyResponseHeaderPolicy(session, mode, 'http://localhost:5173');
  if (listener === null) {
    throw new Error('no listener installed');
  }
  return listener;
}

function respond(listener: Listener, url: string, headers: Record<string, string[]>): { responseHeaders?: Record<string, string[]> } {
  let answer: { responseHeaders?: Record<string, string[]> } | null = null;
  listener({ url, responseHeaders: headers }, (response) => {
    answer = response;
  });
  if (answer === null) {
    throw new Error('the listener never answered');
  }
  return answer;
}

const STAMPED = contentSecurityPolicy('production', { styleNonce: 'AAAAAAAAAAAAAAAAAAAAAAAA' });

describe('the response header policy', () => {
  it('leaves the CSP our own app:// handler set exactly as it was, nonce and all', () => {
    const answer = respond(install('production'), APP_ENTRY_URL, { 'Content-Security-Policy': [STAMPED] });
    // An empty answer means "headers unchanged" to Electron.
    expect(answer).toEqual({});
  });

  it('replaces any other response\'s policy with ours, and adds nosniff', () => {
    const answer = respond(install('production'), 'https://box.example.com/x.js', {
      'content-security-policy': ["default-src *"],
      'Content-Type': ['text/javascript'],
    });
    expect(answer.responseHeaders?.['Content-Security-Policy']).toEqual([contentSecurityPolicy('production')]);
    expect(answer.responseHeaders?.['content-security-policy']).toBeUndefined();
    expect(answer.responseHeaders?.['X-Content-Type-Options']).toEqual(['nosniff']);
  });

  it('does not take a look-alike origin for ours', () => {
    for (const url of [`${APP_ORIGIN}.example.com/index.html`, 'app://belayterm-evil/index.html', 'app://x@belayterm.example.com/']) {
      const answer = respond(install('production'), url, {});
      expect(answer.responseHeaders?.['Content-Security-Policy'], url).toEqual([contentSecurityPolicy('production')]);
    }
  });

  it('in development, sets the development policy even on app:// (nothing serves it there)', () => {
    const answer = respond(install('development'), APP_ENTRY_URL, {});
    expect(answer.responseHeaders?.['Content-Security-Policy']).toEqual([
      contentSecurityPolicy('development', { devServerOrigin: 'http://localhost:5173' }),
    ]);
  });
});
