/**
 * belayterm main process — the privileged side of DESIGN.md §3.
 *
 * Owns the window, the menus, the security posture and, since phase 2, the SSH connections.
 * Everything that touches `~/.ssh`, the agent or a socket lives under `./ssh/` and stays on
 * this side of the IPC boundary; the renderer is told a host's name and state and nothing
 * that could authenticate anywhere.
 */
import path from "node:path";
import {
  app,
  BrowserWindow,
  dialog,
  Menu,
  nativeTheme,
  net,
  Notification,
  powerMonitor,
  protocol,
  safeStorage,
  session,
  clipboard,
  nativeImage,
  shell,
  type BaseWindow,
} from "electron";
import { APP_ENTRY_URL, APP_SCHEME, serveAppRequest } from "./app-protocol.js";
import { badgeBitmap, badgeDescription, badgeLabel } from "./badge.js";
import { fetchReleaseFile, type ReleaseRequest } from "./release-fetch.js";
import { tellDownloadDone, type AttentionDependencies } from "./download-notice.js";
import { AttentionWatch, notificationText, type AttentionEvent } from "./attention.js";
import { SystemMeter } from "./system-meter.js";
import { openInstaller } from "./installer-open.js";
import { AgentBridge, type Keychain } from "./agent-bridge/bridge.js";
import { createApprovals } from "./agents/approvals.js";
import { taskStore } from "./agents/task-store.js";
import { createTasks } from "./agents/tasks.js";
import { createSendSecret } from "./secrets/send-secret.js";
import { connectAgent, nodeConnectDeps } from "./agent-bridge/connect.js";
import { AiService } from "./ai/ai-service.js";
import { createClaudeClient } from "./ai/anthropic.js";
import { AwaySummaries } from "./ai/away.js";
import {
  loadAppearance,
  loadHostChoice,
  loadCloudHosts,
  loadDefaultKeyHosts,
  saveDefaultKeyHosts,
  loadHostSort,
  loadHostOrder,
  loadFolderLayouts,
  saveFolderLayout,
  saveCloudHosts,
  saveHostSort,
  saveHostOrder,
  loadUpdateCheck,
  loadAttention,
  saveAttention,
  loadSystemMeter,
  saveSystemMeter,
  saveAppearance,
  saveHostChoice,
  saveUpdateCheck,
  type Appearance,
} from "./appearance.js";
import {
  createUpdateChecker,
  MAX_RESPONSE_BYTES,
  NoPublicRelease,
  type UpdateChecker,
} from "./update-check.js";
import { downloadInstaller } from "./update-download.js";
import { showAboutDialog } from "./about.js";
import {
  installCloseGuard,
  markQuitting,
  requestClose,
} from "./close-guard.js";
import {
  askpassScript,
  devServerUrl,
  isDevelopment,
  preloadScript,
  rendererEntryFile,
} from "./env.js";
import { parseExternalUrl } from "./external-url.js";
import { registerIpcHandlers, type UpdateControl } from "./ipc/handlers.js";
import { AttachmentRegistry } from "./attachments.js";
import { LocalTerminals } from "./local-terminals.js";
import {
  sendAttachEvent,
  sendLocalEvent,
  sendHostState,
  sendMenuCommand,
} from "./main-events.js";
import { buildMenuTemplate } from "./menu.js";
import {
  applyResponseHeaderPolicy,
  denyAllPermissions,
  hardenWebContents,
} from "./security.js";
import {
  createHostService,
  type WriteConfirmation,
} from "./ssh/host-service.js";
import { proxyCommandEnvironment } from "./ssh/proxy-command.js";
import { macKeyLoader } from "./ssh/key-loader.js";
import type { ApprovalPrompt, MainEvent, OpenLinkResult, SessionMenuState } from "../shared/ipc.js";

/*
 * Forces `sandbox: true` on every renderer this app will ever create, including any future
 * window whose `webPreferences` forgets it. The per-window flag below is still written out
 * explicitly, because the non-negotiable part of CLAUDE.md security rule 3 should be legible
 * at the point where the window is created, not only as a process-wide side effect.
 *
 * Must run before `app.whenReady()`.
 */
app.enableSandbox();

/*
 * The renderer's own scheme (app-protocol.ts). Must be registered before ready. `standard`
 * gives it real origins, so `'self'` in the CSP means `app://belayterm` and nothing else;
 * `secure` lets it run as a secure context, as file:// and https:// pages do.
 */
protocol.registerSchemesAsPrivileged([
  { scheme: APP_SCHEME, privileges: { standard: true, secure: true } },
]);

/*
 * One running copy. A second would read the same config and open its own connections to the
 * same hosts, and two windows showing the same session's state from two processes disagree.
 * The second launch just brings the first one forward.
 *
 * `app.exit`, not `app.quit`: quit runs the quit handlers (detach everything, the close guard)
 * of a copy that has set nothing up, and on macOS left such copies running with no window
 * (seen 2026-12-23: three of them). Nothing below runs in a copy that is not the primary.
 */
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) {
  app.exit(0);
}
app.on("second-instance", () => {
  const [window] = BrowserWindow.getAllWindows();
  if (window === undefined) {
    // macOS keeps the app running after its last window closes. Launching it again must
    // then open one, or the launch appears to do nothing at all (seen 2026-12-23).
    if (app.isReady()) {
      createWindow();
    }
    return;
  }
  if (window.isMinimized()) {
    window.restore();
  }
  window.focus();
});

/*
 * One service for the whole app. Every window sees the same hosts in the same states, so a
 * state change goes to all of them.
 */
/*
 * Needs attention (owner 2026-12-27; attention.ts). Every listing of a connected host is
 * compared with the one before; what changed may become a system notification, when belayterm
 * is not in front and the user has not switched that kind off. In front, the sidebar's Needs
 * attention count and panel are enough.
 */
const attentionWatch = new AttentionWatch();
const systemMeter = new SystemMeter();
/** When each connected host was last listed, by anyone: the window's refresh or the watch. */
const lastListed = new Map<string, number>();

function tellAttention(events: AttentionEvent[]): void {
  const wanted = loadAttention(app.getPath("userData"));
  // `stopped` goes with `needs`: an agent that ended its turn waits for the user's next word.
  const shown = events.filter((event) => (event.kind === "done" ? wanted.done : wanted.needs));
  if (shown.length === 0 || BrowserWindow.getFocusedWindow() !== null || !Notification.isSupported()) {
    return;
  }
  void hostService.list().then((listing) => {
    const aliasOf = (hostId: string): string => listing.hosts.find((host) => host.id === hostId)?.alias ?? "a host";
    const text = notificationText(shown, aliasOf);
    if (text === null) return;
    const notice = new Notification({ title: text.title, body: text.body, silent: false });
    notice.on("click", () => {
      const [window] = BrowserWindow.getAllWindows();
      if (window === undefined) return;
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      sendMenuCommand(window, "menu:showAttention");
    });
    notice.show();
  });
}

const hostService = createHostService({
  // Nothing is written to ~/.ssh without the user's answer in a dialog only main can show.
  confirmWrite: (request) => confirmSshWrite(request),
  // On a Mac, a key the config names but the agent lacks is loaded the way Terminal's `ssh`
  // would: from the Keychain, else with a native passphrase prompt (key-loader.ts).
  ...(process.platform === "darwin"
    ? {
        keyLoader: macKeyLoader({
          askpass: askpassScript(),
          homeDir: app.getPath("home"),
        }),
      }
    : {}),
  notify: (event) => {
    if (event.state !== "connected") {
      attentionWatch.forget(event.id);
      lastListed.delete(event.id);
    }
    for (const window of BrowserWindow.getAllWindows()) {
      sendHostState(window, event);
    }
  },
  // DESIGN §5: a hint, so a badge on the app icon — no pop-up, no sound. 0 clears it.
  onAwaiting: (count) => {
    showAwaitingBadge(count);
  },
  onListed: (hostId, result) => {
    lastListed.set(hostId, Date.now());
    const events = attentionWatch.observe(hostId, result);
    if (events.length > 0) {
      tellAttention(events);
    }
  },
  // RTM F-12: which hosts the sidebar shows, in belayterm's own preferences, never ~/.ssh.
  hostChoice: {
    get: () => loadHostChoice(app.getPath("userData")),
    set: (choice) => saveHostChoice(app.getPath("userData"), choice),
  },
  // RTM F-65: hosts whose cloud server may be started and stopped. Off until switched on.
  cloudHosts: {
    get: () => loadCloudHosts(app.getPath("userData")),
    set: (aliases) => saveCloudHosts(app.getPath("userData"), aliases),
  },
  // RTM F-06a: hosts the user said may sign in with their default key. Off until they do.
  defaultKeyHosts: {
    get: () => loadDefaultKeyHosts(app.getPath("userData")),
    set: (aliases) => saveDefaultKeyHosts(app.getPath("userData"), aliases),
  },
  // RTM F-12c: the sidebar's order and its sort, in the same preferences file.
  hostOrder: {
    get: () => loadHostOrder(app.getPath("userData")),
    set: (aliases) => saveHostOrder(app.getPath("userData"), aliases),
  },
  hostSort: {
    get: () => loadHostSort(app.getPath("userData")),
    set: (sort) => saveHostSort(app.getPath("userData"), sort),
  },
});

/*
 * The attached tmux sessions (phase 4). One registry for the app, like the hosts. A renderer
 * that reloads or crashes forgets its attachment ids, so they are detached then — never killed:
 * the sessions keep running on their servers.
 */
const attachments = new AttachmentRegistry(hostService, (event) => {
  for (const window of BrowserWindow.getAllWindows()) {
    sendAttachEvent(window, event);
  }
});

/**
 * The terminal panel's shells, on this computer or on a connected host. Unlike a tmux session nothing keeps them once
 * the page that holds their ids is gone, so they end with it (reload, crash, close, quit).
 */
const localTerminals = new LocalTerminals(
  (event) => {
    for (const window of BrowserWindow.getAllWindows()) {
      sendLocalEvent(window, event);
    }
  },
  undefined,
  undefined,
  undefined,
  undefined,
  // Host terminals (owner 2026-12-27): only over a connection the user already made.
  (hostId, columns, rows, handlers) => hostService.openShell(hostId, columns, rows, handlers),
);

/**
 * The OS keychain, through safeStorage: the macOS Keychain, Windows DPAPI, or the Secret
 * Service / KWallet on Linux. On a Linux desktop with neither, safeStorage falls back to a
 * fixed key ("basic_text"), which is no protection, so that counts as no keychain.
 */
const keychain: Keychain = {
  available: () =>
    safeStorage.isEncryptionAvailable() &&
    (process.platform !== "linux" || safeStorage.getSelectedStorageBackend() !== "basic_text"),
  seal: (text) => safeStorage.encryptString(text).toString("base64"),
  open: (sealed) => {
    try {
      return safeStorage.decryptString(Buffer.from(sealed, "base64"));
    } catch {
      return null;
    }
  },
};

/** Asks, with "Don't allow" as the default, whether a program may read sessions until quit. */
async function askToAllowAgent(client: string): Promise<boolean> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  if (parent === undefined) {
    return false;
  }
  const options: Electron.MessageBoxOptions = {
    type: "question",
    title: "Agent bridge",
    buttons: ["Don't allow", "Allow until I quit"],
    defaultId: 0,
    cancelId: 0,
    message: `Let "${client}" read your belayterm sessions?`,
    detail: [
      "A program on this computer is using the agent bridge (Settings → Agent bridge). It names itself as above; belayterm cannot check that.",
      "",
      "If you allow it, until belayterm quits it can list the sessions on your connected hosts and read the last lines of their windows, with secrets blanked out. It cannot type, connect, start, stop or change anything.",
    ].join("\n"),
  };
  parent.show();
  const { response } = await dialog.showMessageBox(parent, options);
  return response === 1;
}

let agentBridge: AgentBridge | null = null;

/**
 * Approval cards (RTM F-71): one more question before a destructive command is approved from
 * a card. The command is shown whole, as the agent's own prompt shows it.
 */
async function confirmDestructiveApproval(prompt: ApprovalPrompt): Promise<boolean> {
  const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const options: Electron.MessageBoxOptions = {
    type: "warning",
    title: "Approve this command?",
    buttons: ["Cancel", "Approve once"],
    defaultId: 0,
    cancelId: 0,
    message: `${prompt.agent} wants to run a command that ${prompt.riskReason === null ? "may delete or overwrite something" : prompt.riskReason.replace(/^./, (c) => c.toLowerCase()).replace(/\.$/, "")}.`,
    detail: [prompt.command, "", "belayterm checks the question is still on screen before it answers. Approve only if you meant this."].join("\n"),
  };
  const { response } = await (parent !== undefined
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  return response === 1;
}

/**
 * The clipboard's picture as PNG, or null when it holds none. PNG as it is; another image
 * type (a JPEG copied from a browser) goes through nativeImage so the host always gets a PNG.
 */
/**
 * A dropped picture (attach:dropImage), already checked to be a PNG or JPEG of a sane size
 * (dropped-image.ts). Decoded and written out again as PNG, so the host gets the picture and
 * nothing else the file carried.
 */
function droppedPictureToPng(bytes: Buffer): Buffer | null {
  const image = nativeImage.createFromBuffer(bytes);
  return image.isEmpty() ? null : image.toPNG();
}

async function readClipboardPng(): Promise<Buffer | null> {
  for (const item of await clipboard.read()) {
    const type = item.types.find((each) => each === "image/png") ?? item.types.find((each) => each.startsWith("image/"));
    if (type === undefined) {
      continue;
    }
    const payload = await item.getType(type);
    if (!(payload instanceof Blob)) {
      continue;
    }
    const bytes = Buffer.from(await payload.arrayBuffer());
    if (type === "image/png") {
      return bytes;
    }
    const image = nativeImage.createFromBuffer(bytes);
    return image.isEmpty() ? null : image.toPNG();
  }
  return null;
}

/** The count last shown, so a window opened later gets the same badge. */
let awaitingBadge = 0;

/**
 * The Dock on macOS and Unity-style launchers on Linux take a count; Windows ignores one, so
 * there the number is drawn over the taskbar button (badge.ts, RTM F-27e).
 */
function showAwaitingBadge(count: number): void {
  awaitingBadge = count;
  app.setBadgeCount(count);
  if (process.platform === "win32") {
    for (const window of BrowserWindow.getAllWindows()) {
      overlayAwaiting(window, count);
    }
  }
}

function overlayAwaiting(window: BrowserWindow, count: number): void {
  const bitmap = badgeBitmap(badgeLabel(count));
  const image =
    bitmap === null
      ? null
      : nativeImage.createFromBitmap(bitmap.pixels, { width: bitmap.size, height: bitmap.size, scaleFactor: 2 });
  window.setOverlayIcon(image, badgeDescription(count));
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    // The sidebar plus a usable terminal; below this the §4.1 layout stops making sense.
    minWidth: 900,
    minHeight: 560,
    // Shown on 'ready-to-show' instead, so the user never sees an empty white frame.
    show: false,
    // Matches the dark UI the renderer paints, so the gap before first paint is not a flash.
    backgroundColor: "#14161b",
    title: "belayterm",
    webPreferences: {
      preload: preloadScript,

      // ---- CLAUDE.md security rule 3. Not negotiable, not configurable. ----
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      // ---------------------------------------------------------------------

      // Everything below is already the Electron default (33 and 45). Stated anyway: a default is a
      // decision someone else made, and these are the ones that would matter if it changed.
      nodeIntegrationInWorker: false,
      nodeIntegrationInSubFrames: false,
      webviewTag: false,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      // No text fields worth spell-checking, and it is a network-touching feature on macOS.
      spellcheck: false,
    },
  });

  window.once("ready-to-show", () => {
    window.show();
    if (process.platform === "win32" && awaitingBadge > 0) {
      overlayAwaiting(window, awaitingBadge);
    }
  });

  // Routes the titlebar X and `window.belayterm.window.close()` through the same question the
  // menu asks. A safeguard that only covers File → Close is not a safeguard.
  installCloseGuard(window);

  window.webContents.on("did-start-navigation", (details) => {
    // A reload of the page itself; in-page hash changes are not a new renderer.
    if (details.isMainFrame && !details.isSameDocument) {
      attachments.detachAll();
      localTerminals.closeAll();
    }
  });
  window.webContents.on("render-process-gone", () => {
    attachments.detachAll();
    localTerminals.closeAll();
  });
  window.on("closed", () => {
    attachments.detachAll();
    localTerminals.closeAll();
  });

  void loadRenderer(window);
  return window;
}

async function loadRenderer(window: BrowserWindow): Promise<void> {
  try {
    if (isDevelopment) {
      await window.loadURL(devServerUrl);
    } else {
      await window.loadURL(APP_ENTRY_URL);
    }
  } catch {
    /*
     * The two ways this fails are both developer-facing and both look identical from the
     * outside (a blank window), so they are worth distinguishing in the log. The error object
     * is not printed: it contains the URL or path, and keeping file paths and origins out of
     * logs is the habit CLAUDE.md asks for even where this particular one is harmless.
     */
    if (isDevelopment) {
      console.error(
        "[belayterm] dev server unreachable — is `npm run dev:renderer` running?",
      );
    } else {
      console.error(
        "[belayterm] renderer bundle missing — run `npm run build:renderer`.",
      );
    }
    window.show();
  }
}

/**
 * A menu item's click callback hands over a `BaseWindow`, and only the focused one when the
 * accelerator fired with the menu bar itself focused. Narrow to the BrowserWindow that owns a
 * renderer, because that is the only thing a command can be delivered to.
 */
function resolveTargetWindow(
  candidate: BaseWindow | undefined,
): BrowserWindow | null {
  if (candidate instanceof BrowserWindow) {
    return candidate;
  }
  return BrowserWindow.getFocusedWindow();
}

function handleMenuCommand(
  parent: BaseWindow | undefined,
  command: MainEvent,
): void {
  const window = resolveTargetWindow(parent);

  if (command === "menu:closeRequest") {
    /*
     * The one command main does not simply forward. `requestClose` tracks the in-flight
     * question per window so that a second attempt can break a deadlock if the renderer never
     * answers — see close-guard.ts.
     */
    if (window !== null) {
      requestClose(window);
    }
    return;
  }

  if (command === "menu:updatesChanged") {
    void checkForUpdatesByHand(window);
    return;
  }

  if (window === null) {
    /*
     * macOS keeps the menu bar live with no windows open. About is the only command that
     * still means anything then, and main can answer it itself — which also keeps "what
     * version is this?" answerable when there is no renderer to ask.
     */
    if (command === "menu:showAbout") {
      void showAboutDialog(undefined);
    }
    return;
  }

  sendMenuCommand(window, command);
}

function setAppearance(appearance: Appearance): void {
  nativeTheme.themeSource = appearance;
  saveAppearance(app.getPath("userData"), appearance);
  // Rebuilt so the radio item matches what is now in force.
  installApplicationMenu();
}

/**
 * The release check's one request: GitHub's public API, no cookies, no credentials, a generic
 * User-Agent (GitHub's API requires one), and a size cap on what it will read.
 */
async function fetchLatestRelease(url: string): Promise<unknown> {
  const response = await net.fetch(url, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "belayterm",
    },
    credentials: "omit",
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (response.status === 404) {
    throw new NoPublicRelease();
  }
  if (!response.ok) {
    throw new Error(`release check answered ${response.status}`);
  }
  const text = await response.text();
  if (text.length > MAX_RESPONSE_BYTES) {
    throw new Error("release check answer too large");
  }
  return JSON.parse(text) as unknown;
}

/**
 * The last word before belayterm writes to ~/.ssh (host-files.ts): a native dialog, owned by
 * main, showing exactly what will be written. The page can ask for it but cannot answer it.
 * Cancel is the default button, as it is for every dialog here that changes something.
 */
async function confirmSshWrite(request: WriteConfirmation): Promise<boolean> {
  const parent =
    BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
  const options: Electron.MessageBoxOptions =
    request.kind === "add-host"
      ? {
          type: "question",
          // Windows and Linux show a title; macOS does not.
          title: "Add host",
          buttons: ["Cancel", "Add host"],
          defaultId: 0,
          cancelId: 0,
          message: `Add "${request.alias}" to your SSH config?`,
          detail: [
            "belayterm will add these lines to ~/.ssh/belayterm.conf:",
            "",
            request.text.trimEnd(),
            ...(request.addsInclude
              ? [
                  "",
                  'It will also add one line, "Include belayterm.conf", to the top of ~/.ssh/config, after saving a backup copy of that file. Nothing else in it changes.',
                ]
              : []),
          ].join("\n"),
        }
      : request.kind === "edit-host"
        ? {
            type: "question",
            title: "Edit host",
            buttons: ["Cancel", "Save"],
            defaultId: 0,
            cancelId: 0,
            message: `Save your changes to "${request.alias}"?`,
            detail: [
              "In ~/.ssh/belayterm.conf, this entry:",
              "",
              request.before.trimEnd(),
              "",
              "becomes:",
              "",
              request.text.trimEnd(),
              "",
              "A backup copy of the file is saved first. Nothing else in it changes, and ~/.ssh/config is not touched.",
            ].join("\n"),
          }
        : request.kind === "adopt-host"
          ? {
              type: "question",
              title: "Make editable",
              buttons: ["Cancel", "Make editable"],
              defaultId: 0,
              cancelId: 0,
              message: `Let belayterm edit "${request.alias}"?`,
              detail: [
                "belayterm will copy this entry from your ~/.ssh/config into ~/.ssh/belayterm.conf, belayterm's own file:",
                "",
                request.text.trimEnd(),
                "",
                "belayterm.conf is read first, so from now on belayterm's copy is the one used, by belayterm and by ssh in your terminal alike. It says exactly what yours says, so nothing changes until you edit it.",
                "",
                "Your ~/.ssh/config is not changed. Its entry stays, and fills in anything you later clear here.",
                ...(request.addsInclude
                  ? [
                      "",
                      'It will also add one line, "Include belayterm.conf", to the top of ~/.ssh/config, after saving a backup copy of that file. Nothing else in it changes.',
                    ]
                  : []),
              ].join("\n"),
            }
        : request.kind === "remove-host"
          ? {
              type: "warning",
              title: "Remove host",
              buttons: ["Cancel", "Remove"],
              defaultId: 0,
              cancelId: 0,
              message: `Remove "${request.alias}" from your SSH config?`,
              detail: [
                "This entry is removed from ~/.ssh/belayterm.conf:",
                "",
                request.before.trimEnd(),
                "",
                "A backup copy of the file is saved first. Nothing changes on the server: its tmux sessions keep running, and you can add the host again any time.",
                ...(request.alsoInOwnConfig
                  ? ["", `"${request.alias}" is also in your own ~/.ssh/config, so it stays in belayterm, as that entry says, without Edit.`]
                  : []),
              ].join("\n"),
            }
          : request.kind === "stop-server"
            ? {
                type: "warning",
                title: "Stop server",
                buttons: ["Cancel", "Stop server"],
                defaultId: 0,
                cancelId: 0,
                message: `Stop the server "${request.alias}"?`,
                detail: [
                  "belayterm will ask AWS to stop this EC2 instance, as Stop in the AWS console does.",
                  "",
                  "Everything running on it ends: its tmux sessions and any agents in them. tmux sessions do not come back when it starts again.",
                  ...(request.connected ? ["", "belayterm disconnects from it first."] : []),
                  "",
                  "Its disk is kept, and you can start it again from belayterm.",
                ].join("\n"),
              }
            : request.kind === "use-default-key"
              ? {
                  type: "question",
                  title: "Use your default key",
                  buttons: ["Cancel", "Use this key"],
                  defaultId: 0,
                  cancelId: 0,
                  message: `Sign in to "${request.alias}" with your default SSH key?`,
                  detail: [
                    "This host's SSH config names no key, so ssh in a terminal falls back to your default key:",
                    "",
                    ...request.files,
                    "",
                    "belayterm signs in only through your SSH agent. With your OK, each time you connect to this host it asks the system's ssh-add to load this key into the agent, as it already does for keys a config names. belayterm never reads the private key itself, and nothing in ~/.ssh changes.",
                  ].join("\n"),
                }
            : {
              type: "warning",
              title: "Trust a new server",
              buttons: ["Cancel", "Trust and connect"],
              defaultId: 0,
              cancelId: 0,
              message: `First connection to "${request.alias}". Trust this server?`,
              detail: [
                `${request.server} has not been seen before. It identified itself with this key:`,
                "",
                `${request.keyType}`,
                `${request.fingerprint}`,
                "",
                'If you can, check this matches what the server\'s owner gives you (on the server: ssh-keygen -lf /etc/ssh/ssh_host_ed25519_key.pub). Trusting it adds one line to ~/.ssh/known_hosts, as ssh does when you answer "yes".',
              ].join("\n"),
            };
  const { response } = await (parent !== undefined
    ? dialog.showMessageBox(parent, options)
    : dialog.showMessageBox(options));
  return response === 1;
}

/**
 * A link ⌘/Ctrl-clicked in a session (attach:openLink), already through parseExternalUrl.
 * `seen`: the session's panes printed exactly this link, so it opens at once; otherwise this
 * dialog shows the address and waits for a yes (seen-links.ts says why). `activate` brings the
 * browser to the front on macOS, which is what the owner asked for.
 */
async function openLinkInBrowser(url: URL, seen: boolean): Promise<OpenLinkResult> {
  if (!seen) {
    const parent = BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0];
    const options: Electron.MessageBoxOptions = {
      type: "question",
      title: "Open link",
      buttons: ["Cancel", "Open in browser"],
      defaultId: 0,
      cancelId: 0,
      message: "Open this link in your browser?",
      detail: [
        url.toString(),
        "",
        "belayterm did not see this exact address printed in the session (a program may have split it across lines), so it asks first.",
      ].join("\n"),
    };
    const { response } = await (parent !== undefined
      ? dialog.showMessageBox(parent, options)
      : dialog.showMessageBox(options));
    if (response !== 1) {
      return "cancelled";
    }
  }
  await shell.openExternal(url.toString(), { activate: true }).catch(() => undefined);
  return "opened";
}

let updateChecker: UpdateChecker | null = null;

/** Help → Check for Updates…: a newer version shows in the window's bar; otherwise say so here. */
async function checkForUpdatesByHand(
  window: BrowserWindow | null,
): Promise<void> {
  const outcome = (await updateChecker?.checkNow(true)) ?? "failed";
  if (outcome === "newer") {
    return;
  }
  const options: Electron.MessageBoxOptions =
    outcome === "current"
      ? {
          type: "info",
          message: `belayterm ${app.getVersion()} is the latest version.`,
        }
      : outcome === "unpublished"
        ? {
            type: "info",
            message: "No public release to compare with yet.",
            detail:
              "GitHub answered, but belayterm has no public release there. Nothing is wrong with your connection.",
          }
        : {
            type: "info",
            message: "Could not check for updates.",
            detail:
              "GitHub did not answer. Check your internet connection and try again later.",
          };
  await (window !== null
    ? dialog.showMessageBox(window, options)
    : dialog.showMessageBox(options));
}

function notifyUpdatesChanged(): void {
  for (const window of BrowserWindow.getAllWindows()) {
    sendMenuCommand(window, "menu:updatesChanged");
  }
}

/** What main's checker offers the IPC handlers: the checker, with a by-hand check that answers a result. */
function updateControl(): UpdateControl {
  const checker = createChecker();
  return {
    state: () => checker.state(),
    setEnabled: (enabled) => checker.setEnabled(enabled),
    open: (which) => checker.open(which),
    checkNow: async () => {
      const outcome = await checker.checkNow(true);
      const available = checker.state().available;
      return outcome === "newer" && available !== null
        ? { outcome, available }
        : {
            outcome:
              outcome === "current" || outcome === "unpublished"
                ? outcome
                : "failed",
            available: null,
          };
    },
  };
}

function createChecker(): UpdateChecker {
  const userData = app.getPath("userData");
  updateChecker = createUpdateChecker({
    currentVersion: app.getVersion(),
    enabled: loadUpdateCheck(userData),
    platform: process.platform,
    arch: process.arch,
    fetchJson: fetchLatestRelease,
    onChange: notifyUpdatesChanged,
    // Only the two github.com URLs update-check.ts builds reach this.
    openExternal: (url) => void shell.openExternal(url),
    saveEnabled: (enabled) => saveUpdateCheck(userData, enabled),
    downloadInstaller: (version, onProgress) =>
      downloadInstaller({
        version,
        platform: process.platform,
        arch: process.arch,
        directory: app.getPath("downloads"),
        // net.request, not net.fetch: its Response has no URL to check (release-fetch.ts).
        // ClientRequest's `on` is one long overload list; ReleaseRequest names the three used.
        fetch: (url) => fetchReleaseFile((options) => net.request(options) as unknown as ReleaseRequest, url),
        onProgress,
      }),
    // The .dmg mounts and the .exe asks before it installs: the system's own handlers. Then
    // belayterm quits, or the install stops at "belayterm is in use" (installer-open.ts).
    openFile: (path) =>
      void openInstaller(path, {
        platform: process.platform,
        openPath: (file) => shell.openPath(file),
        showInFolder: (file) => shell.showItemInFolder(file),
        quit: () => app.quit(),
      }),
    onDownloadDone: (outcome) => tellDownloadDone(outcome, downloadAttention()),
  });
  return updateChecker;
}

/** The desktop's ways of getting the user's attention, for download-notice.ts. */
function downloadAttention(): AttentionDependencies {
  const window = () => BrowserWindow.getAllWindows()[0];
  return {
    platform: process.platform,
    focused: () => BrowserWindow.getFocusedWindow() !== null,
    notificationsSupported: () => Notification.isSupported(),
    notify: (title, body, onClick) => {
      const notice = new Notification({ title, body, silent: false });
      notice.on("click", onClick);
      notice.show();
    },
    bounce: () => {
      app.dock?.bounce("informational");
    },
    flash: () => {
      const target = window();
      if (target === undefined) return;
      target.flashFrame(true);
      // Linux keeps flashing until told to stop; Windows stops on focus, and this is harmless.
      target.once("focus", () => target.flashFrame(false));
    },
    show: () => {
      const target = window();
      if (target === undefined) return;
      if (target.isMinimized()) target.restore();
      target.show();
      target.focus();
    },
    openInstaller: () => updateChecker?.open("open"),
  };
}

/** What the window last said is open; the Session menu is enabled from it. */
let sessionMenuState: SessionMenuState = {
  open: false,
  hasWindow: false,
  canReopen: false,
};

function setSessionMenu(state: SessionMenuState): void {
  if (
    state.open === sessionMenuState.open &&
    state.hasWindow === sessionMenuState.hasWindow &&
    state.canReopen === sessionMenuState.canReopen
  ) {
    return;
  }
  sessionMenuState = state;
  installApplicationMenu();
}

function installApplicationMenu(): void {
  const template = buildMenuTemplate({
    session: sessionMenuState,
    platform: process.platform,
    appName: app.getName(),
    isDevelopment,
    onCommand: handleMenuCommand,
    appearance: nativeTheme.themeSource,
    onSetAppearance: setAppearance,
    onOpenHelpLink: (url) => {
      // Same validator the renderer's `app:openExternal` goes through. The menu is trusted
      // code, but a single gate is easier to audit than a trusted path and an untrusted one.
      const external = parseExternalUrl(url);
      if (external !== null) {
        void shell.openExternal(external.toString());
      }
    },
  });

  // On macOS this is the menu bar; on Windows and Linux Electron attaches it to each window.
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/*
 * Applies to every webContents, not just the first window's, so a surface added later cannot
 * be born without the navigation and window-open restrictions.
 */
app.on("web-contents-created", (_event, contents) => {
  hardenWebContents(contents);
});

void app.whenReady().then(() => {
  // Windows shows a notification only for an app with an id, the installer's own (package.json
  // build.appId), so the download-finished notice (download-notice.ts) can appear.
  if (process.platform === "win32") {
    app.setAppUserModelId("dev.belayterm.app");
  }
  if (!isPrimaryInstance) {
    return;
  }
  // Ask the login shell for its PATH now, not on the first click of a ProxyCommand host: a
  // heavy .zshrc can take seconds (proxy-command.ts). It reads PATH only, and on macOS only.
  void proxyCommandEnvironment();
  const mode = isDevelopment ? "development" : "production";

  // Before any window exists, so the entry document itself is covered.
  applyResponseHeaderPolicy(session.defaultSession, mode, devServerUrl);
  denyAllPermissions(session.defaultSession);
  if (!isDevelopment) {
    const root = path.dirname(rendererEntryFile);
    session.defaultSession.protocol.handle(APP_SCHEME, (request) =>
      serveAppRequest(root, request.url),
    );
  }

  agentBridge = new AgentBridge({
    userDataDir: app.getPath("userData"),
    keychain,
    ask: askToAllowAgent,
    copy: (text) => clipboard.writeText(text),
    connect: (which, port, token) => connectAgent(which, port, token, nodeConnectDeps()),
    version: app.getVersion(),
    source: {
      // Connected hosts only: the bridge never connects anything (RTM F-48h).
      connectedHosts: async () =>
        (await hostService.list()).hosts
          .filter((host) => host.state === "connected")
          .map((host) => ({ id: host.id, alias: host.alias })),
      sessions: (id) => hostService.listSessions(id),
      readWindow: (id, windowId, lines) => hostService.readWindow(id, windowId, lines),
    },
  });
  void agentBridge.startIfEnabled();

  // Settings → AI. Nothing here runs until the user picks a provider; the key is read from
  // the clipboard in main and kept only sealed by the keychain (ai/ai-service.ts).
  const ai = new AiService({
    userDataDir: app.getPath("userData"),
    keychain,
    // Electron's own networking, so Claude requests follow the system's proxy settings.
    claude: createClaudeClient((input, init) => net.fetch(input instanceof URL ? input.href : input, init)),
    // A model on this computer: loopback only (local-address.ts), so Node's fetch, no proxy.
    localFetch: (url, init) => fetch(url, init),
    readClipboard: () => clipboard.readText(),
    clearClipboard: () => clipboard.clear(),
  });
  // While you were away: reads a CONNECTED host's windows through the same read-only capture
  // as the agent bridge, and sends only what the user was shown (ai/away.ts).
  const away = new AwaySummaries(
    {
      connectedIdentity: async (id) => {
        const host = (await hostService.list()).hosts.find((each) => each.id === id && each.state === "connected");
        return host === undefined ? null : { alias: host.alias, address: host.address, user: host.user };
      },
      sessions: (id) => hostService.listSessions(id),
      readWindow: (id, windowId, lines) => hostService.readWindow(id, windowId, lines),
    },
    ai,
  );
  const aiControl = {
    state: () => ai.state(),
    setProvider: (provider: Parameters<AiService["setProvider"]>[0]) => ai.setProvider(provider),
    useClipboardKey: () => ai.useClipboardKey(),
    removeKey: () => ai.removeKey(),
    setModel: (model: Parameters<AiService["setModel"]>[0]) => ai.setModel(model),
    findLocalModels: (address: string) => ai.findLocalModels(address),
    setLocal: (address: string, model: string) => ai.setLocal(address, model),
    setSpendLimit: (usd: number) => ai.setSpendLimit(usd),
    prepareAway: (hostId: string, sessionId: string) => away.prepare(hostId, sessionId),
    sendAway: (previewId: string) => away.send(previewId),
    dropAway: (previewId: string) => away.drop(previewId),
  };

  registerIpcHandlers(
    hostService,
    {
      get: () => nativeTheme.themeSource,
      set: setAppearance,
    },
    attachments,
    updateControl(),
    setSessionMenu,
    // A pasted picture is read here, in main, and only when the user pasted one (attach:pasteImage).
    readClipboardPng,
    openLinkInBrowser,
    localTerminals,
    agentBridge,
    aiControl,
    {
      get: () => loadAttention(app.getPath("userData")),
      set: (which, on) => {
        const next = { ...loadAttention(app.getPath("userData")), [which]: on };
        saveAttention(app.getPath("userData"), next);
        return next;
      },
    },
    createApprovals({
      readWindow: (id, windowId, lines) => hostService.readWindow(id, windowId, lines),
      sendPromptKey: (id, windowId, key) => hostService.sendPromptKey(id, windowId, key),
      confirmDestructive: confirmDestructiveApproval,
    }),
    // A dropped picture is decoded here, in main, only after its header passed (attach:dropImage).
    droppedPictureToPng,
    // RTM F-27c, F-27d: folder groups live in preferences.json, never on the host.
    {
      get: () => loadFolderLayouts(app.getPath("userData")),
      set: (hostId, layout) => saveFolderLayout(app.getPath("userData"), hostId, layout),
    },
    // RTM F-27g: this computer's CPU and memory, read only when the page asks.
    {
      get: () => loadSystemMeter(app.getPath("userData")),
      set: (on) => {
        saveSystemMeter(app.getPath("userData"), on);
        return on;
      },
      usage: () => systemMeter.read(),
    },
    createTasks(hostService, taskStore(() => app.getPath("userData"))),
    // RTM F-92: main reads the copied value itself; the page is never given it.
    createSendSecret(hostService, {
      read: () => clipboard.readText(),
      write: (text) => clipboard.writeText(text),
    }),
  );
  // Before the window, so it is never painted in the wrong scheme first.
  nativeTheme.themeSource = loadAppearance(app.getPath("userData"));
  installApplicationMenu();
  // A connection that dropped while the computer slept is tried again the moment it wakes,
  // not at its next timer (connection-manager.ts). powerMonitor exists only once ready.
  powerMonitor.on("resume", () => {
    hostService.wake();
  });
  createWindow();
  updateChecker?.start();
  startAttentionWatch();
});

/** The window stops refreshing while hidden; this keeps listing, so notifications still come. */
const ATTENTION_POLL_MS = 20_000;

function startAttentionWatch(): void {
  const timer = setInterval(() => {
    void hostService.list().then((listing) => {
      const now = Date.now();
      for (const host of listing.hosts) {
        // Read-only: the same `list-sessions` the sidebar runs. Skipped when the window has
        // just listed this host, so the two never double up.
        if (host.state === "connected" && now - (lastListed.get(host.id) ?? 0) >= ATTENTION_POLL_MS - 2_000) {
          void hostService.listSessions(host.id);
        }
      }
    });
  }, ATTENTION_POLL_MS);
  timer.unref();
}

/*
 * Intercepting 'close' makes quitting hang unless the guard stands down: app.quit() closes
 * every window, each one asks a renderer that is itself being torn down, and nothing answers.
 */
app.on("before-quit", () => {
  markQuitting();
  // Detaches every tmux client, then closes the SSH connections this process opened. Nothing
  // remote is ended by this: quitting detaches, it never kills (CLAUDE.md, DESIGN §4.3).
  attachments.detachAll();
  // Local shells end: they are this computer's, and nothing would be left to show them.
  localTerminals.closeAll();
  void agentBridge?.shutdown();
  hostService.shutdown();
});

app.on("window-all-closed", () => {
  /*
   * macOS apps stay resident with no windows open — the menu bar is still theirs and the Dock
   * icon still means something, so quitting here would be wrong. Everywhere else, closing the
   * last window is how a user quits.
   */
  if (process.platform !== "darwin") {
    app.quit();
  }
});

app.on("activate", () => {
  // The other half of the macOS contract: clicking the Dock icon with no windows open has to
  // produce one.
  if (BrowserWindow.getAllWindows().length === 0) {
    createWindow();
  }
});
