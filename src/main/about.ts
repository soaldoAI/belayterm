/**
 * The About dialog.
 *
 * Lives in main rather than the renderer because it must be reachable from the application
 * menu even if the renderer is wedged — "what version is this?" is a question you most want
 * answered when something is wrong.
 */
import { clipboard, dialog, type BaseWindow, type MessageBoxOptions } from 'electron';
import { getAppInfo } from './app-info.js';
import type { AppInfo } from '../shared/ipc.js';

/** Same field order the `app:getInfo` contract declares, so the two read alike. */
function formatAppInfo(info: AppInfo): string {
  return [
    `Version    ${info.version}`,
    `Electron   ${info.electron}`,
    `Chromium   ${info.chrome}`,
    `Node       ${info.node}`,
    `Platform   ${info.platform}`,
    `Commit     ${info.commit}`,
  ].join('\n');
}

/**
 * `parent` is whichever window the menu click came from, so the dialog is sheet-attached on
 * macOS instead of floating free. It is legitimately absent when the menu is used with no
 * window open, which on macOS is a normal state. Typed `BaseWindow` because that is what a
 * menu item's click callback hands over.
 */
export async function showAboutDialog(parent: BaseWindow | undefined): Promise<void> {
  const info = getAppInfo();
  const detail = formatAppInfo(info);

  const options: MessageBoxOptions = {
    type: 'info',
    title: `About ${info.name}`,
    message: info.name,
    detail,
    // Copying beats retyping six version numbers into an issue, and there is no telemetry
    // that would collect them for us.
    buttons: ['OK', 'Copy Details'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };

  const result =
    parent === undefined
      ? await dialog.showMessageBox(options)
      : await dialog.showMessageBox(parent, options);

  if (result.response === 1) {
    await clipboard.writeText(`${info.name}\n${detail}`);
  }
}
