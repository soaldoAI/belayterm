/**
 * The Phase 1 IPC surface, written out by hand.
 *
 * `src/shared/ipc.ts` is the contract; this file is a deliberate, independent copy of it. If the
 * two disagree, a test fails and somebody has to decide whether the contract really changed —
 * which is the point. Growing the surface is a design decision, not an implementation detail
 * (ipc.ts: "Deliberately small").
 *
 * Updated 2026-12-21 for the main→renderer direction. The reason that direction exists is
 * load-bearing and is asserted elsewhere, not just listed here: a menu accelerator is handled in
 * main and never reaches the renderer, so File → Close must ASK the renderer rather than carry
 * `role: 'close'` (DESIGN.md §4.3, and test/main/menu-safeguards.test.ts).
 *
 * The `Assert*` types below are checked by `npm run typecheck`, not by `npm test`: they fail
 * compilation if the interfaces in ipc.ts stop matching these lists.
 */
import type {
  AppInfo,
  CloudInfo,
  AttachedWindow,
  AttachEventChannel,
  AttachOpenResult,
  BelaytermApi,
  BridgeConnectResult,
  BridgeState,
  CloseResolution,
  HostEvent,
  HostList,
  HostStateEvent,
  HostSummary,
  IpcChannel,
  LocalEventChannel,
  MainEvent,
  SessionListResult,
  SecretDraft,
  SecretRequest,
  TaskRecord,
  TmuxSessionSummary,
} from '@shared/ipc';

/** Renderer → main. */
export const EXPECTED_CHANNELS = [
  'app:getInfo',
  'window:minimize',
  'window:maximize',
  'window:close',
  'window:paste',
  'window:resolveClose',
  // Three booleans for the Session menu (0.1.8+). See test/main/ipc-validation.test.ts.
  'window:setSessionMenu',
  // Phase 2 (DESIGN §8). Three channels, and between them exactly one piece of input: the id
  // of a host that hosts:list returned. See test/main/ipc-validation.test.ts.for what is refused.
  'hosts:list',
  // Which hosts to show (0.1.10, RTM F-12): { all: true } or { aliases }. Writes only preferences.
  'hosts:setShown',
  // RTM F-12c. Listed host ids only, and a boolean. Writes belayterm's own preferences.
  'hosts:setOrder',
  'hosts:setSort',
  'hosts:connect',
  'hosts:disconnect',
  // Add host and trust on first use (2026-12-23). A NewHost's fields (never config text; main
  // builds the block from fixed templates), pasted text that is only parsed, and a host id
  // plus the fingerprint the user was shown. Main asks the user in a native dialog before it
  // writes anything. See test/main/ipc-validation.test.ts.for what is refused.
  'hosts:previewNew',
  'hosts:addNew',
  'hosts:parsePasted',
  'hosts:getEditable',
  'hosts:previewEdit',
  'hosts:saveEdit',
  'hosts:remove',
  'hosts:adopt',
  'hosts:lookUpHostKey',
  'hosts:trustHostKey',
  'hosts:useDefaultKey',
  // RTM F-65. A listed host id (and for setEnabled a boolean). Never an instance id, region or command.
  'cloud:setEnabled',
  'cloud:status',
  'cloud:start',
  'cloud:stop',
  // Phase 3. A host id, and for create one name held to [A-Za-z0-9_-]. No command, no path.
  'sessions:list',
  'sessions:create',
  'sessions:rename',
  // The Settings page. `set` takes one of three words; see test/main/hosts-ipc.test.ts.
  'settings:getAppearance',
  'settings:setAppearance',
  // The update notice (2026-12-23). No argument, a boolean, or one of two words: main builds
  // every URL it opens. See test/main/ipc-validation.test.ts.for what is refused.
  'settings:getUpdates',
  'settings:setUpdateCheck',
  'settings:openUpdate',
  // About asks once, by hand (2026-12-23). No argument: nothing from the page reaches GitHub.
  'settings:checkUpdates',
  // Needs attention (owner 2026-12-27): one of two words and a boolean.
  'settings:getAttention',
  'settings:setAttention',
  // The CPU and memory meter (RTM F-27g): nothing in but one boolean, three numbers out.
  'settings:getSystemMeter',
  'settings:setSystemMeter',
  'settings:getSystemUsage',
  'bridge:get',
  'bridge:set',
  'bridge:copy',
  'bridge:newToken',
  'bridge:connect',
  'ai:get',
  'ai:setProvider',
  'ai:useClipboardKey',
  'ai:removeKey',
  'ai:setModel',
  'ai:findLocalModels',
  'ai:setLocal',
  'ai:setSpendLimit',
  'ai:prepareAway',
  'ai:sendAway',
  'ai:dropAway',
  // Phase 4 (decided 2026-12-22). `open` takes a listed host's id and a tmux session id;
  // everything else takes the opaque attachId it returned, plus at most a tmux window id, a
  // size, or keystroke text. No pane id, no tmux command, no address. See
  // test/main/attach-ipc.test.ts for what is refused.
  'attach:open',
  'attach:detach',
  'attach:input',
  'attach:resize',
  // F-29: the attachId alone.
  'attach:fitHere',
  'attach:selectWindow',
  'attach:newWindow',
  'attach:killWindow',
  'attach:killSession',
  'attach:renameWindow',
  'attach:setJournal',
  // The attachId and a window id; answers a folder to show, or null.
  'attach:windowFolder',
  'attach:pasteImage',
  'attach:dropImage',
  'attach:openLink',
  'local:open',
  'local:openOnHost',
  'local:input',
  'local:resize',
  'local:close',
  'approvals:read',
  'approvals:answer',
  'folders:get',
  'folders:set',
  // A host id and the text in a Folder box; answers folder names. test/main/folder-search.test.ts.
  'folders:find',
  // Agent tasks (RTM F-70). `prepare` takes the form and starts nothing; `start` and `forget`
  // take an id main handed out. Never a command. See test/main/tasks-ipc.test.ts.
  'tasks:get',
  'tasks:prepare',
  'tasks:start',
  'tasks:forget',
  // Send a secret (RTM F-92). No channel carries a value, either way: `take` has no argument
  // and answers with names and a length. See test/main/send-secret.test.ts.
  'secrets:take',
  'secrets:prepare',
  'secrets:send',
  'secrets:drop',
] as const;

/** Main → renderer. */
export const EXPECTED_MAIN_EVENTS = [
  'menu:showAbout',
  'menu:closeRequest',
  'menu:toggleSidebar',
  'menu:find',
  'menu:showSettings',
  'menu:appearanceChanged',
  'menu:updatesChanged',
  'menu:attach',
  'menu:detach',
  'menu:detachAll',
  'menu:newWindow',
  'menu:renameSession',
  'menu:killWindow',
  'menu:showGuide',
  'menu:showShortcuts',
  'menu:addHost',
  'menu:toggleTerminalPanel',
  'menu:showAttention',
] as const;

/** Main → renderer, with a payload. Separate from the menu commands, which carry none. */
export const EXPECTED_HOST_EVENTS = ['hosts:state'] as const;

/** Main → renderer: what an attached session did. One channel, a tagged payload. */
export const EXPECTED_ATTACH_EVENTS = ['attach:event'] as const;

/** Main → renderer: what a local shell in the terminal panel printed, and its end. */
export const EXPECTED_LOCAL_EVENTS = ['local:event'] as const;

/** Everything `src/shared/` is allowed to export at runtime. Types erase; these do not. */
export const EXPECTED_SHARED_RUNTIME_EXPORTS = [
  'IPC_CHANNELS',
  'MAIN_EVENTS',
  'HOST_EVENTS',
  'ATTACH_EVENTS',
  'LOCAL_EVENTS',
  // The three appearance words, so main validates against the same list the type is made of.
  'APPEARANCES',
  // The three Sort words (owner 2026-12-27), for the same reason.
  'HOST_SORTS',
  // The two update-notice words ('notes', 'download'), for the same reason.
  'UPDATE_LINKS',
  // The agent bridge's two Copy words, for the same reason.
  'BRIDGE_COPIES',
  'BRIDGE_AGENTS',
  // The two attention notification switches (owner 2026-12-27), for the same reason.
  'ATTENTION_SWITCHES',
  // The AI provider and model words (owner 2026-12-27), for the same reason.
  'AI_PROVIDERS',
  'AI_MODELS',
  // The agents a task can be started with (RTM F-70), for the same reason.
  'TASK_AGENTS',
  // The four Add-host template names, for the same reason.
  'HOST_TEMPLATES',
  // The three Session menu flags, so main checks exactly those keys (0.1.8+).
  'SESSION_MENU_KEYS',
] as const;

/** The key the preload script must expose on `window` — see `declare global` in ipc.ts. */
export const EXPECTED_BRIDGE_KEY = 'belayterm';

export const EXPECTED_API_KEYS = [
  'getInfo',
  'window',
  'onMenuCommand',
  'hosts',
  'sessions',
  'settings',
  'bridge',
  'ai',
  'attach',
  'local',
  'cloud',
  'approvals',
  'folders',
  'tasks',
  'secrets',
] as const;

/** The terminal panel. No program, folder or environment: main chooses those. */
export const EXPECTED_LOCAL_KEYS = ['open', 'openOnHost', 'input', 'resize', 'close', 'onEvent'] as const;

/** The agent bridge. No getter for the token: it never crosses to the page. */
export const EXPECTED_BRIDGE_KEYS = ['get', 'set', 'copy', 'newToken', 'connect'] as const;

/** AI settings. No getter for the key, and no way to hand one over: main reads the clipboard. */
export const EXPECTED_AI_KEYS = ['get', 'setProvider', 'useClipboardKey', 'removeKey', 'setModel', 'findLocalModels', 'setLocal', 'setSpendLimit', 'prepareAway', 'sendAway', 'dropAway'] as const;

/** Agent tasks. No way to hand over a command: `start` takes a plan's id. */
export const EXPECTED_TASKS_KEYS = ['get', 'prepare', 'start', 'forget'] as const;

/** Send a secret. No way to hand a value over or read one back. */
export const EXPECTED_SECRETS_KEYS = ['take', 'prepare', 'send', 'drop'] as const;

export const EXPECTED_CLOUD_KEYS = ['setEnabled', 'status', 'start', 'stop'] as const;

export const EXPECTED_ATTACH_KEYS = [
  'open',
  'detach',
  'input',
  'resize',
  'fitHere',
  'selectWindow',
  'newWindow',
  'killWindow',
  'killSession',
  'renameWindow',
  'setJournal',
  'windowFolder',
  'pasteImage',
  'dropImage',
  'openLink',
  'onEvent',
] as const;

/** Every field that crosses about a window of an attached session. No pane id, ever. */
export const EXPECTED_ATTACHED_WINDOW_KEYS = ['id', 'index', 'name', 'active', 'panes', 'columns', 'rows'] as const;

export const EXPECTED_HOSTS_KEYS = [
  'list',
  'setShown',
  'setOrder',
  'setSort',
  'connect',
  'disconnect',
  'onState',
  'previewNew',
  'addNew',
  'parsePasted',
  'getEditable',
  'previewEdit',
  'saveEdit',
  'remove',
  'adopt',
  'lookUpHostKey',
  'trustHostKey',
  'useDefaultKey',
] as const;

export const EXPECTED_SESSIONS_KEYS = ['list', 'create', 'rename'] as const;

export const EXPECTED_SETTINGS_KEYS = ['getAppearance', 'setAppearance', 'getUpdates', 'setUpdateCheck', 'openUpdate', 'checkUpdates', 'getAttention', 'setAttention', 'getSystemMeter', 'setSystemMeter', 'getSystemUsage'] as const;

/** Every field that crosses about a tmux session. Same reasoning as the host summary below. */
export const EXPECTED_SESSION_SUMMARY_KEYS = [
  'id',
  'name',
  'windows',
  'attachedClients',
  'createdAt',
  'lastActivityAt',
  // Status words and window ids only (DESIGN §5); the screen text they are guessed from stays in main.
  'agentStatus',
  'windowStatuses',
  // The session's folder, home shortened to ~, for grouping (RTM F-27). Display only.
  'folder',
] as const;

/**
 * Every field that crosses to the renderer about a host. Written out so that adding one —
 * a username, a port, a key path — is a failing typecheck and a decision, not a side effect.
 */
export const EXPECTED_HOST_SUMMARY_KEYS = [
  'id',
  'alias',
  'address',
  'skippedMatch',
  // For the Settings page (decided 2026-12-22): how the user's own config says to reach the
  // host. A key FILE NAME, never a path or a key; a flag for ProxyCommand, never the command.
  'user',
  'port',
  'jumpHosts',
  'usesProxyCommand',
  'keyFiles',
  // Whether the user's host choice includes it (RTM F-12). A boolean, nothing about the host.
  'shown',
  'editable',
  'adoptable',
  'alsoInOwnConfig',
  // RTM F-65: provider, the user's opt-in and whether `aws` is there. No instance id or region.
  'cloud',
  'state',
  'reason',
  'failedHop',
] as const;

export const EXPECTED_HOST_STATE_EVENT_KEYS = ['id', 'state', 'reason', 'failedHop'] as const;

export const EXPECTED_WINDOW_KEYS = ['minimize', 'maximize', 'close', 'paste', 'resolveClose', 'setSessionMenu'] as const;

export const EXPECTED_APP_INFO_KEYS = [
  'name',
  'version',
  'electron',
  'chrome',
  'node',
  'platform',
  'commit',
] as const;

type Equals<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
type Expect<T extends true> = T;

export type AssertChannelUnionMatches = Expect<
  Equals<IpcChannel, (typeof EXPECTED_CHANNELS)[number]>
>;
export type AssertMainEventUnionMatches = Expect<
  Equals<MainEvent, (typeof EXPECTED_MAIN_EVENTS)[number]>
>;
export type AssertApiKeysMatch = Expect<
  Equals<keyof BelaytermApi, (typeof EXPECTED_API_KEYS)[number]>
>;
export type AssertWindowKeysMatch = Expect<
  Equals<keyof BelaytermApi['window'], (typeof EXPECTED_WINDOW_KEYS)[number]>
>;
export type AssertAppInfoKeysMatch = Expect<
  Equals<keyof AppInfo, (typeof EXPECTED_APP_INFO_KEYS)[number]>
>;
/**
 * `window.resolveClose` must take a `CloseResolution` and nothing wider. If the contract ever
 * widens it to `string`, every runtime validation downstream becomes the only thing standing
 * between a typo and a closed window with work in it.
 */
export type AssertResolveCloseTakesAResolution = Expect<
  Equals<Parameters<BelaytermApi['window']['resolveClose']>, [CloseResolution]>
>;
/** `onMenuCommand` must hand back an unsubscriber, or every React remount leaks a listener. */
export type AssertOnMenuCommandReturnsAnUnsubscriber = Expect<
  Equals<ReturnType<BelaytermApi['onMenuCommand']>, () => void>
>;

export type AssertHostEventUnionMatches = Expect<
  Equals<HostEvent, (typeof EXPECTED_HOST_EVENTS)[number]>
>;
export type AssertSettingsKeysMatch = Expect<
  Equals<keyof BelaytermApi['settings'], (typeof EXPECTED_SETTINGS_KEYS)[number]>
>;
export type AssertHostsKeysMatch = Expect<
  Equals<keyof BelaytermApi['hosts'], (typeof EXPECTED_HOSTS_KEYS)[number]>
>;
export type AssertBridgeKeysMatch = Expect<
  Equals<keyof BelaytermApi['bridge'], (typeof EXPECTED_BRIDGE_KEYS)[number]>
>;
/**
 * Nothing the page can call answers with the token: every result is the state, Connect's
 * outcome, or nothing.
 */
export type AssertBridgeNeverReturnsTheToken = Expect<
  Equals<Awaited<ReturnType<BelaytermApi['bridge'][keyof BelaytermApi['bridge']]>>, BridgeState | BridgeConnectResult | void>
>;
/** Connect's outcome holds no free text (a path, output or the token): a flag and a fixed word. */
export type AssertConnectResultHoldsNoText = Expect<
  Equals<BridgeConnectResult, { ok: true } | { ok: false; problem: 'not-found' | 'cannot-edit' | 'failed' }>
>;
export type AssertLocalKeysMatch = Expect<
  Equals<keyof BelaytermApi['local'], (typeof EXPECTED_LOCAL_KEYS)[number]>
>;
/** A local shell is asked for by size alone: what runs, and where, is main's choice. */
export type AssertLocalOpenTakesASize = Expect<
  Equals<Parameters<BelaytermApi['local']['open']>, [columns: number, rows: number]>
>;
/** A host terminal is asked for by host id and size alone: never a command, folder or address. */
export type AssertHostTerminalTakesAHostAndASize = Expect<
  Equals<Parameters<BelaytermApi['local']['openOnHost']>, [hostId: string, columns: number, rows: number]>
>;
export type AssertLocalEventChannelMatches = Expect<
  Equals<LocalEventChannel, (typeof EXPECTED_LOCAL_EVENTS)[number]>
>;
export type AssertTasksKeysMatch = Expect<
  Equals<keyof BelaytermApi['tasks'], (typeof EXPECTED_TASKS_KEYS)[number]>
>;
/** Starting takes one id: what runs is the plan main made and showed, never anything new. */
export type AssertTaskStartTakesOnlyAPlanId = Expect<Equals<Parameters<BelaytermApi['tasks']['start']>, [planId: string]>>;
export type AssertSecretsKeysMatch = Expect<Equals<keyof BelaytermApi['secrets'], (typeof EXPECTED_SECRETS_KEYS)[number]>>;
/** The page can ask main to take what was copied; it cannot supply it, and is not given it. */
export type AssertSecretTakeCarriesNothing = Expect<Equals<Parameters<BelaytermApi['secrets']['take']>, []>>;
export type AssertSecretDraftHoldsNoValue = Expect<Equals<keyof SecretDraft, 'id' | 'names' | 'length'>>;
export type AssertSecretRequestHoldsNoValue = Expect<Equals<keyof SecretRequest, 'draftId' | 'hostId' | 'folder' | 'name'>>;
/** What is kept about a task has no field for the brief. */
export type AssertTaskRecordHoldsNoBrief = Expect<
  Equals<
    keyof TaskRecord,
    'id' | 'title' | 'hostId' | 'agent' | 'folder' | 'branch' | 'sessionName' | 'sessionId' | 'sessionCreatedAt' | 'windowId' | 'startedAt'
  >
>;
export type AssertCloudKeysMatch = Expect<
  Equals<keyof BelaytermApi['cloud'], (typeof EXPECTED_CLOUD_KEYS)[number]>
>;
/** A cloud server is named by its host id alone: where it runs is main's to read from the config. */
export type AssertCloudStatusTakesAnId = Expect<Equals<Parameters<BelaytermApi['cloud']['status']>, [id: string]>>;
export type AssertCloudStartTakesAnId = Expect<Equals<Parameters<BelaytermApi['cloud']['start']>, [id: string]>>;
export type AssertCloudStopTakesAnId = Expect<Equals<Parameters<BelaytermApi['cloud']['stop']>, [id: string]>>;
export type AssertCloudInfoKeys = Expect<Equals<keyof CloudInfo, 'provider' | 'enabled' | 'cliFound'>>;
export type AssertHostSummaryKeysMatch = Expect<
  Equals<keyof HostSummary, (typeof EXPECTED_HOST_SUMMARY_KEYS)[number]>
>;
export type AssertHostStateEventKeysMatch = Expect<
  Equals<keyof HostStateEvent, (typeof EXPECTED_HOST_STATE_EVENT_KEYS)[number]>
>;
/**
 * The connection requests take ONE string — an id — and nothing else. If either ever grows a
 * second parameter or an options object, the renderer has gained a way to say where to
 * connect, which is the thing this boundary exists to prevent.
 */
export type AssertConnectTakesOnlyAnId = Expect<
  Equals<Parameters<BelaytermApi['hosts']['connect']>, [id: string]>
>;
export type AssertDisconnectTakesOnlyAnId = Expect<
  Equals<Parameters<BelaytermApi['hosts']['disconnect']>, [id: string]>
>;
/** `hosts.list` takes nothing: there is nowhere to put the path of some other file. */
export type AssertListTakesNothing = Expect<Equals<Parameters<BelaytermApi['hosts']['list']>, []>>;
export type AssertListReturnsAHostList = Expect<
  Equals<ReturnType<BelaytermApi['hosts']['list']>, Promise<HostList>>
>;
export type AssertOnStateReturnsAnUnsubscriber = Expect<
  Equals<ReturnType<BelaytermApi['hosts']['onState']>, () => void>
>;

export type AssertSessionsKeysMatch = Expect<
  Equals<keyof BelaytermApi['sessions'], (typeof EXPECTED_SESSIONS_KEYS)[number]>
>;
export type AssertSessionSummaryKeysMatch = Expect<
  Equals<keyof TmuxSessionSummary, (typeof EXPECTED_SESSION_SUMMARY_KEYS)[number]>
>;
/** A host id and nothing else: listing never takes a command, a path or a filter. */
export type AssertSessionsListTakesOnlyAHostId = Expect<
  Equals<Parameters<BelaytermApi['sessions']['list']>, [hostId: string]>
>;
/**
 * A host id and a name — the name being checked by main before it goes near tmux — and
 * (owner 2026-12-26) optionally a folder, which main checks and sends on stdin, never in the
 * command.
 */
export type AssertSessionsCreateTakesAHostIdANameAndMaybeAFolder = Expect<
  Equals<Parameters<BelaytermApi['sessions']['create']>, [hostId: string, name: string, folder?: string]>
>;
/** Rename: the host, tmux's own session id, and a name main checks as it checks create's. */
export type AssertSessionsRenameTakesAHostAnIdAndAName = Expect<
  Equals<Parameters<BelaytermApi['sessions']['rename']>, [hostId: string, sessionId: string, name: string]>
>;
export type AssertSessionsListReturnsAResult = Expect<
  Equals<ReturnType<BelaytermApi['sessions']['list']>, Promise<SessionListResult>>
>;

export type AssertAttachEventUnionMatches = Expect<
  Equals<AttachEventChannel, (typeof EXPECTED_ATTACH_EVENTS)[number]>
>;
export type AssertAttachKeysMatch = Expect<
  Equals<keyof BelaytermApi['attach'], (typeof EXPECTED_ATTACH_KEYS)[number]>
>;
export type AssertAttachedWindowKeysMatch = Expect<
  Equals<keyof AttachedWindow, (typeof EXPECTED_ATTACHED_WINDOW_KEYS)[number]>
>;
/** A host id and a session id; nothing that says where or how to connect. */
export type AssertAttachOpenTakesTwoIds = Expect<
  Equals<Parameters<BelaytermApi['attach']['open']>, [hostId: string, sessionId: string]>
>;
export type AssertAttachOpenReturnsAResult = Expect<
  Equals<ReturnType<BelaytermApi['attach']['open']>, Promise<AttachOpenResult>>
>;
/** Keystrokes name a window, never a pane: main decides which pane they reach. */
export type AssertAttachInputNamesAWindow = Expect<
  Equals<Parameters<BelaytermApi['attach']['input']>, [attachId: string, windowId: string, data: string]>
>;
export type AssertAttachKillWindowNamesAWindow = Expect<
  Equals<Parameters<BelaytermApi['attach']['killWindow']>, [attachId: string, windowId: string]>
>;
export type AssertAttachKillSessionTakesOnlyTheAttachment = Expect<
  Equals<Parameters<BelaytermApi['attach']['killSession']>, [attachId: string]>
>;
/** A rename names a window and a name: never a pane, a session or a tmux command. */
export type AssertAttachRenameWindowNamesAWindow = Expect<
  Equals<Parameters<BelaytermApi['attach']['renameWindow']>, [attachId: string, windowId: string, name: string]>
>;
export type AssertAttachOnEventReturnsAnUnsubscriber = Expect<
  Equals<ReturnType<BelaytermApi['attach']['onEvent']>, () => void>
>;
