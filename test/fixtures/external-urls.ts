/**
 * The policy for `app:openExternal`, as data.
 *
 * `src/shared/ipc.ts` says: "Opens a URL in the user's browser. Main validates the scheme is
 * http(s)." This is that sentence made executable. No real hostnames: `example.com` and
 * `10.0.0.x` only (CLAUDE.md, Code conventions).
 *
 * Anything that is not http or https is rejected, because `shell.openExternal` hands the string
 * to the OS handler: `file:` reads the user's disk, a custom scheme can launch another app, and
 * `javascript:`/`data:` are script in a trench coat.
 */

export const ACCEPTED_EXTERNAL_URLS: readonly string[] = [
  'https://example.com/',
  'https://example.com',
  'http://example.com/',
  'https://example.com/docs/belayterm#security',
  'https://example.com/search?q=tmux+control+mode',
  // Scheme comparison is case-insensitive per WHATWG URL; `new URL(u).protocol` normalises it.
  'HTTPS://example.com/',
  'https://10.0.0.5:8443/health',
];

export const REJECTED_EXTERNAL_URLS: readonly string[] = [
  // Reads the user's filesystem through the OS handler.
  'file:///etc/passwd',
  'file:///Users/alice/.ssh/id_ed25519',
  'file://10.0.0.5/share',
  // Script.
  'javascript:alert(1)',
  'JavaScript:alert(1)',
  '  javascript:alert(1)',
  'vbscript:msgbox(1)',
  'data:text/html,<script>alert(1)</script>',
  // Custom schemes launch other applications.
  'belayterm://open?session=work',
  'ssh://alice@example.com',
  'ftp://example.com/key.pem',
  'mailto:alice@example.com',
  'tel:+100000000',
  // Embedded credentials: the oldest URL-spoofing trick, and a password in a URL ends up in
  // another program's history. src/main rejects these deliberately; this pins that behaviour.
  'https://example.com@10.0.0.5/',
  'https://alice@example.com/',
  // Internal browser surfaces.
  'chrome://settings',
  'about:blank',
  'devtools://devtools/bundled/inspector.html',
  // Websockets are not a browser navigation.
  'ws://example.com/socket',
  'wss://example.com/socket',
  // Not URLs at all.
  '',
  '   ',
  'not-a-url',
  '//example.com/',
  '/etc/passwd',
];
