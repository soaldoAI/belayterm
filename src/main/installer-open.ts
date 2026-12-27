/**
 * Opening a downloaded installer (owner 2026-12-27: "if we click Open installer it should close
 * belayterm automatically, otherwise it doesn't install, says application is open").
 *
 * macOS cannot replace an app that is running (the Finder says belayterm is in use), and the
 * Windows installer stops at "belayterm is running". So on those two, once the system has
 * opened the installer, belayterm quits. Quitting detaches: every tmux session keeps running
 * on its server (CLAUDE.md, DESIGN §4.3), and the user reconnects after installing.
 *
 * If the installer did not open, belayterm stays: quitting then would leave the user with
 * neither. On Linux the AppImage is a separate file the user swaps in, and it would start at
 * once if opened, so its folder is shown instead and nothing quits.
 */

/** Long enough for the Finder or the installer to take the file; short enough to feel immediate. */
export const QUIT_AFTER_OPEN_MS = 1500;

export interface InstallerOpenDependencies {
  platform: NodeJS.Platform;
  /** Electron's shell.openPath: '' when opened, otherwise why not. */
  openPath(path: string): Promise<string>;
  showInFolder(path: string): void;
  quit(): void;
  wait?(ms: number): Promise<void>;
}

export type InstallerOpened = 'quitting' | 'shown' | 'failed';

export async function openInstaller(path: string, deps: InstallerOpenDependencies): Promise<InstallerOpened> {
  if (deps.platform !== 'darwin' && deps.platform !== 'win32') {
    deps.showInFolder(path);
    return 'shown';
  }
  const problem = await deps.openPath(path);
  if (problem !== '') {
    return 'failed';
  }
  if (deps.wait === undefined) {
    await new Promise<void>((resolve) => setTimeout(resolve, QUIT_AFTER_OPEN_MS));
  } else {
    await deps.wait(QUIT_AFTER_OPEN_MS);
  }
  deps.quit();
  return 'quitting';
}
