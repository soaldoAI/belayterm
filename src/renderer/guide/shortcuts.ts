/**
 * Every keyboard shortcut belayterm has, for Help → Keyboard Shortcuts and the guide (RTM F-57).
 *
 * Menu shortcuts are written as Electron accelerators, the same strings `src/main/menu.ts`
 * uses, and test/renderer/guide.test.ts holds the two together: a shortcut listed here that
 * the menu does not have (or has under another key) fails the build, and so does a menu
 * shortcut missing from here. A list of keys that do nothing is worse than no list.
 */

export interface Shortcut {
  /** What it does, in words. */
  action: string;
  /** For menu items: the item's label in the menu, exactly. */
  menuLabel?: string;
  /** An Electron accelerator (`CmdOrCtrl+Shift+A`), or the keys as words when not a menu item. */
  keys: { mac: string | null; other: string | null };
}

export interface ShortcutGroup {
  title: string;
  shortcuts: readonly Shortcut[];
}

const same = (accelerator: string): Shortcut['keys'] => ({ mac: accelerator, other: accelerator });

export const SHORTCUT_GROUPS: readonly ShortcutGroup[] = [
  {
    title: 'App',
    shortcuts: [
      { action: 'Add a host', menuLabel: 'New Host…', keys: same('CmdOrCtrl+N') },
      { action: 'Open Settings', menuLabel: 'Preferences…', keys: same('CmdOrCtrl+,') },
      { action: 'Show or hide the host list', menuLabel: 'Toggle Sidebar', keys: same('CmdOrCtrl+B') },
      { action: 'Show or hide the terminal panel (this computer)', menuLabel: 'Terminal Panel', keys: same('Ctrl+`') },
      { action: 'Close the window (asks first if a session is open)', menuLabel: 'Close Window', keys: same('CmdOrCtrl+W') },
      { action: 'Open this guide', menuLabel: 'belayterm Guide', keys: { mac: null, other: 'F1' } },
      { action: 'Show these shortcuts', menuLabel: 'Keyboard Shortcuts', keys: same('CmdOrCtrl+/') },
    ],
  },
  {
    title: 'Session',
    shortcuts: [
      { action: 'Open the session you last detached again', menuLabel: 'Attach', keys: same('CmdOrCtrl+Shift+A') },
      { action: 'Detach: close it here, keep it running on the server', menuLabel: 'Detach', keys: same('CmdOrCtrl+Shift+D') },
      { action: 'New tab (a new tmux window)', menuLabel: 'New Window', keys: same('CmdOrCtrl+T') },
      { action: 'Rename the session', menuLabel: 'Rename Session…', keys: same('CmdOrCtrl+Shift+R') },
      { action: 'End the current tab’s window (always asks)', menuLabel: 'Kill Window…', keys: same('CmdOrCtrl+Shift+K') },
    ],
  },
  {
    title: 'Terminal',
    shortcuts: [
      { action: 'Copy the selection', keys: { mac: 'CmdOrCtrl+C', other: 'Ctrl+Shift+C' } },
      { action: 'Paste', keys: { mac: 'CmdOrCtrl+V', other: 'Ctrl+Shift+V' } },
      { action: 'Stop the running program, as in any terminal', keys: same('Ctrl+C') },
      { action: 'Scroll back through earlier output', keys: { mac: 'Mouse wheel or trackpad', other: 'Mouse wheel' } },
    ],
  },
  {
    title: 'View',
    shortcuts: [
      { action: 'Bigger text', keys: same('CmdOrCtrl+Plus') },
      { action: 'Smaller text', keys: same('CmdOrCtrl+-') },
      { action: 'Normal text size', keys: same('CmdOrCtrl+0') },
    ],
  },
  {
    title: 'Host list and tabs',
    shortcuts: [
      { action: 'Move through hosts, folders and sessions', keys: same('Up / Down, Home / End') },
      { action: 'Open or close a host or folder', keys: same('Right / Left') },
      { action: 'Connect to a host, or open a session', keys: same('Enter or Space') },
      { action: 'Rename the session or tab', keys: same('F2, or double-click a tab') },
      { action: 'More actions for a host', keys: same('Shift+F10, or right-click') },
    ],
  },
];

const MAC_SYMBOLS: Record<string, string> = {
  CmdOrCtrl: '⌘',
  Cmd: '⌘',
  Ctrl: '⌃',
  Shift: '⇧',
  Alt: '⌥',
  Plus: '+',
};

/** An accelerator as the user's own keyboard spells it: ⌘⇧A on a Mac, Ctrl+Shift+A elsewhere. */
export function keysText(keys: string, isMac: boolean): string {
  // Words ("Mouse wheel", "Up / Down") are not accelerators: shown as written.
  if (/\s/.test(keys)) {
    return keys;
  }
  const parts = keys.split('+').filter((part) => part !== '');
  if (keys.endsWith('+')) {
    parts.push('+');
  }
  if (isMac) {
    return parts.map((part) => MAC_SYMBOLS[part] ?? part).join('');
  }
  return parts.map((part) => (part === 'CmdOrCtrl' || part === 'Cmd' ? 'Ctrl' : part === 'Plus' ? '+' : part)).join('+');
}
