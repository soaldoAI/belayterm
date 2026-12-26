/**
 * The renderer's cage.
 *
 * `webPreferences` (in `index.ts`) decides what the renderer process *is*; this file decides
 * what it is allowed to *do* once it is running — which responses it sees, where it may
 * navigate, and which device permissions it may ask for. DESIGN.md §6.
 */
import type { Session, WebContents } from 'electron';
import { APP_ORIGIN } from './app-protocol.js';
import { contentSecurityPolicy, type CspMode } from './csp.js';

/** A response from our own `app://belayterm` handler, which sets its own CSP. */
function isAppPage(url: string): boolean {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}` === APP_ORIGIN;
  } catch {
    return false;
  }
}

/** Any header that would compete with ours. Compared lower-cased; HTTP header names are not case-sensitive. */
const CSP_HEADER_NAMES: ReadonlySet<string> = new Set([
  'content-security-policy',
  'content-security-policy-report-only',
]);

/**
 * Serve the CSP as a real response header on every response in the session.
 *
 * A `<meta>` tag alone is not enough: it only covers documents that are parsed as HTML, it
 * cannot express `frame-ancestors`, and it is trivially absent from anything that is not the
 * entry document. A header covers subresources too.
 *
 * In production the page comes from `app://belayterm` (app-protocol.ts), whose handler puts
 * the same policy on every response itself: responses from a protocol handler are not
 * guaranteed to pass through `onHeadersReceived`. This hook still covers everything else the
 * session loads, and the dev server in development.
 */
export function applyResponseHeaderPolicy(
  targetSession: Session,
  mode: CspMode,
  devServerOrigin: string,
): void {
  const policy = contentSecurityPolicy(mode, { devServerOrigin });

  targetSession.webRequest.onHeadersReceived((details, callback) => {
    if (mode === 'production' && isAppPage(details.url)) {
      /*
       * Our own protocol handler already set this response's policy, with a nonce made for
       * this one page load (app-protocol.ts). Replacing it with the nonce-less copy would
       * block the terminal's styles; adding ours beside it would intersect to the same. Left
       * exactly as the handler made it.
       */
      callback({});
      return;
    }
    const responseHeaders: Record<string, string[]> = {};
    for (const [name, value] of Object.entries(details.responseHeaders ?? {})) {
      // Drop anyone else's CSP rather than adding ours alongside it. Two policies intersect,
      // which is safe but makes "why was this blocked?" much harder to answer.
      if (CSP_HEADER_NAMES.has(name.toLowerCase())) {
        continue;
      }
      responseHeaders[name] = value;
    }

    responseHeaders['Content-Security-Policy'] = [policy];
    // A mis-sniffed content type is how a text file becomes a script.
    responseHeaders['X-Content-Type-Options'] = ['nosniff'];

    callback({ responseHeaders });
  });
}

/**
 * Refuse every device permission.
 *
 * belayterm needs no camera, microphone, geolocation, notifications or USB, so the correct
 * answer to all of them is no — and a handler that says no to everything cannot be tricked
 * into saying yes to one thing. Electron's default is to *grant* several of these for
 * non-remote content, so not installing a handler is itself a decision.
 *
 * Phase 4 note: xterm.js copy/paste through `navigator.clipboard` will need
 * 'clipboard-sanitized-write' allowed explicitly here. The Edit menu's copy/paste roles do not
 * go through this handler and keep working regardless.
 */
export function denyAllPermissions(targetSession: Session): void {
  targetSession.setPermissionRequestHandler((_contents, _permission, callback) => {
    callback(false);
  });
  targetSession.setPermissionCheckHandler(() => false);
}

/**
 * Lock down one webContents. Applied to every webContents the app creates, not just the first
 * window, so a future surface cannot quietly be born without these.
 */
export function hardenWebContents(contents: WebContents): void {
  contents.setWindowOpenHandler(() => {
    /*
     * The renderer never gets to create a window, and never gets to open a link this way:
     * handing a page-chosen https URL to the browser is a way for a compromised renderer to
     * send data out (security review, 2026-12-22). Help-menu links are opened by main, from
     * main's own list; a link in a session goes through attach:openLink, where main checks
     * that the session printed it, or asks the user first (owner 2026-12-26).
     */
    return { action: 'deny' };
  });

  /*
   * Blanket refusal. `will-navigate` does not fire for `loadURL`/`loadFile`, for reloads, or
   * for in-page hash changes, so nothing legitimate in a single-page app needs it: the only
   * things left are a script setting `window.location` and a clicked link, and neither should
   * ever replace the app shell. Overwriting the shell is how a sandboxed renderer would try to
   * get a document loaded under our preload.
   */
  contents.on('will-navigate', (event) => {
    event.preventDefault();
  });

  // `webviewTag` is already false; this is the second lock on the same door.
  contents.on('will-attach-webview', (event) => {
    event.preventDefault();
  });
}
