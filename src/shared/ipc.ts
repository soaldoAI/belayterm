/**
 * The IPC contract between the privileged main process and the sandboxed renderer.
 *
 * This file is the single source of truth for that boundary. Changing it affects every
 * workstream, so changes are a design decision, not an implementation detail.
 *
 * Rules (see CLAUDE.md):
 *  - `shared/` must not import from `main/` or `renderer/`.
 *  - Every invoke channel listed here must have a handler in main that VALIDATES its input.
 *  - Nothing here may carry a private key, passphrase or password. Ever.
 */

import type { FolderLayout, FolderLayouts } from './folder-layout.js';

export type { FolderLayout, FolderLayouts };

/* ------------------------------------------------------------------ *
 * Renderer → main (request/response)
 * ------------------------------------------------------------------ */

/** Channels the renderer may invoke. Anything not in this union is rejected. */
export const IPC_CHANNELS = [
  'app:getInfo',
  // No 'app:openExternal': a channel that hands any https URL the page names to the user's
  // browser is a way for a compromised page to send data out (security review, 2026-12-22).
  // Menu links are opened by main directly. The one way a link leaves the window is
  // 'attach:openLink' below: main opens at once only a link the session itself printed, and
  // asks the user first about anything else (owner 2026-12-26).
  'window:minimize',
  'window:maximize',
  'window:close',
  /**
   * What Edit → Paste does: main pastes the clipboard into whatever has focus in this window,
   * through the page's own paste event (so a paste still waits to be checked). Takes nothing:
   * the page never reads the clipboard itself. Right-click in a terminal (issue #40).
   */
  'window:paste',
  /**
   * The renderer's answer to a `menu:closeRequest`. See MAIN_EVENTS below for why this
   * round-trip exists. `'detach'` and `'kill'` are placeholders until there is a tmux
   * session for them to mean something about (phase 4); `'cancel'` means the user backed
   * out and nothing should happen.
   */
  'window:resolveClose',
  /**
   * What the Session menu may offer (0.1.8+): three booleans, so main can enable the items
   * that apply. The menu is built in main; only the renderer knows what is open.
   */
  'window:setSessionMenu',
  /**
   * Phase 2 (DESIGN §8). The hosts in the user's `~/.ssh/config`, with their connection
   * state. Takes no argument: the renderer cannot ask main to read any other file.
   */
  'hosts:list',
  /** Which hosts to show (0.1.10, RTM F-12): `{ all: true }` or `{ aliases }`. Writes only belayterm's preferences. */
  'hosts:setShown',
  /**
   * The user's own order for the sidebar (RTM F-12c, owner 2026-12-26): every listed host id,
   * in the order wanted. Writes only belayterm's preferences, never `~/.ssh/config`.
   */
  'hosts:setOrder',
  /**
   * How the sidebar sorts its hosts (owner 2026-12-27, replacing the "Connected first" switch):
   * one of HOST_SORTS, kept in belayterm's preferences.
   */
  'hosts:setSort',
  /**
   * Start, or drop, the SSH connection to ONE LISTED HOST, named by the `id` that
   * `hosts:list` handed out. That is the whole input. There is deliberately no channel that
   * accepts a hostname, a port, a username or a command: where a connection goes is decided
   * by the user's config, read in main, and never by the renderer. Progress arrives on
   * `hosts:state`; these resolve as soon as the request has been accepted.
   */
  'hosts:connect',
  'hosts:disconnect',
  /**
   * Add host (DESIGN §4.2). The renderer sends a `NewHost` — fields, never config text — and
   * main checks every field, builds the `Host` block from fixed templates (a ProxyCommand is
   * never typed by the user or the page) and writes it to `~/.ssh/belayterm.conf` only
   * (main/host-files.ts). `preview` writes nothing. `parsePasted` turns a block an AI or a
   * colleague wrote into the same fields, refusing anything the templates cannot express.
   */
  'hosts:previewNew',
  'hosts:addNew',
  'hosts:parsePasted',
  /**
   * Edit or remove a host belayterm added (RTM F-12b). Only a host whose summary says
   * `editable` — one clean block of `~/.ssh/belayterm.conf` — and only by the same fields and
   * templates as Add host. Main shows the change in its own dialog, backs the file up, then
   * rewrites that one block. `~/.ssh/config` is never rewritten.
   */
  'hosts:getEditable',
  'hosts:previewEdit',
  'hosts:saveEdit',
  'hosts:remove',
  /**
   * "Make editable" (owner 2026-12-26): copies a host from the user's own `~/.ssh/config` into
   * belayterm.conf, after the user's yes in main's own dialog, so belayterm can edit it. Takes a
   * listed host id only; the entry copied is read in main. `~/.ssh/config` is not changed.
   */
  'hosts:adopt',
  /**
   * Trust on first use, with the user's explicit OK (DESIGN §6). A plain connect never
   * contacts a host with no key on record; `lookUpHostKey`, on the user's click, does the key
   * exchange alone and answers the fingerprint (or null). `trustHostKey`
   * takes the host id and that fingerprint back; main records the key only if the fingerprint
   * still matches what it holds and the key is still unknown — never a changed one.
   */
  'hosts:lookUpHostKey',
  'hosts:trustHostKey',
  /**
   * RTM F-06a. A host whose config names no key: `ssh` in a terminal falls back to the default
   * key files (~/.ssh/id_ed25519 …), belayterm only uses the agent. On the user's click, and
   * their yes in main's own dialog, main remembers that this host may have its default keys
   * loaded into the agent by `ssh-add` (key-loader.ts), as a named key is, and connects. Takes a
   * listed host id only; which files that means is worked out in main.
   */
  'hosts:useDefaultKey',
  /**
   * Start and stop a host's cloud server (RTM F-65). Each takes a listed host id and nothing
   * else: which instance, region and profile comes from the host's own ProxyCommand, read in
   * main, never from the page. Only for a host whose summary has `cloud`; status, start and
   * stop also need it switched on (`cloud:setEnabled`, the user's per-host opt-in). Stop asks
   * in main's own dialog first. Main runs the user's `aws` CLI with a fixed argument list.
   */
  'cloud:setEnabled',
  'cloud:status',
  'cloud:start',
  'cloud:stop',
  /**
   * Phase 3 (DESIGN §8). The tmux sessions on ONE CONNECTED HOST, named by its id. Main runs
   * a fixed `tmux list-sessions` over the connection that is already open; it never opens a
   * new one for this, so a host the user has not connected to is never contacted.
   */
  'sessions:list',
  /**
   * Starts a detached tmux session on one connected host. Takes the host id and a name, and
   * main refuses any name outside `[A-Za-z0-9_-]` (see `parseSessionName`): the name is the
   * one piece of renderer input that reaches a command line, so it is held to what a person
   * would type and nothing a shell or tmux could read as syntax. Resolves with the fresh list.
   */
  'sessions:create',
  /**
   * Renames one tmux session on a connected host. Takes the host id, tmux's own session id
   * (`$N`, as `sessions:list` reported it) and the new name, held to the same rule as
   * `sessions:create`. The id goes to tmux as a positional parameter, never spliced into the
   * line. Resolves with the fresh list; a name already taken is `session-exists`.
   */
  'sessions:rename',
  /**
   * The Settings page's Appearance switch. The same choice as View → Appearance, kept in main
   * (`nativeTheme`) so the window chrome follows it too. `set` takes one of three words and
   * nothing else; main refuses anything outside `APPEARANCES`.
   */
  'settings:getAppearance',
  'settings:setAppearance',
  /**
   * The update notice (main/update-check.ts). `get` answers whether the daily check is on and
   * which newer version, if any, it found. `setUpdateCheck` takes true or false.
   * `openUpdate` takes 'notes' or 'download' and nothing else: main opens a github.com link
   * it built itself. The renderer never hands main a URL. `checkUpdates` takes nothing and
   * asks GitHub once, now, because the user opened About (2026-12-23); the page asks only
   * while the daily check is on, or when the user presses "Check now".
   */
  'settings:getUpdates',
  'settings:setUpdateCheck',
  'settings:openUpdate',
  'settings:checkUpdates',
  /**
   * Needs attention (owner 2026-12-27): whether to show a system notification when a session
   * needs the user (`needs`: waiting for input, an agent that stopped, or failed) and when something finishes
   * (`done`). `getAttention` takes nothing; `setAttention` takes one of ATTENTION_SWITCHES and
   * true or false.
   */
  'settings:getAttention',
  'settings:setAttention',
  /**
   * The meter of this computer's CPU and memory (RTM F-27g). `getSystemMeter` and
   * `getSystemUsage` take nothing; `setSystemMeter` takes true or false. Usage is three
   * numbers about this computer, null while the meter is off: no program names, no host.
   */
  'settings:getSystemMeter',
  'settings:setSystemMeter',
  'settings:getSystemUsage',
  /**
   * The agent bridge (DESIGN §6, RTM F-48h): a read-only MCP endpoint on 127.0.0.1 for the
   * user's own agents. `get` takes nothing. `set` takes true or false. `copy` takes one of
   * BRIDGE_COPIES (an agent, or 'config') and puts a command or config holding the token on the
   * clipboard: the token itself never reaches the page. `newToken` takes nothing and cuts
   * off every agent holding the old one.
   */
  'bridge:get',
  'bridge:set',
  'bridge:copy',
  'bridge:newToken',
  /**
   * One-click Connect (owner 2026-12-27): takes one of BRIDGE_AGENTS. Main switches the bridge
   * on if it is off and adds belayterm to that agent itself (agent-bridge/connect.ts); answers
   * BridgeConnectResult, which holds no path, token or output.
   */
  'bridge:connect',
  /**
   * AI settings (RTM F-48; owner 2026-12-27, "start with AI settings"). Off until the user
   * chooses a provider. `get` takes nothing. `setProvider` takes one of `AI_PROVIDERS`.
   * `useClipboardKey` takes NOTHING: main reads an Anthropic key from the clipboard itself,
   * checks it with one free request, seals it in the OS keychain and clears the clipboard,
   * so the key never reaches the page. `removeKey` takes nothing. `setModel` takes one of
   * `AI_MODELS`. `findLocalModels` takes an address on THIS computer (http, loopback only)
   * and answers the model names its server lists. `setLocal` takes that address and one
   * model name. `setSpendLimit` takes whole US dollars, 1 to 1000.
   */
  'ai:get',
  'ai:setProvider',
  'ai:useClipboardKey',
  'ai:removeKey',
  'ai:setModel',
  'ai:findLocalModels',
  'ai:setLocal',
  'ai:setSpendLimit',
  /**
   * While you were away (owner 2026-12-23; RTM F-48). `prepareAway` takes a listed host id and
   * a tmux session id (`$3`); main reads the session's windows itself and answers the exact
   * text it would send, with secrets blanked and names replaced, under an opaque `previewId`.
   * Nothing is sent. `sendAway` takes ONLY that id, so the page cannot change what goes.
   * `dropAway` takes the id and forgets the text (Cancel).
   */
  'ai:prepareAway',
  'ai:sendAway',
  'ai:dropAway',
  /**
   * Phase 4 (DESIGN §3 "Attachment"). `open` takes a listed host's id and a tmux session id
   * (`$3`) and starts a control-mode client over the host's existing connection; it answers
   * with an opaque `attachId`. Every other attach channel takes that id first, and where a
   * window is involved, a tmux window id (`@5`) that an `attach:event` reported. Keystrokes are
   * text, at most 64 KiB a call; main turns them into hex for `send-keys`, so they can never
   * be read as a tmux command. `killWindow`/`killSession` END work on the server and are only
   * sent after the user chose Kill in the close dialog; `detach` ends nothing.
   */
  'attach:open',
  'attach:detach',
  'attach:input',
  'attach:resize',
  /**
   * RTM F-29. This session is open in a bigger window too, and the user wants it at this
   * window's size. Takes the attachId alone; the size is the one `attach:resize` last gave.
   */
  'attach:fitHere',
  'attach:selectWindow',
  'attach:newWindow',
  'attach:killWindow',
  'attach:killSession',
  /** Renames a window (a tab) in tmux itself: letters, digits, spaces, . _ -; at most 64. */
  'attach:renameWindow',
  /**
   * Phase 7c. Turns the session journal on or off: tmux's `pipe-pane` writing each pane's
   * output to a file on the host (DESIGN §8). Takes the attach id and a boolean, nothing else;
   * where the files go is fixed in main and never named by the renderer.
   */
  'attach:setJournal',
  /**
   * The folder a window is in now, for the boxes that start from the open tab's folder (Send a
   * secret, Agent tasks). Takes the attach id and a window id; answers a folder to show, or null.
   */
  'attach:windowFolder',
  /**
   * Paste a picture (owner 2026-12-26). Takes the attach id and nothing else: main reads the
   * picture from the system clipboard itself, saves it on the attachment's host under a name
   * it makes, and answers the file's path. The renderer never sends bytes, a name or a path.
   */
  'attach:pasteImage',
  /**
   * A picture dropped onto a session (RTM F-22g). Takes the attach id and the dropped file's
   * bytes, never its name or path. Main checks the bytes are a PNG or JPEG of a sane size
   * (dropped-image.ts), turns them into a PNG, and saves that as `attach:pasteImage` does.
   */
  'attach:dropImage',
  /**
   * A link in a session, ⌘/Ctrl-clicked (owner 2026-12-26): main opens it in the user's
   * browser. Only http(s), through parseExternalUrl. Opened at once only if that attachment's
   * panes printed it; otherwise main asks first, showing the address (seen-links.ts says why).
   */
  'attach:openLink',
  /**
   * The terminal panel (owner 2026-12-26): shells on THIS computer. `open` takes a size and
   * nothing else: main starts the user's own shell in their home folder, and answers an opaque
   * `termId`. The others take that id first. Input is text, at most 64 KiB a call. `close`
   * ends the shell: it is local, so there is no detaching from it (local-terminals.ts).
   */
  'local:open',
  /**
   * Owner 2026-12-27, "the terminal panel follows the host": the user's login shell on a
   * CONNECTED host, over its existing connection. Takes a host id and a size, nothing else;
   * answers a `termId` that the three below accept like any other.
   */
  'local:openOnHost',
  'local:input',
  'local:resize',
  'local:close',
  /**
   * Approval cards (RTM F-71). `read` takes a listed host id and a tmux window id; main reads
   * that window's screen and answers the agent's permission question on it, or null. `answer`
   * takes the same two, the card's 64-hex `fingerprint` and `'approve'` or `'deny'`. Main reads
   * the screen again and presses ONE key only if the same question is still there; a command
   * tagged destructive is asked about once more in a native dialog. No key or text is ever
   * chosen by the page (agents/approvals.ts).
   */
  'approvals:read',
  'approvals:answer',
  /**
   * The user's own folder groups (RTM F-27c, F-27d), kept on this computer only: never a
   * command on the host, since tmux cannot change where a session started. `get` takes
   * nothing and answers every host's layout. `set` takes a listed host id and exactly one
   * `FolderLayout` (shared/folder-layout.ts); main refuses the whole value if any part of it
   * fails the check, and an empty layout removes the host's entry.
   */
  'folders:get',
  'folders:set',
  /**
   * Search the server's folders, for a Folder box (owner 2026-12-31). Takes a listed host id and
   * the box's text; answers folder names. Reads only, over the connection that is already there.
   */
  'folders:find',
  /*
   * Agent tasks (RTM F-70, F-72, F-87). `prepare` takes the form's fields and answers with the
   * exact commands; it looks at the server and changes nothing. `start` takes only the id of
   * a plan main made and still holds, so what runs is what was shown. `forget` takes a task
   * off belayterm's list and touches nothing on the server.
   */
  'tasks:get',
  'tasks:prepare',
  'tasks:start',
  'tasks:forget',
  /*
   * Send a secret (RTM F-92). The value never crosses this boundary, in either direction:
   * `take` carries nothing and has main read the clipboard, and answers with names and a
   * length. `prepare` looks at the server and changes nothing. `send` takes the id of the plan
   * main holds. `drop` forgets what was taken.
   */
  'secrets:take',
  'secrets:prepare',
  'secrets:send',
  'secrets:drop',
] as const;

export type IpcChannel = (typeof IPC_CHANNELS)[number];

/** How the renderer resolved a close request. */
export type CloseResolution = 'detach' | 'kill' | 'cancel';

/* ------------------------------------------------------------------ *
 * Main → renderer (push)
 * ------------------------------------------------------------------ */

/**
 * Commands the MAIN process pushes to the renderer.
 *
 * WHY THIS DIRECTION EXISTS AT ALL — this was missing from the first version of the
 * contract, and two workstreams independently reported the same consequence:
 *
 *   An Electron menu accelerator is handled in the MAIN process. It never reaches the
 *   renderer's keydown handler. So a File → Close item with `role: 'close'` and
 *   CmdOrCtrl+W would close the window WITH THE SESSION STILL ATTACHED — exactly the
 *   reflex the detach-vs-kill dialog (DESIGN §4.3) exists to catch. The safeguard would
 *   have looked present and been bypassable, and nobody would notice until they lost work.
 *
 * So `menu:closeRequest` is deliberately a REQUEST, not a command. Main must NOT use
 * `role: 'close'` for that menu item. It asks; the renderer shows the dialog; the renderer
 * answers via `window:resolveClose`; main then acts. The window closes only on the
 * renderer's say-so.
 *
 * The same route unblocks Help → About, View → Toggle Sidebar and the Session menu, none
 * of which could reach the UI before.
 */
export const MAIN_EVENTS = [
  'menu:showAbout',
  'menu:closeRequest',
  'menu:toggleSidebar',
  'menu:find',
  /** File → Preferences… (the app menu on macOS) and ⌘, — opens the Settings page. */
  'menu:showSettings',
  /**
   * The appearance changed in main (View → Appearance, or the Settings page itself). Carries
   * nothing: the renderer asks `settings:getAppearance` for the new value.
   */
  'menu:appearanceChanged',
  /** The update check found a newer version, or stopped reporting one. Carries nothing. */
  'menu:updatesChanged',
  // Session menu. Present so the route is proven; main keeps these items disabled until
  // there are sessions to act on (phase 3), because a menu that offers what it cannot do is
  // worse than one that doesn't.
  'menu:attach',
  'menu:detach',
  'menu:detachAll',
  'menu:newWindow',
  'menu:renameSession',
  'menu:killWindow',
  /** Help → belayterm Guide, and Help → Keyboard Shortcuts (its shortcuts page). RTM F-57. */
  'menu:showGuide',
  'menu:showShortcuts',
  /** File → New Host…: the Add host form the sidebar's + opens (DESIGN §4.2). */
  'menu:addHost',
  /** View → Terminal Panel (Ctrl+`): shows or hides the panel of local terminals. */
  'menu:toggleTerminalPanel',
  /** View → Needs Attention, and a click on an attention notification: opens the panel. */
  'menu:showAttention',
] as const;

export type MainEvent = (typeof MAIN_EVENTS)[number];

/**
 * Pushes that carry DATA rather than a menu command.
 *
 * Kept apart from MAIN_EVENTS on purpose. Those are bare names and `onMenuCommand` hands the
 * renderer nothing but the name; this channel has a payload, so it gets its own list, its own
 * subscriber and its own shape (`HostStateEvent`) instead of loosening that guarantee.
 */
export const HOST_EVENTS = ['hosts:state'] as const;

export type HostEvent = (typeof HOST_EVENTS)[number];

/** Phase 4: what attached sessions report — window lists, terminal bytes, and the end. */
export const ATTACH_EVENTS = ['attach:event'] as const;

export type AttachEventChannel = (typeof ATTACH_EVENTS)[number];

/** The terminal panel: what a local shell printed, and that it ended. */
export const LOCAL_EVENTS = ['local:event'] as const;

export type LocalEventChannel = (typeof LOCAL_EVENTS)[number];

/* ------------------------------------------------------------------ *
 * Shapes
 * ------------------------------------------------------------------ */

/** Light, dark, or follow the operating system. */
export type Appearance = 'system' | 'light' | 'dark';

/** The kinds of host Add host can write. Each is a fixed template in main/host-files.ts. */
export const HOST_TEMPLATES = ['plain', 'jump', 'aws-ssm', 'gcp-iap'] as const;
export type HostTemplate = (typeof HOST_TEMPLATES)[number];

/**
 * A host to add, as fields. Which fields matter depends on the template; the rest are null.
 * `hostName` is the address (plain, jump), the EC2 instance id (aws-ssm) or the instance name
 * (gcp-iap).
 */
export interface NewHost {
  template: HostTemplate;
  alias: string;
  hostName: string;
  user: string;
  port: number | null;
  identityFile: string | null;
  jumpHost: string | null;
  region: string | null;
  profile: string | null;
  project: string | null;
  zone: string | null;
}

export type NewHostField = Exclude<keyof NewHost, 'template'>;

/** Field by field, what is wrong, in words for the form. */
export type NewHostErrors = Partial<Record<NewHostField, string>>;

export type NewHostPreview =
  | {
      ok: true;
      /** The exact text that will be appended to `~/.ssh/belayterm.conf`. */
      text: string;
      /** True when `~/.ssh/config` does not yet include belayterm.conf, so one line will be added. */
      addsInclude: boolean;
    }
  | { ok: false; errors: NewHostErrors };

export type AddHostResult =
  | { ok: true; backup: boolean }
  | { ok: false; errors: NewHostErrors }
  | { ok: false; problem: 'write-failed' | 'config-unsafe' | 'cancelled' };

/** Edit or remove a host belayterm added. `connected`: renaming or removing a host in use. */
export type AdoptHostResult =
  | { ok: true }
  | { ok: false; problem: 'write-failed' | 'cancelled' | 'not-adoptable' | 'config-unsafe' };

/**
 * "Use my default key" (RTM F-06a). `no-default-key`: no default key file with a `.pub` beside
 * it; `cannot-load`: belayterm cannot load keys on this system (macOS only, for now);
 * `not-eligible`: the host names a key of its own, or is not listed.
 */
export type UseDefaultKeyResult =
  | { ok: true }
  | { ok: false; problem: 'cancelled' | 'no-default-key' | 'cannot-load' | 'not-eligible' };

export type EditHostResult =
  | { ok: true }
  | { ok: false; errors: NewHostErrors }
  | { ok: false; problem: 'write-failed' | 'cancelled' | 'not-editable' | 'connected' };

export type ParsedHostResult = { ok: true; host: NewHost } | { ok: false; problem: string };

/** An unknown server key the user is being asked about. */
export interface NewHostKey {
  /** As `ssh` prints it: `SHA256:` and unpadded base64. */
  fingerprint: string;
  /** `ssh-ed25519`, `ecdsa-sha2-nistp256`, … */
  keyType: string;
}

/** Which Session menu items apply: what the renderer has open, and nothing about it. */
export interface SessionMenuState {
  /** A session is open in this window: Detach, New Window, Rename Session…. */
  open: boolean;
  /** It has a window shown: Kill Window…. */
  hasWindow: boolean;
  /** Nothing is open, and the session last detached is still there to reopen: Attach. */
  canReopen: boolean;
}

export const SESSION_MENU_KEYS = ['open', 'hasWindow', 'canReopen'] as const;

/** What the update notice knows (main/update-check.ts). */
export interface UpdateState {
  enabled: boolean;
  /** A newer version, x.y.z, or null. */
  available: string | null;
  /** The installer of `available`, being fetched by main into the Downloads folder (update-download.ts). */
  download: UpdateDownload;
}

/** Why fetching the installer stopped short. Every one leaves no file behind. */
export type UpdateDownloadFailure =
  /** No answer, a dropped connection, or GitHub answered with an error. */
  | 'network'
  /** The file did not match the release's SHA256SUMS.txt, or the release lists no sum for it. */
  | 'checksum'
  /** Far larger than any installer, or GitHub sent it from a host it never uses. */
  | 'refused'
  /** It could not be saved in the Downloads folder. */
  | 'disk';

export type UpdateDownload =
  | { phase: 'idle' }
  /** `percent` is null when GitHub does not say how large the file is. */
  | { phase: 'downloading'; percent: number | null }
  /** Saved and checked. The file's name only, never a path: the page has no use for one. */
  | { phase: 'ready'; fileName: string }
  | { phase: 'failed'; reason: UpdateDownloadFailure };

/** What asking once, by hand, found: a newer version, nothing newer, or no answer. */
export interface UpdateCheckResult {
  /** `unpublished`: GitHub answered, and has no public release (the repository is private, or has none yet). */
  outcome: 'newer' | 'current' | 'failed' | 'unpublished';
  /** The newer version, x.y.z, when `outcome` is 'newer'; otherwise null. */
  available: string | null;
}

/**
 * The words the update notice may send. `download` fetches the installer in main; `open`
 * opens the one it saved; `browser` hands the installer's link to the browser instead, for
 * when fetching it here failed.
 */
export const UPDATE_LINKS = ['notes', 'download', 'open', 'browser'] as const;
export type UpdateLink = (typeof UPDATE_LINKS)[number];

export const APPEARANCES: readonly Appearance[] = ['system', 'light', 'dark'];

/** Returned by `app:getInfo`. Shown in the About dialog. */
export interface AppInfo {
  name: string;
  version: string;
  electron: string;
  chrome: string;
  node: string;
  /** 'darwin' | 'win32' | 'linux' — the renderer adapts chrome/accelerator hints to this. */
  platform: NodeJS.Platform;
  /** Git commit the build came from, or 'dev' when running unpackaged. */
  commit: string;
}

/**
 * Where a host's connection stands.
 *
 *  - `idle`       nothing has been tried, or the user disconnected. NOT a claim about the host.
 *  - `connecting` an attempt is in flight.
 *  - `connected`  authenticated, with the host key verified against known_hosts.
 *  - `failed`     the host answered, or the config was read, and the answer was no.
 *  - `offline`    the host could not be reached at all, or the connection dropped.
 */
export type HostConnectionState = 'idle' | 'connecting' | 'connected' | 'failed' | 'offline';

/**
 * Why a host is `failed` or `offline`. An enumerated code and never a message: library error
 * text carries addresses and usernames, and it would travel from here into the UI, a
 * screenshot and a bug report (DESIGN §6: logs never contain hostnames or usernames).
 */
export type HostStateReason =
  // ---- failed: host key verification (CLAUDE.md security rule 5). None can be overridden.
  /** A DIFFERENT key is on record for this host. The loud one. */
  | 'host-key-changed'
  /** The presented key is on a `@revoked` line in known_hosts. */
  | 'host-key-revoked'
  /** Nothing is on record. The user has not yet trusted this host with `ssh`. */
  | 'host-key-unknown'
  /**
   * The config sets HostKeyAlias, or a non-default UserKnownHostsFile/GlobalKnownHostsFile,
   * so `ssh` would check the key somewhere this app does not. Refused, not guessed.
   */
  | 'host-key-lookup-unsupported'
  // ---- failed: authentication. Agent only in this phase.
  /** No SSH agent could be reached. */
  | 'agent-unavailable'
  /** The host accepted none of the agent's keys. */
  | 'auth-rejected'
  /**
   * The host was refused, and the key the config names for it (`IdentityFile`) is not one
   * the agent holds. The fix is `ssh-add` on that key.
   */
  | 'key-not-in-agent'
  /**
   * The same, for a host whose config names no key: the agent holds none of the default keys
   * (`~/.ssh/id_ed25519` and the like) that `ssh` would read from disk itself (RTM F-06a).
   */
  | 'default-key-not-in-agent'
  // ---- failed: ProxyCommand.
  /** The ProxyCommand exited, or could not start, before SSH got through it. */
  | 'proxy-command-failed'
  /*
   * The same, with the cause read from what the command printed (proxy-command.ts,
   * classifyProxyFailure). The text itself stays in main: it can name the host.
   */
  /** The shell could not find the command (exit 127): a PATH problem, or not installed. */
  | 'proxy-command-not-found'
  /** `aws ssm start-session` without Amazon's Session Manager plugin. */
  | 'proxy-aws-plugin-missing'
  /** The AWS profile the ProxyCommand names is not in ~/.aws. */
  | 'proxy-aws-profile-missing'
  /** The AWS CLI found no credentials. */
  | 'proxy-aws-no-credentials'
  /** AWS refused the credentials (403, access denied). */
  | 'proxy-aws-denied'
  /** AWS says the instance's SSM agent is not connected: stopped, starting, or agent down. */
  | 'proxy-aws-target-offline'
  /** The command could not verify AWS's TLS certificate (a proxy or a missing CA bundle). */
  | 'proxy-tls-failed'
  /** The ProxyCommand uses a %-token this app does not expand. */
  | 'proxy-command-unsupported'
  | 'proxy-jump-invalid'
  /**
   * A `Match exec` block might apply to this host (or a hop). This app never runs commands
   * from a config file, so it cannot know how `ssh` would reach the host, and refuses rather
   * than guess — the block may be what sends the connection through a bastion.
   */
  | 'match-exec-unsupported'
  | 'proxy-jump-loop'
  | 'protocol-error'
  // ---- offline
  | 'name-not-found'
  | 'unreachable'
  | 'refused'
  | 'timed-out'
  | 'connection-lost'
  /** It was connected and the connection dropped; belayterm is trying again on its own (phase 7f). */
  | 'reconnecting';

export interface HostStatus {
  state: HostConnectionState;
  /** Null unless `state` is `failed` or `offline`. */
  reason: HostStateReason | null;
  /**
   * When the failure belongs to a ProxyJump hop rather than to the host itself, that hop's
   * name as the config spells it. Null otherwise.
   */
  failedHop: string | null;
}

/** One row of the sidebar. Carries nothing that could authenticate anywhere. */
export interface HostSummary extends HostStatus {
  /** Opaque to the renderer. The only thing `hosts:connect` accepts. */
  id: string;
  /** The `Host` name from the config: what the user types after `ssh`. */
  alias: string;
  /** `HostName`, or the alias when the block does not set one. */
  address: string;
  /**
   * True when a `Match exec` block might have applied to this host. This app never runs a
   * command out of a config file, so the block was skipped and `ssh` may resolve the host
   * differently. The UI says so rather than presenting a guess as the answer.
   */
  skippedMatch: boolean;
  /**
   * For the Settings page: how the config says to reach the host. Read-only facts from the
   * user's own file, shown back to them. No key material — `keyFiles` are file NAMES only.
   */
  user: string;
  port: number;
  /** `ProxyJump` hops as the config spells them, first dialled first. Empty when direct. */
  jumpHosts: string[];
  /** True when a `ProxyCommand` is set. The command itself stays in main. */
  usesProxyCommand: boolean;
  /** The base names of the `IdentityFile`s the config names (`id_ed25519`), never a path. */
  keyFiles: string[];
  /** Shown in the sidebar: the user's host choice includes it (RTM F-12). Settings lists all. */
  shown: boolean;
  /** Added in belayterm, and still a block belayterm can edit in `belayterm.conf` (RTM F-12b). */
  editable: boolean;
  /**
   * In the user's own `~/.ssh/config`, in a form belayterm can copy field for field, and not
   * yet editable: Settings offers "Make editable" for it.
   */
  adoptable: boolean;
  /**
   * Editable, and ALSO in the user's own `~/.ssh/config`. belayterm.conf is read first, so its
   * entry wins; the user's own one still fills in anything belayterm's leaves out.
   */
  alsoInOwnConfig: boolean;
  /** Set when the host is a cloud server belayterm can start and stop (RTM F-65); null otherwise. */
  cloud: CloudInfo | null;
}

/** A host reached through `aws ssm start-session` to an EC2 instance. */
export interface CloudInfo {
  provider: 'aws';
  /** The user switched Start/Stop on for this host (Settings). Off until they do. */
  enabled: boolean;
  /** The `aws` program runs on this computer. Without it, Settings says how to get it. */
  cliFound: boolean;
}

/** EC2's own names for an instance's state. */
export type CloudServerState = 'pending' | 'running' | 'stopping' | 'stopped' | 'shutting-down' | 'terminated';

/** Why a status, start or stop did not happen, in words the renderer chooses. */
export type CloudProblem =
  | 'cli-missing'
  | 'profile-missing'
  | 'no-credentials'
  /** No `--region` on the host and none in the CLI's config. */
  | 'no-region'
  | 'expired'
  | 'denied'
  | 'not-found'
  | 'wrong-state'
  | 'network'
  | 'timeout'
  | 'failed'
  /** Start/Stop is off for this host, or it is not a cloud server. */
  | 'not-enabled'
  /** The user said no to Stop. */
  | 'cancelled';

export type CloudResult = { ok: true; state: CloudServerState } | { ok: false; problem: CloudProblem };

/** Which hosts belayterm shows: all of `~/.ssh/config`, or the aliases the user picked. */
export type HostChoice = { all: true } | { aliases: string[] };
/** `unset` until the user has answered the first-start question. */
export type HostChoiceKind = 'unset' | 'all' | 'chosen';

/** Why `~/.ssh/config` was not used. A missing file is not a problem, just an empty list. */
export type HostConfigProblem = 'unreadable' | 'unsafe-permissions';

export interface HostList {
  hosts: HostSummary[];
  configProblem: HostConfigProblem | null;
  /** Whether the user has chosen which hosts to show, and how. */
  choice: HostChoiceKind;
  /** How the sidebar sorts its hosts (RTM F-12c). 'own' until changed. */
  sort: HostSort;
}

/**
 * The sidebar's Sort menu (owner 2026-12-27: "instead of connected first put sort"):
 * - `own`: the user's own order, set with Move up / Move down;
 * - `connected`: connected hosts first, each group in the user's order;
 * - `name`: by name, A to Z.
 * Sorting only changes what is drawn, never the saved order.
 */
export const HOST_SORTS = ['own', 'connected', 'name'] as const;
export type HostSort = (typeof HOST_SORTS)[number];

/**
 * DESIGN §5, "AI agent awareness". Hints, derived in main from tmux's pane metadata and the
 * last line on screen; `awaiting-you` is a guess. Null wherever the evidence fits none of them.
 * Except where the agent says it itself (`reported`): then it is the agent's own word. `stopped`
 * only ever comes from there: an agent that ended its turn and asks nothing.
 */
export type AgentStatus = 'running' | 'awaiting-you' | 'stopped' | 'finished' | 'failed' | 'idle-shell';

/** What an agent that says it is waiting is waiting for. */
export type AgentAsks = 'permission' | 'question';

export interface WindowAgentStatus {
  /** tmux's own id (`@5`). */
  windowId: string;
  status: AgentStatus | null;
  /**
   * Present only when the window's program has ended and tmux does not say how. tmux 3.2a on a
   * busy server collects the last program to end only when another one does; until then
   * `status` is null, which alone would read as "open, nothing to say".
   */
  ended?: true;
  /**
   * Present when an AI agent is, or may be, running here, by its program's name: a hint, used
   * for the warning before a secret is pasted into a chat (RTM F-93).
   */
  agent?: true;
  /** Present when `status` is what the agent itself reports, not a guess from the screen. */
  reported?: true;
  /** With a reported `awaiting-you`: what it asks for, when the agent says. */
  asks?: AgentAsks;
}

/** One tmux session, as `list-sessions` describes it. */
export interface TmuxSessionSummary {
  /** tmux's own id (`$3`). Stable while the session lives, unlike its name, which can change. */
  id: string;
  /**
   * As tmux prints it, which is not always as it was typed: tmux escapes control characters
   * (a tab comes back as `\t` from 3.2 on). Display only; never used to address a session.
   */
  name: string;
  windows: number;
  /** Clients attached right now, from anywhere — another terminal counts. */
  attachedClients: number;
  /** Unix seconds, by the server's clock. */
  createdAt: number;
  lastActivityAt: number;
  /**
   * The project folder the session was started in, for grouping (RTM F-27). A home folder
   * at the start is shortened to `~`. Display only. Null when tmux did not say, or said
   * something that could not be shown safely.
   */
  folder: string | null;
  /** The status most worth a look among its windows; null when none could be told. */
  agentStatus: AgentStatus | null;
  /** One per window tmux reported, in tmux's order. Empty when statuses could not be read. */
  windowStatuses: WindowAgentStatus[];
}

/** What Settings → Agent bridge shows. Never the token. */
export interface BridgeState {
  /** The user's switch. Off until they turn it on. */
  enabled: boolean;
  /** Listening now. */
  running: boolean;
  port: number;
  /** Why it is on but not running. */
  problem: 'port-in-use' | 'failed' | null;
  /** Where the token lives: sealed by the OS keychain, or in memory until belayterm quits. */
  tokenKept: 'keychain' | 'until-quit';
  /** Agents the user allowed since belayterm started (or since the last new token). */
  allowedAgents: number;
}

export const BRIDGE_COPIES = ['claude-code', 'codex', 'gemini', 'grok', 'cursor', 'config'] as const;
/** What Copy puts on the clipboard: a `claude mcp add` command, or an `mcpServers` config. */
export type BridgeCopy = (typeof BRIDGE_COPIES)[number];

/** The agents Connect can set up by itself: every copy but the generic 'config'. */
export const BRIDGE_AGENTS = ['claude-code', 'codex', 'gemini', 'grok', 'cursor'] as const;

export type BridgeAgent = (typeof BRIDGE_AGENTS)[number];

/**
 * not-found: the agent's CLI is not in any usual place. cannot-edit: its settings file holds
 * something belayterm will not rewrite. failed: the agent's command or the write failed.
 */
export type BridgeConnectResult = { ok: true } | { ok: false; problem: 'not-found' | 'cannot-edit' | 'failed' };

/** The two notification switches of Needs attention. */
export const ATTENTION_SWITCHES = ['needs', 'done'] as const;

export type AttentionSwitch = (typeof ATTENTION_SWITCHES)[number];

/** Which attention notifications are on. `needs` is on until switched off; `done` is off. */
export type AttentionSettings = Record<AttentionSwitch, boolean>;

/** How busy this computer is (RTM F-27g). */
export interface SystemUsage {
  /** 0 to 100 over all processors since the last reading; null on the first. */
  cpuPercent: number | null;
  /** What programs use, without the system's file cache. */
  memoryUsedKb: number;
  memoryTotalKb: number;
}

/** Who answers belayterm's AI features: nobody (the default), Claude, or a model on this computer. */
export const AI_PROVIDERS = ['off', 'anthropic', 'local'] as const;
export type AiProvider = (typeof AI_PROVIDERS)[number];

/** The Claude models Settings offers, most capable first. The first is the default. */
export const AI_MODELS = ['claude-opus-5-6', 'claude-sonnet-5-6', 'claude-haiku-5-5'] as const;
export type AiModel = (typeof AI_MODELS)[number];

/** What Settings → AI shows. Never the key, nor any part of it. */
export interface AiState {
  provider: AiProvider;
  /** An Anthropic key is held: sealed in the keychain, or in memory until quit. */
  keySaved: boolean;
  /** Where a key is kept: the OS keychain, or memory only where there is none. */
  keyKept: 'keychain' | 'until-quit';
  model: AiModel;
  /** The local server, as `http://127.0.0.1:11434`; null until one is chosen. */
  localAddress: string | null;
  localModel: string | null;
  /** Whole US dollars a calendar month, for Claude. */
  limitUsd: number;
  /** Spent on Claude this calendar month, by belayterm's own count. */
  spentUsd: number;
}

/** How `ai:useClipboardKey` went. */
export type AiKeyResult =
  | 'saved'
  /** The clipboard held nothing shaped like an Anthropic key. */
  | 'no-key'
  /** Anthropic said the key is not valid, or not allowed. */
  | 'rejected'
  /** Anthropic could not be reached. Nothing was saved. */
  | 'unreachable'
  | 'failed';

export interface AiKeyAnswer {
  result: AiKeyResult;
  state: AiState;
}

/** What "While you were away" would send, shown to the user before anything is. */
export type AwayPrepare =
  | {
      ok: true;
      previewId: string;
      /** Exactly the text that Send sends, after redaction and placeholders. */
      preview: string;
      windows: number;
      provider: 'anthropic' | 'local';
      model: string;
      /** The most it can cost, in US dollars; null for a model on this computer. */
      maxUsd: number | null;
    }
  | {
      ok: false;
      problem: 'off' | 'no-key' | 'no-local-model' | 'over-limit' | 'not-connected' | 'no-session' | 'nothing-to-read' | 'failed';
    };

export type AwayAnswer =
  | {
      ok: true;
      /** Plain text. Shown as text, never as HTML. */
      summary: string;
      /** Lines of the summary holding a command that could do damage, and why. */
      risky: { line: string; why: string }[];
      model: string;
    }
  | {
      ok: false;
      problem: 'expired' | 'off' | 'no-key' | 'no-local-model' | 'over-limit' | 'too-long' | 'rejected' | 'unreachable' | 'refused' | 'failed';
    };

export type AiLocalModels =
  | { ok: true; models: string[] }
  /** `not-local`: the address is not http on this computer. `unreachable`: nothing answered. `bad-answer`: it did not list models. */
  | { ok: false; problem: 'not-local' | 'unreachable' | 'bad-answer' };

/** How careful to be with a command an agent asks to run (agents/command-risk.ts). A hint. */
export type ApprovalRisk = 'destructive' | 'caution' | 'normal';

/** An agent's permission question, read off a window's screen in main (RTM F-71). */
export interface ApprovalPrompt {
  /** "Claude Code". */
  agent: string;
  /** "Bash command". */
  title: string;
  /** What the agent says the command is for, if it said. */
  description: string | null;
  /** Exactly as the prompt shows it. */
  command: string;
  risk: ApprovalRisk;
  riskLabel: string;
  riskReason: string | null;
  /** Ties an answer to this exact question on this window. */
  fingerprint: string;
}

/** `prompt` is null when the window shows no question a card can answer. */
export type ApprovalReadResult = { ok: true; prompt: ApprovalPrompt | null } | { ok: false; problem: 'not-connected' | 'failed' };

/** The agents a task can be started with (RTM F-70). Main maps each to its program. */
export const TASK_AGENTS = ['claude-code', 'codex', 'gemini'] as const;
export type TaskAgent = (typeof TASK_AGENTS)[number];

/** The "Start an agent" form. Every field is checked again in main. */
export interface TaskRequest {
  hostId: string;
  /** `~`, `~/…` or absolute. */
  folder: string;
  agent: TaskAgent;
  brief: string;
  /** Empty to have one made from the brief. */
  title: string;
  /** Give the task its own branch and folder, where the folder is a git project. */
  ownBranch: boolean;
}

/** Whether the task gets its own branch, and if not, why not. */
export type TaskBranch = 'own' | 'off' | 'not-git' | 'no-git' | 'no-commits';

/** What Start would do. Main keeps the plan; the page gets it to show. */
export interface TaskPlan {
  id: string;
  title: string;
  branch: TaskBranch;
  /** The commands, in order, as they run on the server; `~` for the home folder. */
  commands: string[];
}

export type TaskProblem =
  | 'not-connected'
  | 'connection-lost'
  | 'no-such-folder'
  | 'tmux-not-installed'
  | 'agent-not-found'
  /** Nine tasks of that name are there already. */
  | 'name-taken'
  /** Something of that name appeared since the plan was made. Nothing was started. */
  | 'changed'
  /** The plan is no longer held: too old, or already used. */
  | 'expired'
  | 'git-failed'
  /** The branch and folder were made, but tmux would not start the session. */
  | 'start-failed'
  | 'failed';

export type TaskPrepareResult = { ok: true; plan: TaskPlan } | { ok: false; problem: TaskProblem };
export type TaskStartResult = { ok: true; task: TaskRecord } | { ok: false; problem: TaskProblem };

/** A task as belayterm remembers it, on this computer only. Never the brief. */
export interface TaskRecord {
  id: string;
  title: string;
  hostId: string;
  agent: TaskAgent;
  /** Where the agent works, `~` for home. */
  folder: string;
  /** `task/…`, or null when it works in the project's own folder. */
  branch: string | null;
  /** The session's name when it was started. */
  sessionName: string;
  /** tmux's ids, and when the session was made: ids are used again after a server restart. */
  sessionId: string;
  sessionCreatedAt: number;
  windowId: string;
  /** Milliseconds, by this computer's clock. */
  startedAt: number;
}

export type TaskChoices = Pick<TaskRequest, 'hostId' | 'folder' | 'agent' | 'ownBranch'>;

export interface TaskList {
  tasks: TaskRecord[];
  /** What was chosen last time, or null before the first task. */
  last: TaskChoices | null;
}

/** What `secrets:take` found on the clipboard. Main keeps it; this says only what it looks like. */
export interface SecretDraft {
  id: string;
  /** The names in a copied NAME=value list; empty for a lone value, which the user names. */
  names: string[];
  /** How long a lone value is, so the user can tell they copied the right thing; else null. */
  length: number | null;
}

export type SecretTakeProblem =
  | 'empty'
  | 'too-big'
  /** Several lines, and not every one is NAME=value. A private key is one such text. */
  | 'not-a-list'
  | 'repeated'
  /** Characters that do not show, which would make it a wrong key. */
  | 'hidden'
  /** Quotes or backslashes that programs reading a .env would not agree on. */
  | 'quotes';

export type SecretTakeResult = { ok: true; draft: SecretDraft } | { ok: false; problem: SecretTakeProblem };

export interface SecretRequest {
  draftId: string;
  hostId: string;
  /** `~`, `~/…` or absolute. */
  folder: string;
  /** For a lone value; empty when the copied list has names of its own. */
  name: string;
}

/** What Send would do. */
export interface SecretPlan {
  id: string;
  names: string[];
  /** Those already in the file, whose present value would be lost. */
  replaces: string[];
  /** The `.env` file, `~` for the home folder. */
  file: string;
  isNew: boolean;
  /** git ignores the file, or the folder is in no git project. Anything else is a problem. */
  git: 'ignored' | 'none';
  /** Others on the server can read the file now; after Send only the user can. */
  wasOpen: boolean;
}

export type SecretProblem =
  | 'not-connected'
  | 'connection-lost'
  /** What was taken, or the plan, is no longer held. */
  | 'expired'
  | 'no-such-folder'
  | 'not-ignored'
  | 'tracked'
  | 'git-unsure'
  | 'not-a-file'
  | 'no-access'
  | 'unreadable'
  /** A name appeared in the file since the plan was made. Nothing was saved. */
  | 'changed'
  /** The plan replaces something and the user has not said yes to that. */
  | 'would-replace'
  | 'failed';

export type SecretPrepareResult = { ok: true; plan: SecretPlan } | { ok: false; problem: SecretProblem };

/** `line` is for the agent: names and the file, nothing else. */
export type SecretSendResult =
  | {
      ok: true;
      line: string;
      /** The clipboard still held what was taken, so it now holds `line` instead. */
      cleared: boolean;
    }
  | { ok: false; problem: SecretProblem };

export type ApprovalChoice = 'approve' | 'deny';

/**
 * `changed`: the question on screen is not the one on the card, so nothing was pressed.
 * `cancelled`: the user said no in the confirmation. `failed`: tmux did not take the key.
 */
export type ApprovalAnswerResult = { ok: true } | { ok: false; problem: 'changed' | 'cancelled' | 'not-connected' | 'failed' };

/** Why the sessions of a host could not be listed or a session could not be started. */
export type SessionProblem =
  /** The host is not connected (any more). Connect first. */
  | 'not-connected'
  /** No `tmux` on PATH, nor where Homebrew puts it. */
  | 'tmux-not-installed'
  /** tmux ran and printed lines this app does not recognise — often a shell startup file printing. */
  | 'unreadable-output'
  /** tmux answered with an error. */
  | 'tmux-failed'
  /** Starting a session: one with that name exists already. */
  | 'session-exists'
  /** Starting a session in a folder: there is no such folder on the host, or it cannot be entered. */
  | 'no-such-folder'
  /** No answer in time. */
  | 'timed-out'
  /** The connection dropped while waiting. */
  | 'connection-lost';

export type SessionListResult =
  | { ok: true; sessions: TmuxSessionSummary[] }
  | { ok: false; problem: SessionProblem };

/**
 * Phase 4 (DESIGN §3 "Attachment", §8). One tmux window of an attached session: one tab.
 * `columns`/`rows` are the size of the window's ACTIVE PANE as tmux has it, which is the
 * pane the tab shows; the terminal is drawn at exactly that size.
 */
export interface AttachedWindow {
  /** tmux's own id (`@5`). The only thing the attach channels accept to name a window. */
  id: string;
  index: number;
  /** Display text: control and invisible characters replaced, length capped. */
  name: string;
  /** The session's current window, as tmux sees it. */
  active: boolean;
  panes: number;
  columns: number;
  rows: number;
}

/** Why an attachment ended. Detaching never ends anything on the server; only `killed` did. */
export type AttachEndReason =
  /** The user detached. Everything is still running on the server. */
  | 'detached'
  /** The user chose Kill for the whole session. */
  | 'killed'
  /** The session is gone — ended by something else, or its last window closed. */
  | 'session-ended'
  /** There was no such session by the time the attach reached tmux. */
  | 'session-not-found'
  | 'tmux-not-installed'
  /** The SSH connection dropped. The session itself is most likely still running. */
  | 'connection-lost'
  /** tmux said something this app could not follow, so it stopped listening. */
  | 'protocol-error';

/** Why a picture was not pasted. `no-image`: the clipboard holds none. */
/** `not-image`: dropped bytes that are not a PNG or JPEG main will decode (attach:dropImage). */
export type PasteImageProblem = 'no-image' | 'not-image' | 'too-large' | 'not-connected' | 'failed';
export type PasteImageResult = { ok: true; path: string } | { ok: false; problem: PasteImageProblem };

/**
 * attach:openLink. `opened`: handed to the browser. `cancelled`: main asked, and the user said
 * no. `refused`: not an http(s) link main will open (or it holds a user name or password).
 */
export type OpenLinkResult = 'opened' | 'cancelled' | 'refused';

export type AttachOpenResult =
  | { ok: true; attachId: string }
  | { ok: false; problem: 'not-connected' | 'connection-lost' | 'too-many' };

/** The payload of `local:event`. `code` is the shell's exit code. */
export type LocalEvent =
  | { termId: string; kind: 'output'; data: Uint8Array }
  | { termId: string; kind: 'exit'; code: number | null };

/**
 * `local:open` and `local:openOnHost`. `unavailable`: the pseudo-terminal part could not load
 * on this computer. `failed`: the shell would not start. `too-many`: eight are open already.
 * Host terminals only: `not-connected`, and `connection-lost` (the host refused a shell, or
 * the connection dropped while it opened).
 */
export type LocalOpenResult =
  | { ok: true; termId: string; name: string }
  | { ok: false; problem: 'too-many' | 'unavailable' | 'failed' | 'not-connected' | 'connection-lost' };

/** The payload of `attach:event`. Every event names the attachment it belongs to. */
export type AttachEvent =
  | { attachId: string; kind: 'windows'; windows: AttachedWindow[] }
  /** Bytes for the terminal of one tab, exactly as the pane produced them. */
  | { attachId: string; kind: 'output'; windowId: string; data: Uint8Array }
  /** Start this tab's terminal over: clear it, then write `data` (the screen as it is now). */
  | { attachId: string; kind: 'reset'; windowId: string; data: Uint8Array }
  /** The session journal as tmux reports it, sent when it changes (phase 7c). */
  | { attachId: string; kind: 'journal'; journal: JournalState }
  /** Whether a bigger client is on the session, so its windows may be larger than this one (F-29). */
  | { attachId: string; kind: 'sizing'; biggerElsewhere: boolean }
  /** Final. Nothing arrives for this attachment afterwards. */
  | { attachId: string; kind: 'ended'; reason: AttachEndReason };

/**
 * The session journal, read back from tmux, never assumed. `on`: belayterm's mark is on the
 * session (new windows and panes get journalled). `recording` of `panes` are writing now;
 * fewer than all means a pane hit the size cap, its folder could not be written, or it had
 * a pipe of its own already.
 */
export interface JournalState {
  on: boolean;
  recording: number;
  panes: number;
}

/** The payload of `hosts:state`. */
export interface HostStateEvent extends HostStatus {
  id: string;
}

/**
 * The surface exposed on `window.belayterm` by the preload script.
 * Deliberately small. Growing it is a design decision, not an implementation detail.
 */
export interface BelaytermApi {
  getInfo(): Promise<AppInfo>;
  window: {
    minimize(): void;
    maximize(): void;
    close(): void;
    /** Edit → Paste, for right-click in a terminal: the clipboard goes in as a paste event. */
    paste(): void;
    /** Answer an in-flight `menu:closeRequest`. */
    resolveClose(resolution: CloseResolution): void;
    /** Tells main which Session menu items apply now. */
    setSessionMenu(state: SessionMenuState): void;
  };
  /**
   * Subscribe to main-process menu commands. Returns an unsubscribe function.
   *
   * Returning the unsubscriber (rather than exposing a `removeListener`) keeps the bridge
   * surface small and makes the React cleanup path obvious: the effect returns it directly.
   * The renderer never sees an Electron event object — only the command name — so no
   * `sender`, `ports` or other privileged handles cross the boundary.
   */
  onMenuCommand(handler: (command: MainEvent) => void): () => void;
  hosts: {
    list(): Promise<HostList>;
    /** Which hosts to show; resolves with the fresh list. Writes only belayterm's preferences. */
    setShown(choice: HostChoice): Promise<HostList>;
    /** Every listed host id, in the order wanted; resolves with the list in that order. */
    setOrder(ids: string[]): Promise<HostList>;
    setSort(sort: HostSort): Promise<HostList>;
    /** Rejects if `id` is not a host `list()` returned. Resolves once accepted, not once connected. */
    connect(id: string): Promise<void>;
    disconnect(id: string): Promise<void>;
    /** Subscribe to connection-state changes. Returns an unsubscribe function. */
    onState(handler: (event: HostStateEvent) => void): () => void;
    /** Writes nothing. Rejects only on input that is not a NewHost at all. */
    previewNew(host: NewHost): Promise<NewHostPreview>;
    /** Appends the host to ~/.ssh/belayterm.conf, adding the Include line if needed. */
    addNew(host: NewHost): Promise<AddHostResult>;
    parsePasted(text: string): Promise<ParsedHostResult>;
    /** The fields of an editable host, to fill the form; null for any other. */
    getEditable(id: string): Promise<NewHost | null>;
    /** Writes nothing. The text is the block that would replace the host's current one. */
    previewEdit(id: string, host: NewHost): Promise<NewHostPreview>;
    /** Rewrites the host's block in ~/.ssh/belayterm.conf, after a backup and the user's yes. */
    saveEdit(id: string, host: NewHost): Promise<EditHostResult>;
    /** Removes the host's block from ~/.ssh/belayterm.conf, after a backup and the user's yes. */
    remove(id: string): Promise<EditHostResult>;
    /** Copies a host from ~/.ssh/config into belayterm.conf, after the user's yes, to make it editable. */
    adopt(id: string): Promise<AdoptHostResult>;
    /** Contacts the host for its key only, when the user asks. */
    lookUpHostKey(id: string): Promise<NewHostKey | null>;
    /** Resolves true once recorded and reconnecting; false if the fingerprint no longer matches. */
    trustHostKey(id: string, fingerprint: string): Promise<boolean>;
    /** RTM F-06a: after the user's yes, loads this host's default keys when it connects, and connects. */
    useDefaultKey(id: string): Promise<UseDefaultKeyResult>;
  };
  /** The terminal panel. Every function but `open` and `onEvent` takes the `termId` `open` returned. */
  local: {
    /** Rejects unless `columns` and `rows` are a terminal size. */
    open(columns: number, rows: number): Promise<LocalOpenResult>;
    /** A shell on a connected host. Rejects unless `hostId` is a listed host and the size is one. */
    openOnHost(hostId: string, columns: number, rows: number): Promise<LocalOpenResult>;
    input(termId: string, data: string): Promise<void>;
    resize(termId: string, columns: number, rows: number): Promise<void>;
    /** Ends the shell. */
    close(termId: string): Promise<void>;
    onEvent(handler: (event: LocalEvent) => void): () => void;
  };
  /** RTM F-65. Every function takes a listed host id; `setEnabled` also a boolean. */
  cloud: {
    /** Switches Start/Stop on or off for one host. Resolves with the fresh list. */
    setEnabled(id: string, enabled: boolean): Promise<HostList>;
    status(id: string): Promise<CloudResult>;
    start(id: string): Promise<CloudResult>;
    /** Main asks the user first, and disconnects the host before the server stops. */
    stop(id: string): Promise<CloudResult>;
  };
  sessions: {
    /** Rejects only if `hostId` is not a listed host; every other outcome is in the result. */
    list(hostId: string): Promise<SessionListResult>;
    /** Rejects if `hostId` is not listed or `name` is not a valid session name. */
    /** `folder`: `~`, `~/…` or an absolute path on the host to start it in; home when left out. */
    create(hostId: string, name: string, folder?: string): Promise<SessionListResult>;
    /** Rejects if `hostId` is not listed, `sessionId` is not a tmux id, or `name` is not valid. */
    rename(hostId: string, sessionId: string, name: string): Promise<SessionListResult>;
  };
  settings: {
    getAppearance(): Promise<Appearance>;
    /** Rejects unless `appearance` is one of `APPEARANCES`. */
    setAppearance(appearance: Appearance): Promise<void>;
    getUpdates(): Promise<UpdateState>;
    /** Rejects unless `enabled` is a boolean. */
    setUpdateCheck(enabled: boolean): Promise<void>;
    /**
     * `notes` opens the release page; `download` fetches the installer into Downloads and
     * checks it; `open` opens what was saved; `browser` opens the installer's link instead.
     * Rejects any other word.
     */
    openUpdate(which: UpdateLink): Promise<void>;
    /** Asks GitHub for the latest release now, even with the daily check off. Takes nothing. */
    checkUpdates(): Promise<UpdateCheckResult>;
    getAttention(): Promise<AttentionSettings>;
    /** Rejects unless `which` is one of ATTENTION_SWITCHES and `on` a boolean. */
    setAttention(which: AttentionSwitch, on: boolean): Promise<AttentionSettings>;
    getSystemMeter(): Promise<boolean>;
    /** Rejects unless `on` is a boolean. Resolves to what is now saved. */
    setSystemMeter(on: boolean): Promise<boolean>;
    /** Null while the meter is off. */
    getSystemUsage(): Promise<SystemUsage | null>;
  };
  /** The agent bridge. The token stays in main: `copy` puts it on the clipboard. */
  bridge: {
    get(): Promise<BridgeState>;
    /** Rejects anything but a boolean. */
    set(enabled: boolean): Promise<BridgeState>;
    /** Rejects anything but one of `BRIDGE_COPIES`. */
    copy(which: BridgeCopy): Promise<void>;
    /** Rejects anything but one of `BRIDGE_AGENTS`. */
    connect(which: BridgeAgent): Promise<BridgeConnectResult>;
    newToken(): Promise<BridgeState>;
  };
  /** AI settings. The key stays in main: `useClipboardKey` reads it from the clipboard there. */
  ai: {
    get(): Promise<AiState>;
    /** Rejects anything but one of `AI_PROVIDERS`. */
    setProvider(provider: AiProvider): Promise<AiState>;
    /** Takes nothing. */
    useClipboardKey(): Promise<AiKeyAnswer>;
    removeKey(): Promise<AiState>;
    /** Rejects anything but one of `AI_MODELS`. */
    setModel(model: AiModel): Promise<AiState>;
    /** Rejects a non-string or one over 200 characters; answers `not-local` for any address off this computer. */
    findLocalModels(address: string): Promise<AiLocalModels>;
    /** Rejects an address off this computer or a model name that is not a plain name. */
    setLocal(address: string, model: string): Promise<AiState>;
    /** Rejects anything but a whole number from 1 to 1000. */
    setSpendLimit(usd: number): Promise<AiState>;
    /** Reads and prepares; sends nothing. Rejects an unlisted host or a non-session id. */
    prepareAway(hostId: string, sessionId: string): Promise<AwayPrepare>;
    /** Sends what `prepareAway` showed, once. Rejects anything but a preview id. */
    sendAway(previewId: string): Promise<AwayAnswer>;
    dropAway(previewId: string): Promise<void>;
  };
  /** Phase 4. Every function but `open` and `onEvent` takes the `attachId` `open` returned. */
  attach: {
    /** Rejects if `hostId` is not listed or `sessionId` is not a tmux session id. */
    open(hostId: string, sessionId: string): Promise<AttachOpenResult>;
    /** Leaves the session running on the server. */
    detach(attachId: string): Promise<void>;
    input(attachId: string, windowId: string, data: string): Promise<void>;
    resize(attachId: string, columns: number, rows: number): Promise<void>;
    /** Makes the session this window's size although a bigger one shows it too (RTM F-29). */
    fitHere(attachId: string): Promise<void>;
    selectWindow(attachId: string, windowId: string): Promise<void>;
    newWindow(attachId: string): Promise<void>;
    /** Ends the window on the server. Only after the user chose Kill. */
    killWindow(attachId: string, windowId: string): Promise<void>;
    /** Ends the session on the server. Only after the user chose Kill. */
    killSession(attachId: string): Promise<void>;
    /** Rejects unless `name` is a plain window name (main's `isWindowName`). The tab changes when tmux says it did. */
    renameWindow(attachId: string, windowId: string, name: string): Promise<void>;
    /** Rejects anything but a boolean. The state follows as a `journal` event. */
    setJournal(attachId: string, on: boolean): Promise<void>;
    /** The folder the window's active pane is in now, home shown as `~`; null when tmux does not say. */
    windowFolder(attachId: string, windowId: string): Promise<string | null>;
    /** Saves the clipboard's picture on the host; resolves with its path there, or why not. */
    pasteImage(attachId: string): Promise<PasteImageResult>;
    /** Saves a dropped picture's bytes on the host as PNG; resolves with its path there, or why not. */
    dropImage(attachId: string, bytes: Uint8Array): Promise<PasteImageResult>;
    /** Opens a link from the session in the user's browser; main checks it, and may ask first. */
    openLink(attachId: string, url: string): Promise<OpenLinkResult>;
    onEvent(handler: (event: AttachEvent) => void): () => void;
  };
  /** RTM F-71. Both take a listed host id and a tmux window id (`@3`). */
  approvals: {
    read(hostId: string, windowId: string): Promise<ApprovalReadResult>;
    answer(hostId: string, windowId: string, fingerprint: string, choice: ApprovalChoice): Promise<ApprovalAnswerResult>;
  };
  /** RTM F-27c, F-27d. Local only; see `folders:get` / `folders:set`. */
  folders: {
    get(): Promise<FolderLayouts>;
    /** Rejects unless `hostId` is listed and `layout` passes `parseFolderLayout`. */
    set(hostId: string, layout: FolderLayout): Promise<void>;
    /** Folders on the host that match what was typed, likeliest first; null when it did not answer. */
    find(hostId: string, text: string): Promise<string[] | null>;
  };
  /** RTM F-70. Only `start` starts anything, and only a plan `prepare` answered with. */
  tasks: {
    get(): Promise<TaskList>;
    prepare(request: TaskRequest): Promise<TaskPrepareResult>;
    start(planId: string): Promise<TaskStartResult>;
    forget(taskId: string): Promise<TaskList>;
  };
  /** Send a secret (RTM F-92). No way to hand a value over, and none to read one back. */
  secrets: {
    take(): Promise<SecretTakeResult>;
    prepare(request: SecretRequest): Promise<SecretPrepareResult>;
    send(planId: string, replace: boolean): Promise<SecretSendResult>;
    drop(): Promise<void>;
  };
}

declare global {
  interface Window {
    belayterm: BelaytermApi;
  }
}
