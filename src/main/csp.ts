/**
 * The Content-Security-Policy belayterm serves its own UI under.
 *
 * Deliberately pure — no Electron import, no I/O — because two independent consumers need the
 * identical string and drift between them would be invisible:
 *   - `src/main/security.ts` attaches it to every response as a real header (authoritative);
 *   - `vite.config.ts` stamps the production policy into the built HTML as a `<meta>` tag
 *     (defence in depth, for the day someone changes how the renderer is loaded).
 */

export type CspMode = 'development' | 'production';

export interface CspOptions {
  /** Origin of the Vite dev server, needed for the HMR socket. Ignored in production. */
  devServerOrigin?: string;
  /**
   * `<meta http-equiv>` silently ignores `frame-ancestors`, `report-uri` and `sandbox`, and
   * Chromium logs a console warning for each. The meta copy therefore drops them; the header
   * copy — the one that actually matters — keeps them.
   */
  forMetaTag?: boolean;
  /**
   * Production only: lets `<style>` elements that carry this nonce apply. xterm.js (the
   * terminal, phase 4) writes its colours, font and cell metrics into `<style>` elements it
   * creates at run time; without this they are blocked and the terminal draws unstyled. A
   * fresh nonce is made for every page load (app-protocol.ts), so markup injected into the
   * page still cannot style anything — only our own script, which can read the nonce, can.
   * Development ignores it: there `'unsafe-inline'` is already on, and a nonce would switch
   * that off (CSP: a nonce makes `'unsafe-inline'` ignored), breaking Vite's injected CSS.
   */
  styleNonce?: string;
}

/** Base64 of a random value, as app-protocol.ts makes them. Anything else is not a nonce. */
const NONCE = /^[A-Za-z0-9+/]{16,64}={0,2}$/;

export function isStyleNonce(value: unknown): value is string {
  return typeof value === 'string' && NONCE.test(value);
}

/**
 * Why each directive is what it is:
 *
 *  default-src 'none'    Start from nothing and name every capability. A directive we forgot
 *                        then fails closed instead of inheriting something permissive.
 *  script-src  'self'    The only scripts are the ones Vite emitted next to index.html.
 *                        NO 'unsafe-eval' — CLAUDE.md security rule 4, "no remote code", and
 *                        eval is how a terminal-shaped app turns stray bytes into execution.
 *                        Development adds 'unsafe-inline' because @vitejs/plugin-react injects
 *                        the React Fast Refresh preamble as an inline module script. That
 *                        relaxation never reaches a build.
 *  style-src   'self'    Production CSS is a file Vite emitted, plus `<style>` elements that
 *                        carry this page load's nonce (see `styleNonce`). Development adds
 *                        'unsafe-inline' because the dev server injects CSS by setting
 *                        textContent on a <style> element. React's `style={{…}}` is unaffected
 *                        either way: it writes through CSSOM, which CSP does not govern.
 *  style-src-attr 'unsafe-inline'
 *                        Style ATTRIBUTES only; `<style>` elements stay under style-src and its
 *                        nonce. xterm.js's DOM renderer writes `style="color:#…"` with
 *                        setAttribute for every 24-bit colour and every colour it lifts to
 *                        meet minimumContrastRatio (`_addStyle` in its bundle, 6.0.0), and has
 *                        no option to do otherwise; blocked, those cells silently show the
 *                        wrong colour. Found by the UI test. A style attribute cannot run
 *                        script, and the way CSS leaks data — fetching a url() — is shut by
 *                        img-src/font-src/connect-src, so this admits presentation, not code.
 *  img-src     'self' data:
 *                        Vite inlines small assets as data: URIs, and icons are inline SVG.
 *                        data: is a real (if small) exfiltration-free risk; remote images are
 *                        not allowed at all, which is the part that matters.
 *  font-src    'self'    Fonts ship with the app. No Google Fonts, no CDN — rule 4 again.
 *  connect-src 'self'    The renderer talks to main over IPC, not over the network. There is
 *                        no API to reach. Development adds the dev server's ws:// origin for
 *                        HMR; 'self' already covers its http:// origin because in development
 *                        the page *is* served from there.
 *  object-src/frame-src/child-src/media-src/manifest-src 'none'
 *                        No plugins, no iframes, no nested browsing contexts. An app that
 *                        cannot be framed and cannot frame anything has no clickjacking or
 *                        frame-confusion surface.
 *  worker-src  'none'    No workers. xterm.js 6's DOM renderer, the one used, needs none
 *                        (checked in its bundle, 2026-12-22); a renderer that did would be a
 *                        deliberate edit here, not an inherited permission.
 *  base-uri    'none'    Stops injected markup from re-pointing every relative URL in the
 *                        document. Does not fall back to default-src, so it must be explicit.
 *  form-action 'none'    There is nothing to submit to. Also does not fall back.
 *  frame-ancestors 'none'
 *                        Nothing may embed us. Also does not fall back.
 *
 * No remote origin appears anywhere in this policy in either mode.
 */
export function contentSecurityPolicy(mode: CspMode, options: CspOptions = {}): string {
  const isDevelopment = mode === 'development';

  const scriptSrc = ["'self'"];
  const styleSrc = ["'self'"];
  const connectSrc = ["'self'"];

  if (!isDevelopment && options.styleNonce !== undefined) {
    if (!isStyleNonce(options.styleNonce)) {
      throw new Error('style nonce is not base64 of a random value');
    }
    styleSrc.push(`'nonce-${options.styleNonce}'`);
  }

  if (isDevelopment) {
    scriptSrc.push("'unsafe-inline'");
    styleSrc.push("'unsafe-inline'");
    const hmrOrigin = webSocketOrigin(options.devServerOrigin);
    if (hmrOrigin !== undefined) {
      connectSrc.push(hmrOrigin);
    }
  }

  const directives: Array<[string, readonly string[]]> = [
    ['default-src', ["'none'"]],
    ['script-src', scriptSrc],
    ['style-src', styleSrc],
    ['style-src-attr', ["'unsafe-inline'"]],
    ['img-src', ["'self'", 'data:']],
    ['font-src', ["'self'"]],
    ['connect-src', connectSrc],
    ['media-src', ["'none'"]],
    ['object-src', ["'none'"]],
    ['frame-src', ["'none'"]],
    ['child-src', ["'none'"]],
    ['worker-src', ["'none'"]],
    ['manifest-src', ["'none'"]],
    ['base-uri', ["'none'"]],
    ['form-action', ["'none'"]],
  ];

  if (options.forMetaTag !== true) {
    directives.push(['frame-ancestors', ["'none'"]]);
  }

  return directives.map(([name, values]) => `${name} ${values.join(' ')}`).join('; ');
}

/** `http://localhost:5173` -> `ws://localhost:5173`, which is where Vite's HMR socket lives. */
function webSocketOrigin(httpOrigin: string | undefined): string | undefined {
  if (httpOrigin === undefined || httpOrigin.length === 0) {
    return undefined;
  }
  try {
    const url = new URL(httpOrigin);
    const scheme = url.protocol === 'https:' ? 'wss:' : 'ws:';
    return `${scheme}//${url.host}`;
  } catch {
    // A malformed BELAYTERM_DEV_SERVER_URL must not silently widen the policy.
    return undefined;
  }
}

/** The `<meta>` the build puts in index.html to carry the page's style nonce to the page. */
export const STYLE_NONCE_META = '<meta name="bt-style-nonce" content="">';

/** An attribute value as an HTML serializer writes it. Vite writes `'` as `&#39;`. */
function decodeAttribute(value: string): string {
  return value.replace(/&#39;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&');
}

function encodeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

const CSP_META = /<meta http-equiv="Content-Security-Policy" content="([^"]*)">/g;

/**
 * Stamps a fresh nonce into the built index.html: into the CSP `<meta>` (both policies apply,
 * so the meta copy must allow it too) and into `STYLE_NONCE_META`, where the page reads it.
 *
 * Fails CLOSED: unless there is exactly one CSP `<meta>`, it holds exactly the production
 * policy, and `STYLE_NONCE_META` appears exactly once, the page is returned unchanged with no
 * nonce anywhere — the terminal then draws unstyled, and nothing is loosened.
 */
export function stampStyleNonce(html: string, nonce: string): string {
  const metas = [...html.matchAll(CSP_META)];
  const [only] = metas;
  if (
    !isStyleNonce(nonce) ||
    metas.length !== 1 ||
    only === undefined ||
    decodeAttribute(only[1] ?? '') !== contentSecurityPolicy('production', { forMetaTag: true }) ||
    html.split(STYLE_NONCE_META).length !== 2
  ) {
    return html;
  }
  const policy = contentSecurityPolicy('production', { forMetaTag: true, styleNonce: nonce });
  return html
    .replace(only[0], () => `<meta http-equiv="Content-Security-Policy" content="${encodeAttribute(policy)}">`)
    .replace(STYLE_NONCE_META, () => `<meta name="bt-style-nonce" content="${nonce}">`);
}
