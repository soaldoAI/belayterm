// Checking a paste before it reaches the program (owner 2026-12-26: "show me what I pasted and
// the ability to edit it; now I don't know if I pasted anything when the system asks me").
// A password prompt echoes nothing, so a paste there is invisible; and a paste that ends in a
// new line runs the moment it lands. Remembered in this window's storage: a display choice,
// like the sidebar width, nothing main needs to know.

import { secretIn, type SecretKind } from './secret-shapes';

export type PasteCheck = 'always' | 'multi-line' | 'never';

export const PASTE_CHECKS: readonly PasteCheck[] = ['always', 'multi-line', 'never'];
export const DEFAULT_PASTE_CHECK: PasteCheck = 'always';
const STORAGE_KEY = 'belayterm.pasteCheck';

export function loadPasteCheck(): PasteCheck {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return PASTE_CHECKS.find((check) => check === stored) ?? DEFAULT_PASTE_CHECK;
  } catch {
    return DEFAULT_PASTE_CHECK;
  }
}

export function savePasteCheck(check: PasteCheck): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, check);
  } catch {
    // A choice not remembered is not worth interrupting anyone for.
  }
}

/** Whether this paste is shown for checking first, rather than sent as it is. */
export function needsCheck(check: PasteCheck, text: string): boolean {
  if (text === '') return false;
  if (check === 'always') return true;
  return check === 'multi-line' && /[\r\n]/.test(text);
}

/**
 * What the paste looks like, when it is about to go to an AI agent (RTM F-93). This is asked
 * whatever the setting above says: an agent keeps what it is told, and sends it to its maker.
 */
export function secretForAgent(text: string, toAgent: boolean): SecretKind | null {
  return toAgent ? secretIn(text) : null;
}

export const SECRET_TITLE: Record<SecretKind, string> = {
  'private-key': 'This looks like a private key',
  token: 'This looks like an API key or token',
  password: 'This looks like it holds a password or key',
};

/** "12 characters", "3 lines": what the note after a paste says, never the text itself. */
export function pasteSize(text: string): string {
  const lines = text.split(/\r\n|\r|\n/).length - (/(\r\n|\r|\n)$/.test(text) ? 1 : 0);
  if (lines > 1) return `${String(lines)} lines`;
  const characters = [...text].length;
  return characters === 1 ? '1 character' : `${String(characters)} characters`;
}

/** A paste ending in a new line: a shell runs it as soon as it arrives. */
export function endsWithNewLine(text: string): boolean {
  return /[\r\n]$/.test(text);
}
