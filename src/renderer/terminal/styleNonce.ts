/**
 * Hands this page load's style nonce to every `<style>` element our own script creates.
 *
 * Why: xterm.js writes its colours, font and cell sizes into `<style>` elements it makes at
 * run time, and the CSP (src/main/csp.ts) blocks inline styles. Main makes a fresh nonce for
 * each page load, puts it in the CSP and in `<meta name="bt-style-nonce">`
 * (app-protocol.ts), and this gives it to style elements as they are created. Markup injected
 * into the page has no way to carry it, so it still cannot style anything.
 *
 * Patches `createElement` on this one document object, not on the prototype, and only adds an
 * attribute: nothing else about element creation changes. With no nonce on the page (the dev
 * server, where `'unsafe-inline'` is on instead, or a page main did not stamp) it does nothing
 * at all, and the terminal draws unstyled rather than the policy being loosened.
 */
export function styleNonceOf(document: Document): string | null {
  const meta = document.querySelector('meta[name="bt-style-nonce"]');
  const nonce = meta?.getAttribute('content') ?? '';
  return /^[A-Za-z0-9+/]{16,64}={0,2}$/.test(nonce) ? nonce : null;
}

export function installStyleNonce(document: Document): boolean {
  const nonce = styleNonceOf(document);
  if (nonce === null) {
    return false;
  }
  const create = document.createElement.bind(document);
  // The overloads of createElement cannot be restated without losing their types; this keeps
  // the signature and only looks at what comes back.
  document.createElement = ((tagName: string, options?: ElementCreationOptions) => {
    const element = create(tagName, options);
    if (element instanceof HTMLStyleElement) {
      element.nonce = nonce;
    }
    return element;
  }) as typeof document.createElement;
  return true;
}
