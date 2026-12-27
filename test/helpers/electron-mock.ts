/**
 * A stand-in for the `electron` module.
 *
 * Importing anything from `src/main/**` pulls in `electron`, which cannot be imported outside an
 * Electron process (the published package's main entry is a path string, not an API). The mock
 * below is deliberately inert: every method is a no-op and `app.whenReady()` never resolves, so
 * importing a main-process module to reach one pure function does not boot an application.
 *
 * It mocks the *module*, not the behaviour under test. No test in Phase 1 asserts that Electron
 * did something — a mocked Electron would prove nothing, the same way a mocked tmux would.
 */

const noop = (): void => undefined;
const returnsSelf = function returnsSelf(this: unknown): unknown {
  return this;
};

export function electronMock(): Record<string, unknown> {
  const app = {
    name: 'belayterm',
    isPackaged: false,
    on: returnsSelf,
    once: returnsSelf,
    off: returnsSelf,
    whenReady: (): Promise<void> => new Promise<void>(() => undefined),
    getVersion: (): string => '0.0.1-test',
    getName: (): string => 'belayterm',
    getPath: (): string => '/tmp/belayterm-test',
    getAppPath: (): string => '/tmp/belayterm-test',
    quit: noop,
    // Real Electron has it on every system (it does nothing off Windows); index.ts calls it at
    // start-up on Windows so notifications show (download-notice.ts). Missing here, every test
    // that starts index.ts failed on Windows CI only: "app.setAppUserModelId is not a function".
    setAppUserModelId: noop,
    enableSandbox: noop,
    isReady: (): boolean => false,
    setBadgeCount: (): boolean => true,
    exit: noop,
    setAboutPanelOptions: noop,
    requestSingleInstanceLock: (): boolean => true,
  };

  class BrowserWindow {
    static getAllWindows(): BrowserWindow[] {
      return [];
    }
    static fromWebContents(): BrowserWindow | null {
      return null;
    }
    static getFocusedWindow(): BrowserWindow | null {
      return null;
    }
    webContents = {
      on: noop,
      once: noop,
      send: noop,
      setWindowOpenHandler: noop,
      openDevTools: noop,
      session: { webRequest: { onHeadersReceived: noop } },
    };
    on = noop;
    once = noop;
    loadURL = (): Promise<void> => Promise.resolve();
    loadFile = (): Promise<void> => Promise.resolve();
    show = noop;
    close = noop;
    minimize = noop;
    maximize = noop;
    unmaximize = noop;
    isMaximized = (): boolean => false;
    isDestroyed = (): boolean => false;
    destroy = noop;
  }

  const ipcMain = {
    handle: noop,
    handleOnce: noop,
    removeHandler: noop,
    on: returnsSelf,
    once: returnsSelf,
    removeAllListeners: returnsSelf,
  };

  const ipcRenderer = {
    invoke: (): Promise<undefined> => Promise.resolve(undefined),
    send: noop,
    on: returnsSelf,
    once: returnsSelf,
    removeListener: returnsSelf,
  };

  const contextBridge = {
    exposeInMainWorld: noop,
    exposeInIsolatedWorld: noop,
  };

  const shell = {
    openExternal: (): Promise<void> => Promise.resolve(),
    openPath: (): Promise<string> => Promise.resolve(''),
    showItemInFolder: noop,
    beep: noop,
  };

  const session = {
    defaultSession: {
      webRequest: { onHeadersReceived: noop, onBeforeRequest: noop },
      setPermissionRequestHandler: noop,
      setPermissionCheckHandler: noop,
      protocol: { handle: noop },
    },
    fromPartition: (): unknown => session.defaultSession,
  };

  const Menu = {
    buildFromTemplate: (): unknown => ({ popup: noop, items: [] }),
    setApplicationMenu: noop,
    getApplicationMenu: (): unknown => null,
  };

  const api: Record<string, unknown> = {
    app,
    BrowserWindow,
    BrowserView: BrowserWindow,
    ipcMain,
    ipcRenderer,
    contextBridge,
    shell,
    session,
    Menu,
    MenuItem: class MenuItem {},
    dialog: {
      showMessageBox: (): Promise<unknown> => Promise.resolve({ response: 0 }),
      showErrorBox: noop,
    },
    nativeTheme: { shouldUseDarkColors: false, on: returnsSelf },
    powerMonitor: { on: returnsSelf },
    nativeImage: { createFromPath: (): unknown => ({ isEmpty: () => true }) },
    clipboard: { writeText: noop, readText: (): string => '', clear: noop },
    // No keychain in a test: the agent bridge keeps its token in memory only.
    safeStorage: {
      isEncryptionAvailable: (): boolean => false,
      getSelectedStorageBackend: (): string => 'basic_text',
      encryptString: (): Buffer => Buffer.alloc(0),
      decryptString: (): string => '',
    },
    protocol: { handle: noop, registerSchemesAsPrivileged: noop },
    screen: { getPrimaryDisplay: (): unknown => ({ workAreaSize: { width: 1440, height: 900 } }) },
  };

  return { ...api, default: api };
}
