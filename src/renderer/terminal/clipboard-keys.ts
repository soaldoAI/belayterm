/**
 * Copy and paste keys for the terminal on Windows and Linux.
 *
 * There, Ctrl+C has to reach the program (it is how you stop one), so the terminal convention
 * is Ctrl+Shift+C to copy and Ctrl+Shift+V to paste, as in Windows Terminal and GNOME
 * Terminal. xterm.js does not know that convention: it sent Ctrl+Shift+C to the program as a
 * plain Ctrl+C, so the copy key stopped whatever was running (e2e with real keys, 2026-12-23).
 *
 * macOS needs none of this: ⌘C and ⌘V are the Edit menu's, and no terminal program sees ⌘.
 */

export type ClipboardKey = 'copy' | 'paste';

/** The part of a KeyboardEvent this looks at, so it can be tested without a DOM. */
export interface KeyLike {
  type: string;
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** `code`, not `key`: the physical C and V, whatever the keyboard layout calls them. */
export function clipboardKey(event: KeyLike, isMac: boolean): ClipboardKey | null {
  if (isMac || !event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) {
    return null;
  }
  if (event.code === 'KeyC') return 'copy';
  if (event.code === 'KeyV') return 'paste';
  return null;
}

/**
 * Every Ctrl+Shift+<letter> off macOS belongs to the app, not the program: the Session
 * menu's shortcuts live there (Ctrl+Shift+D detaches), and xterm.js sent them on as plain
 * Ctrl+<letter> — so Ctrl+Shift+D reached the shell as Ctrl+D, which can log it out. Left
 * unhandled by the terminal, the key goes to the menu. Programs lose nothing: a terminal
 * cannot tell Ctrl+Shift+<letter> from Ctrl+<letter> anyway.
 */
export function isAppShortcut(event: KeyLike, isMac: boolean): boolean {
  return !isMac && event.ctrlKey && event.shiftKey && !event.altKey && !event.metaKey && /^Key[A-Z]$/.test(event.code);
}

/**
 * Right-click in a terminal on Windows and Linux, as Windows Terminal and PuTTY do it: with
 * text selected it copies the selection, otherwise it pastes (issue #40: select in
 * one terminal, right-click in another). Before, right-click did nothing at all. macOS keeps
 * its own convention — ⌘C and ⌘V — so null there, and the click is left alone.
 */
export function rightClickAction(hasSelection: boolean, isMac: boolean): ClipboardKey | null {
  if (isMac) return null;
  return hasSelection ? 'copy' : 'paste';
}

/** The renderer has no `process`; the user agent is what it can see. */
export function runningOnMac(userAgent: string): boolean {
  return /\bMac/.test(userAgent);
}
