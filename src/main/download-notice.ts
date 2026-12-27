/**
 * Telling the user an update finished downloading (owner 2026-12-27: "after download can I be
 * informed", on macOS, Windows and Linux).
 *
 * In front, the window's own notice already says so, so nothing more is done. Behind another
 * app: a system notification, plus the platform's way of asking for attention: the Dock icon
 * bounces once on macOS; the taskbar entry flashes on Windows and Linux until the window is
 * focused. Clicking the notification brings belayterm to the front and, for a finished
 * download, opens the installer, as the notice's Open installer does (the system's own
 * handler, after the file matched its published checksum).
 *
 * The notification names the version only: never a path or a host.
 */

export type DownloadOutcome = { ok: true; version: string } | { ok: false; version: string };

export interface AttentionDependencies {
  platform: NodeJS.Platform;
  /** True when a belayterm window has the focus. */
  focused(): boolean;
  /** False where the desktop has no notifications (some Linux setups). */
  notificationsSupported(): boolean;
  notify(title: string, body: string, onClick: () => void): void;
  /** macOS: one bounce of the Dock icon. */
  bounce(): void;
  /** Windows and Linux: flash the taskbar entry until the window is focused. */
  flash(): void;
  /** Brings the window to the front. */
  show(): void;
  /** Opens the downloaded installer (UpdateChecker.open('open')). */
  openInstaller(): void;
}

export function notificationText(outcome: DownloadOutcome): { title: string; body: string } {
  return outcome.ok
    ? { title: `belayterm ${outcome.version} is downloaded`, body: 'Click to install it.' }
    : { title: `belayterm ${outcome.version} could not be downloaded`, body: 'Open belayterm to try again, or to use the browser.' };
}

export function tellDownloadDone(outcome: DownloadOutcome, deps: AttentionDependencies): void {
  if (deps.focused()) {
    return;
  }
  if (deps.notificationsSupported()) {
    const { title, body } = notificationText(outcome);
    deps.notify(title, body, () => {
      deps.show();
      if (outcome.ok) {
        deps.openInstaller();
      }
    });
  }
  if (deps.platform === 'darwin') {
    deps.bounce();
  } else {
    deps.flash();
  }
}
