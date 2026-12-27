/**
 * The application menu — DESIGN.md §4.4.
 *
 * `buildMenuTemplate` is a pure function over a plain options object and imports nothing from
 * Electron at runtime (the Electron import is type-only). That is on purpose: the menu is a
 * statement about what the app can currently do, and a statement like that should be checkable
 * without launching a GUI. `index.ts` turns the template into a real `Menu`.
 *
 * **Phase 1 honesty rule.** Phase 1 contains no SSH and no tmux code, so every item that would
 * need a connection is present but disabled. A menu item that looks available and then does
 * nothing teaches the user that the menu is decorative; a greyed one tells the truth. The
 * `enabled: false` entries below each say what would turn them on.
 */
import type { BaseWindow, MenuItemConstructorOptions } from 'electron';
import type { MainEvent, SessionMenuState } from '../shared/ipc.js';
import { APPEARANCES, DEFAULT_APPEARANCE, type Appearance } from './appearance.js';

export interface MenuTemplateOptions {
  /** Taken from `process.platform` by the caller; passed in so the template can be tested for all three. */
  platform: NodeJS.Platform;
  /** `app.getName()`. Appears in the macOS app menu and in "About <name>". */
  appName: string;
  /** Adds the developer-only View items. Never true in a packaged build. */
  isDevelopment: boolean;
  /**
   * Push a command to the window the click came from. Every menu item that needs the UI goes
   * through here rather than acting on the window itself — see `menu:closeRequest` in
   * src/shared/ipc.ts for why that distinction is the whole point of this menu.
   */
  onCommand: (parent: BaseWindow | undefined, command: MainEvent) => void;
  onOpenHelpLink: (url: string) => void;
  /** The scheme currently in force, so the right radio item is checked. */
  appearance?: Appearance;
  /** Handled in main (`nativeTheme`); the renderer is never asked. */
  onSetAppearance?: (appearance: Appearance) => void;
  /** What the window has open, as it last said (`window:setSessionMenu`). Absent: nothing. */
  session?: SessionMenuState;
}

const APPEARANCE_LABELS: Record<Appearance, string> = {
  system: 'Match System',
  light: 'Light',
  dark: 'Dark',
};

/**
 * Help destinations, mirroring `homepage` and `bugs.url` in package.json.
 *
 * A Help item that opens a 404 is the same class of lie as a Session item that cannot attach,
 * so each item enables itself only when it has somewhere real to point. These were empty
 * while the repository was unpublished.
 */
export const HELP_LINKS: { documentation: string; issues: string } = {
  documentation: 'https://github.com/soaldoAI/belayterm',
  issues: 'https://github.com/soaldoAI/belayterm/issues',
};

export function buildMenuTemplate(options: MenuTemplateOptions): MenuItemConstructorOptions[] {
  const { platform, appName, isDevelopment, onCommand, onOpenHelpLink } = options;
  const appearance = options.appearance ?? DEFAULT_APPEARANCE;
  const onSetAppearance = options.onSetAppearance;
  const session = options.session ?? { open: false, hasWindow: false, canReopen: false };
  const isMac = platform === 'darwin';

  /** The renderer owns the About dialog now that main can reach it. */
  const aboutItem: MenuItemConstructorOptions = {
    label: `About ${appName}`,
    click: (_item, window) => {
      onCommand(window, 'menu:showAbout');
    },
  };

  /** A menu item whose only job is to ask the renderer to do something. */
  const commandItem = (
    label: string,
    command: MainEvent,
    accelerator: string | null,
    enabled = true,
  ): MenuItemConstructorOptions => ({
    label,
    ...(accelerator === null ? {} : { accelerator }),
    enabled,
    click: (_item, window) => {
      onCommand(window, command);
    },
  });

  /**
   * macOS convention, and the one documented deviation from §4.4's table: Preferences and Quit
   * belong in the app menu on macOS, not under File. §4.4 lists them under File because that
   * is where they live on Windows and Linux. Putting ⌘, and ⌘Q under File on macOS would be
   * wrong in a way every macOS user would notice.
   */
  const preferencesItem = commandItem('Preferences…', 'menu:showSettings', 'CmdOrCtrl+,');

  const appMenu: MenuItemConstructorOptions[] = isMac
    ? [
        {
          label: appName,
          submenu: [
            aboutItem,
            { type: 'separator' },
            preferencesItem,
            { type: 'separator' },
            { role: 'services' },
            { type: 'separator' },
            { role: 'hide' },
            { role: 'hideOthers' },
            { role: 'unhide' },
            { type: 'separator' },
            { role: 'quit' },
          ],
        },
      ]
    : [];

  const fileMenu: MenuItemConstructorOptions = {
    label: 'File',
    submenu: [
      // The add-host form, as the sidebar's + opens it (DESIGN.md §4.2; built in 0.1.6).
      commandItem('New Host…', 'menu:addHost', 'CmdOrCtrl+N'),
      {
        label: 'Import SSH Config…',
        accelerator: 'CmdOrCtrl+I',
        // ~/.ssh/config is read automatically now; importing a *different* file needs the
        // add-host dialog's selection step (DESIGN.md §4.2), which is not built yet.
        enabled: false,
      },
      { type: 'separator' },
      ...(isMac ? [] : [preferencesItem, { type: 'separator' } as MenuItemConstructorOptions]),
      /*
       * Deliberately NOT `role: 'close'`.
       *
       * A role would close the window here in main, with the session still attached, and the
       * renderer would never see it — the accelerator never reaches a keydown handler. That
       * is exactly the work-loss reflex DESIGN.md §4.3 exists to catch, and it would have
       * looked handled. This item only asks; `close-guard.ts` closes the window when the
       * renderer answers.
       */
      commandItem('Close Window', 'menu:closeRequest', 'CmdOrCtrl+W'),
      ...(isMac ? [] : [{ role: 'quit' } as MenuItemConstructorOptions]),
    ],
  };

  const editMenu: MenuItemConstructorOptions = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
      { type: 'separator' },
      // Disabled until searching scrollback is built (DESIGN §8, 7e): until 0.1.10 it was
      // enabled and did nothing, which is the menu offering what it cannot do.
      commandItem('Find…', 'menu:find', 'CmdOrCtrl+F', false),
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: 'View',
    submenu: [
      // Was disabled for a structural reason — main had no way to tell the renderer anything.
      // `MAIN_EVENTS` fixed that, so this is honest now.
      commandItem('Toggle Sidebar', 'menu:toggleSidebar', 'CmdOrCtrl+B'),
      // Ctrl+` on every platform, macOS included, as in VS Code and Cursor.
      commandItem('Terminal Panel', 'menu:toggleTerminalPanel', 'Ctrl+`'),
      commandItem('Needs Attention', 'menu:showAttention', null),
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { role: 'resetZoom' },
      { type: 'separator' },
      { role: 'togglefullscreen' },
      { type: 'separator' },
      {
        label: 'Appearance',
        submenu: APPEARANCES.map(
          (choice): MenuItemConstructorOptions => ({
            label: APPEARANCE_LABELS[choice],
            type: 'radio',
            checked: choice === appearance,
            enabled: onSetAppearance !== undefined,
            click: (_item, window) => {
              onSetAppearance?.(choice);
              // Tell an open Settings page, so its switch and this menu never disagree.
              onCommand(window, 'menu:appearanceChanged');
            },
          }),
        ),
      },
      // Development only, so a packaged build ships no route to DevTools from the menu.
      ...(isDevelopment
        ? ([
            { type: 'separator' },
            { role: 'forceReload' },
            { role: 'toggleDevTools' },
          ] satisfies MenuItemConstructorOptions[])
        : []),
    ],
  };

  /*
   * Each Session item is enabled only when it applies, from what the window last reported
   * (0.1.8+): a menu that offers what it cannot do is worse than one that doesn't.
   * Attach reopens the session last detached. Detach All stays disabled: a window has one
   * session open at a time, so there is never more than one to detach.
   *
   * "New Window" means a tmux window, not an OS window — §4.4's wording, kept deliberately.
   * The detach/kill split from §4.3 shows up here too: "Kill Window…" keeps its ellipsis
   * because it must always confirm.
   */
  const sessionMenu: MenuItemConstructorOptions = {
    label: 'Session',
    submenu: [
      commandItem('Attach', 'menu:attach', 'CmdOrCtrl+Shift+A', session.canReopen),
      commandItem('Detach', 'menu:detach', 'CmdOrCtrl+Shift+D', session.open),
      commandItem('Detach All', 'menu:detachAll', 'CmdOrCtrl+Alt+Shift+D', false),
      { type: 'separator' },
      commandItem('New Window', 'menu:newWindow', 'CmdOrCtrl+T', session.open),
      commandItem('Rename Session…', 'menu:renameSession', 'CmdOrCtrl+Shift+R', session.open),
      { type: 'separator' },
      commandItem('Kill Window…', 'menu:killWindow', 'CmdOrCtrl+Shift+K', session.open && session.hasWindow),
    ],
  };

  const helpLink = (label: string, url: string): MenuItemConstructorOptions => ({
    label,
    enabled: url.length > 0,
    click: () => {
      onOpenHelpLink(url);
    },
  });

  const helpMenu: MenuItemConstructorOptions = {
    // `role: 'help'` keeps the menu in the position macOS reserves for it and gives it the
    // system search field.
    role: 'help',
    label: 'Help',
    submenu: [
      /*
       * RTM F-57: the guide ships inside the app, so it works offline and never points at a page
       * that is not there (the repository is private; a "Documentation" link opened GitHub's
       * 404 for everyone but its owner). F1 off macOS; macOS keeps ⌘? for its own Help search.
       */
      commandItem('belayterm Guide', 'menu:showGuide', isMac ? null : 'F1'),
      // The Session items work since 0.1.8, so the list is made of shortcuts that do something.
      commandItem('Keyboard Shortcuts', 'menu:showShortcuts', 'CmdOrCtrl+/'),
      helpLink('Report an Issue', HELP_LINKS.issues),
      { type: 'separator' },
      // Main runs one check and tells the window what it found (update-check.ts).
      {
        label: 'Check for Updates…',
        click: (_item, window) => {
          onCommand(window, 'menu:updatesChanged');
        },
      },
      // On macOS About lives in the app menu above; everywhere else it belongs here.
      ...(isMac ? [] : [{ type: 'separator' } as MenuItemConstructorOptions, aboutItem]),
    ],
  };

  return [...appMenu, fileMenu, editMenu, viewMenu, sessionMenu, helpMenu];
}
