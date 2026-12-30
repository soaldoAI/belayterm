/**
 * Regression: on Windows and Linux, Ctrl+Shift+C reached the program as Ctrl+C and stopped it
 * instead of copying (found with real keys in the e2e run, 2026-12-23).
 */
import { describe, expect, it } from 'vitest';
import { clipboardKey, isAppShortcut, keepsSelection, rightClickAction, runningOnMac, type KeyLike } from '../../src/renderer/terminal/clipboard-keys';

const press = (code: string, mods: Partial<KeyLike> = {}): KeyLike => ({
  type: 'keydown',
  code,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe('copy and paste keys in the terminal', () => {
  it('copies on Ctrl+Shift+C and pastes on Ctrl+Shift+V, off macOS', () => {
    expect(clipboardKey(press('KeyC', { ctrlKey: true, shiftKey: true }), false, true)).toBe('copy');
    expect(clipboardKey(press('KeyC', { ctrlKey: true, shiftKey: true }), false, false)).toBe('copy');
    expect(clipboardKey(press('KeyV', { ctrlKey: true, shiftKey: true }), false, false)).toBe('paste');
  });

  // Request #8 (RTM F-22h): on Windows plain Ctrl+C and Ctrl+V did not copy or paste.
  it('copies on plain Ctrl+C while text is selected, as Windows Terminal does', () => {
    expect(clipboardKey(press('KeyC', { ctrlKey: true }), false, true)).toBe('copy');
  });

  it('pastes on plain Ctrl+V, off macOS', () => {
    expect(clipboardKey(press('KeyV', { ctrlKey: true }), false, false)).toBe('paste');
    expect(clipboardKey(press('KeyV', { ctrlKey: true }), false, true)).toBe('paste');
  });

  it('leaves plain Ctrl+C to the program when nothing is selected: Ctrl+C is how you stop one', () => {
    expect(clipboardKey(press('KeyC', { ctrlKey: true }), false, false)).toBeNull();
  });

  it('leaves other Ctrl keys, and Alt or Meta combinations, alone', () => {
    expect(clipboardKey(press('KeyA', { ctrlKey: true, shiftKey: true }), false, true)).toBeNull();
    expect(clipboardKey(press('KeyD', { ctrlKey: true }), false, true)).toBeNull();
    expect(clipboardKey(press('KeyC', { ctrlKey: true, shiftKey: true, altKey: true }), false, true)).toBeNull();
    expect(clipboardKey(press('KeyC', { ctrlKey: true, shiftKey: true, metaKey: true }), false, true)).toBeNull();
    expect(clipboardKey(press('KeyC', { ctrlKey: true, altKey: true }), false, true)).toBeNull();
    expect(clipboardKey(press('KeyV', { ctrlKey: true, altKey: true }), false, false)).toBeNull();
    expect(clipboardKey(press('KeyC'), false, true)).toBeNull();
  });

  it('does nothing on macOS, where ⌘C and ⌘V are the menu\'s', () => {
    expect(clipboardKey(press('KeyC', { ctrlKey: true, shiftKey: true }), true, true)).toBeNull();
    expect(clipboardKey(press('KeyC', { ctrlKey: true }), true, true)).toBeNull();
    expect(clipboardKey(press('KeyV', { ctrlKey: true }), true, false)).toBeNull();
  });

  it('tells macOS from Windows and Linux by the user agent', () => {
    expect(runningOnMac('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) belayterm/0.1.8')).toBe(true);
    expect(runningOnMac('Mozilla/5.0 (Windows NT 10.0; Win64; x64) belayterm/0.1.8')).toBe(false);
    expect(runningOnMac('Mozilla/5.0 (X11; Linux x86_64) belayterm/0.1.8')).toBe(false);
  });
});

// Regression: Ctrl+Shift+D (Session → Detach) reached the shell as Ctrl+D (0.1.8 work).
describe('app shortcuts in the terminal, off macOS', () => {
  it('leaves every Ctrl+Shift+<letter> to the app menu', () => {
    for (const code of ['KeyD', 'KeyT', 'KeyR', 'KeyK', 'KeyA']) {
      expect(isAppShortcut(press(code, { ctrlKey: true, shiftKey: true }), false), code).toBe(true);
    }
  });

  it('keeps plain Ctrl+<letter>, other keys, and macOS for the terminal', () => {
    expect(isAppShortcut(press('KeyD', { ctrlKey: true }), false)).toBe(false);
    expect(isAppShortcut(press('Digit1', { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isAppShortcut(press('KeyD', { ctrlKey: true, shiftKey: true, altKey: true }), false)).toBe(false);
    expect(isAppShortcut(press('KeyD', { ctrlKey: true, shiftKey: true }), true)).toBe(false);
  });
});

describe('right-click in a terminal (issue #40: right-click did nothing)', () => {
  it('copies the selection on Windows and Linux when there is one', () => {
    expect(rightClickAction(true, false)).toBe('copy');
  });

  it('pastes on Windows and Linux when nothing is selected', () => {
    expect(rightClickAction(false, false)).toBe('paste');
  });

  it('leaves the click alone on macOS, which copies and pastes with ⌘C and ⌘V', () => {
    expect(rightClickAction(true, true)).toBeNull();
    expect(rightClickAction(false, true)).toBeNull();
  });
});

describe('a selection in a program that takes the mouse (it was lost when the mouse moved, or on right-click)', () => {
  const selected = { hasSelection: true, programHasMouse: true, isMac: false };
  const move = { type: 'mousemove', button: 0, buttons: 0 };
  const rightDown = { type: 'mousedown', button: 2, buttons: 2 };

  it('is kept while the mouse moves, and for the right-click that copies it', () => {
    expect(keepsSelection(move, selected)).toBe(true);
    expect(keepsSelection(move, { ...selected, isMac: true })).toBe(true);
    expect(keepsSelection(rightDown, selected)).toBe(true);
  });

  it('leaves the program every other click and drag, and a right-click on a Mac, where it copies nothing', () => {
    expect(keepsSelection({ type: 'mousedown', button: 0, buttons: 1 }, selected)).toBe(false);
    expect(keepsSelection({ ...move, buttons: 1 }, selected)).toBe(false);
    expect(keepsSelection(rightDown, { ...selected, isMac: true })).toBe(false);
  });

  it('leaves the program the whole mouse when nothing is selected, and does nothing in one that never asked for it', () => {
    for (const event of [move, rightDown]) {
      expect(keepsSelection(event, { ...selected, hasSelection: false })).toBe(false);
      expect(keepsSelection(event, { ...selected, programHasMouse: false })).toBe(false);
    }
  });
});
