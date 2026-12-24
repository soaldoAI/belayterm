/**
 * The one place that decides whether a URL may be handed to the operating system.
 *
 * Shared by the `app:openExternal` IPC handler and by the window-open handler in
 * `security.ts`, because a `target="_blank"` link and an IPC call must not be able to reach
 * different sets of schemes. If a second caller ever needs a different rule, that is a
 * security decision and belongs in review, not in a second copy of this function.
 */

/**
 * An allowlist, never a denylist. `file:`, `smb:`, `vscode:`, `ms-msdt:` and every other
 * scheme a compromised renderer might reach for are rejected by not being on it — including
 * schemes that do not exist yet. A denylist would have to be right about all of them forever.
 */
const ALLOWED_PROTOCOLS: ReadonlySet<string> = new Set(['http:', 'https:']);

/**
 * Long enough for any legitimate documentation link; short enough that a renderer cannot use
 * `shell.openExternal` as a channel for shipping a payload into a command line.
 */
const MAX_URL_LENGTH = 2048;

/**
 * Returns the parsed URL when it is safe to open, or `null` when it is not.
 *
 * Returns rather than throws, and never includes the input in any message, because callers on
 * both sides of this are forbidden from logging hostnames (CLAUDE.md: "Logs never contain
 * hostnames, usernames or key material") and a thrown Error's message travels back across the
 * IPC boundary.
 */
export function parseExternalUrl(candidate: unknown): URL | null {
  if (typeof candidate !== 'string') {
    return null;
  }
  if (candidate.length === 0 || candidate.length > MAX_URL_LENGTH) {
    return null;
  }

  let parsed: URL;
  try {
    // Absolute URLs only: no base is supplied, so a relative string throws and is rejected.
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (!ALLOWED_PROTOCOLS.has(parsed.protocol)) {
    return null;
  }

  // A URL with a scheme but no host ("http://") cannot be opened meaningfully, and an empty
  // host is the shape several URL-parser confusion bugs take.
  if (parsed.hostname.length === 0) {
    return null;
  }

  /*
   * No embedded credentials. Two reasons, either of which is sufficient:
   *   - `https://example.com@evil.invalid/` is the oldest URL-spoofing trick there is, and it
   *     reads as trustworthy right up to the `@`.
   *   - a password in a URL ends up in the browser's history and its address bar. This app
   *     exists to keep credentials out of places they should not be (CLAUDE.md security
   *     rule 1), so handing one to another program is not something it should be able to do.
   * belayterm has no legitimate reason to open such a URL.
   */
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    return null;
  }

  return parsed;
}
