/**
 * The renderer's only door to anything privileged.
 *
 * CLAUDE.md: the renderer has no Node, no `fs` and no `process`. Everything arrives through
 * the `window.belayterm` surface the preload installs, which is enumerated in
 * `src/shared/ipc.ts`. Nothing else in `src/renderer/**` should reach for a global —
 * if a component needs something privileged it comes through here or through props.
 *
 * Two different absences are handled here, and conflating them is how this file would get a
 * bug:
 *
 *  1. NO BRIDGE AT ALL — `vite dev` in a plain browser, or a preload that failed to load.
 *     `src/shared/ipc.ts` declares `window.belayterm` as always present, which is true of a
 *     packaged app but not of either of those, and a UI that throws then is a UI you cannot
 *     develop against.
 *  2. AN OLDER BRIDGE THAN THE CONTRACT — the types come from `src/shared/ipc.ts` at compile
 *     time, but the functions come from whatever preload is actually running. Verified
 *     2026-12-21: with the contract already carrying `onMenuCommand` and `resolveClose`,
 *     `src/main/preload.ts` still exposes only `getInfo`, `openExternal` and the three
 *     `window` methods. Calling a contract function that the running preload has not caught
 *     up with is a `TypeError` during mount, which takes the whole UI down. So every call
 *     into a newer part of the surface is feature-detected, and the renderer degrades to
 *     "that menu route does not work yet" instead of to a white window.
 */

import type {
  FolderLayout,
  FolderLayouts,
  AiKeyAnswer,
  ApprovalAnswerResult,
  ApprovalChoice,
  TaskList,
  TaskPrepareResult,
  TaskRequest,
  TaskStartResult,
  SecretPrepareResult,
  SecretRequest,
  SecretSendResult,
  SecretTakeResult,
  ApprovalReadResult,
  AiLocalModels,
  AiModel,
  AiProvider,
  AiState,
  AwayAnswer,
  AwayPrepare,
  Appearance,
  AttentionSettings,
  AttentionSwitch,
  SystemUsage,
  BridgeAgent,
  BridgeConnectResult,
  BridgeCopy,
  BridgeState,
  AttachEvent,
  AttachOpenResult,
  BelaytermApi,
  CloseResolution,
  CloudResult,
  HostChoice,
  HostList,
  HostSort,
  LocalEvent,
  LocalOpenResult,
  OpenLinkResult,
  PasteImageResult,
  HostStateEvent,
  MainEvent,
  SessionListResult,
  UpdateLink,
  SessionMenuState,
  UpdateCheckResult,
  UpdateState,
  AddHostResult,
  AdoptHostResult,
  UseDefaultKeyResult,
  EditHostResult,
  NewHost,
  NewHostKey,
  NewHostPreview,
  ParsedHostResult,
} from "../../shared/ipc";

interface MaybeBridge {
  belayterm?: BelaytermApi;
}

export function getBelaytermApi(): BelaytermApi | undefined {
  /*
   * Read it off `window`, not off `globalThis`. In the real renderer the two are the same
   * object, but they are NOT the same under a jsdom test environment, where the DOM window is
   * a separate object whose properties are copied onto the Node global. Reading `globalThis`
   * there would miss a bridge installed as `window.belayterm` — which is exactly how a test
   * would install one, and exactly what `declare global { interface Window }` in the contract
   * says it is. The guard covers environments with no DOM at all.
   */
  if (typeof window === "undefined") {
    return undefined;
  }
  return (window as unknown as MaybeBridge).belayterm;
}

/**
 * Reads a function off the bridge without trusting the compile-time type.
 *
 * Goes through `Record<string, unknown>` rather than touching the typed member, because
 * `typeof api.onMenuCommand` reads as an unbound method reference to the linter and the cast
 * says plainly that the shape is unverified at runtime.
 */
function bridgeHasFunction(target: object | undefined, key: string): boolean {
  if (target === undefined) {
    return false;
  }
  return (
    typeof (target as unknown as Record<string, unknown>)[key] === "function"
  );
}

/**
 * Subscribe to main-process menu commands, returning the unsubscriber the contract hands
 * back — or `undefined` when this build cannot deliver menu commands at all.
 *
 * `undefined` is a real answer, not an error: it means File → Close is still whatever main's
 * menu does on its own, so the caller must not assume its dialog is in that path.
 */
export function subscribeToMenuCommands(
  handler: (command: MainEvent) => void,
): (() => void) | undefined {
  const api = getBelaytermApi();
  if (api === undefined || !bridgeHasFunction(api, "onMenuCommand")) {
    return undefined;
  }
  return api.onMenuCommand(handler);
}

/**
 * Answer an in-flight `menu:closeRequest`.
 *
 * Returns whether the answer was actually delivered. The caller needs to know: main blocks
 * the window close until the renderer replies, so an answer that silently went nowhere is
 * the difference between "the user cancelled" and "the window can never be closed again".
 */
/** Edit → Paste into whatever has focus (right-click in a terminal). Nothing without a bridge. */
export function pasteClipboard(): void {
  const api = getBelaytermApi();
  if (api !== undefined && bridgeHasFunction(api.window, "paste")) {
    api.window.paste();
  }
}

/** Tells main which Session menu items apply. Nothing to do without a bridge, or an older one. */
export function setSessionMenu(state: SessionMenuState): void {
  const api = getBelaytermApi();
  if (api !== undefined && bridgeHasFunction(api.window, "setSessionMenu")) {
    api.window.setSessionMenu(state);
  }
}

export function resolveCloseRequest(resolution: CloseResolution): boolean {
  const api = getBelaytermApi();
  if (api === undefined || !bridgeHasFunction(api.window, "resolveClose")) {
    return false;
  }
  api.window.resolveClose(resolution);
  return true;
}

/** The `hosts` part of the bridge, or undefined when this build's preload predates it. */
function hostsApi(): BelaytermApi["hosts"] | undefined {
  const api = getBelaytermApi();
  if (api === undefined) {
    return undefined;
  }
  const hosts = (api as unknown as { hosts?: BelaytermApi["hosts"] }).hosts;
  return hosts !== undefined && bridgeHasFunction(hosts, "list")
    ? hosts
    : undefined;
}

/**
 * The hosts from the user's `~/.ssh/config`, or `undefined` when there is no bridge to ask.
 *
 * Takes no argument and neither does the channel behind it: which file is read is main's
 * decision, and the renderer has no way to name another one.
 */
export function listHosts(): Promise<HostList> | undefined {
  return hostsApi()?.list();
}

/** Which hosts to show (RTM F-12). Undefined without a bridge, or an older one. */
/** RTM F-12c. Undefined without a bridge, or when main refused the call. */
export function setHostOrder(ids: string[]): Promise<HostList | undefined> {
  const api = hostsApi();
  return api !== undefined && bridgeHasFunction(api, "setOrder")
    ? api.setOrder(ids).catch(() => undefined)
    : Promise.resolve(undefined);
}

export function setHostSort(sort: HostSort): Promise<HostList | undefined> {
  const api = hostsApi();
  return api !== undefined && bridgeHasFunction(api, "setSort")
    ? api.setSort(sort).catch(() => undefined)
    : Promise.resolve(undefined);
}

export function setHostsShown(
  choice: HostChoice,
): Promise<HostList> | undefined {
  const api = hostsApi();
  return api !== undefined && bridgeHasFunction(api, "setShown")
    ? api.setShown(choice)
    : undefined;
}

/**
 * Ask main to connect to a listed host. The id is the whole request — where that host is,
 * who to log in as and how to get there are read from the config in main.
 *
 * Never rejects: a refusal means the id was not one main handed out, which is a renderer bug
 * rather than something the user can act on, and the row simply stays as it was.
 */
export function connectHost(id: string): void {
  void hostsApi()
    ?.connect(id)
    .catch(() => undefined);
}

export function disconnectHost(id: string): void {
  void hostsApi()
    ?.disconnect(id)
    .catch(() => undefined);
}

/** Subscribe to connection-state changes, or `undefined` when this build cannot deliver them. */
export function subscribeToHostState(
  handler: (event: HostStateEvent) => void,
): (() => void) | undefined {
  const hosts = hostsApi();
  if (hosts === undefined || !bridgeHasFunction(hosts, "onState")) {
    return undefined;
  }
  return hosts.onState(handler);
}

/** The `sessions` part of the bridge, or undefined when this build's preload predates it. */
function sessionsApi(): BelaytermApi["sessions"] | undefined {
  const api = getBelaytermApi();
  const sessions = (
    api as unknown as { sessions?: BelaytermApi["sessions"] } | undefined
  )?.sessions;
  return sessions !== undefined && bridgeHasFunction(sessions, "list")
    ? sessions
    : undefined;
}

/**
 * The tmux sessions on a connected host, or undefined when there is no bridge to ask. A
 * rejection (the id was not one main handed out) is folded into `not-connected`: it is a
 * renderer bug, and the row should say "not listed" rather than spin forever.
 */
export function listSessions(
  hostId: string,
): Promise<SessionListResult> | undefined {
  return sessionsApi()
    ?.list(hostId)
    .catch((): SessionListResult => ({ ok: false, problem: "not-connected" }));
}

/**
 * Starts a detached session. The name must already pass the same rule main enforces
 * (`isValidSessionName`); main refusing it anyway surfaces as `tmux-failed`.
 */
export function createSession(
  hostId: string,
  name: string,
  folder?: string,
): Promise<SessionListResult> | undefined {
  const sessions = sessionsApi();
  if (sessions === undefined || !bridgeHasFunction(sessions, "create")) {
    return undefined;
  }
  // Left out, not undefined, when there is none: main counts the arguments.
  return (folder === undefined ? sessions.create(hostId, name) : sessions.create(hostId, name, folder))
    .catch((): SessionListResult => ({ ok: false, problem: "tmux-failed" }));
}

export function renameSession(
  hostId: string,
  sessionId: string,
  name: string,
): Promise<SessionListResult> | undefined {
  const sessions = sessionsApi();
  if (sessions === undefined || !bridgeHasFunction(sessions, "rename")) {
    return undefined;
  }
  return sessions
    .rename(hostId, sessionId, name)
    .catch((): SessionListResult => ({ ok: false, problem: "tmux-failed" }));
}

/** The agent bridge's controls, or undefined when this build's preload predates them. */
function agentBridgeApi(): BelaytermApi["bridge"] | undefined {
  const api = getBelaytermApi() as unknown as { bridge?: BelaytermApi["bridge"] } | undefined;
  return api?.bridge !== undefined && bridgeHasFunction(api.bridge, "get") ? api.bridge : undefined;
}

/** Null when there is no bridge to ask, or main refused. */
export function getAgentBridge(): Promise<BridgeState | null> {
  return agentBridgeApi()?.get().catch(() => null) ?? Promise.resolve(null);
}

export function setAgentBridge(enabled: boolean): Promise<BridgeState | null> {
  return agentBridgeApi()?.set(enabled).catch(() => null) ?? Promise.resolve(null);
}

/** Main puts the command or config, token included, on the clipboard. True once it has. */
export function copyAgentBridge(which: BridgeCopy): Promise<boolean> {
  return (
    agentBridgeApi()?.copy(which).then(
      () => true,
      () => false,
    ) ?? Promise.resolve(false)
  );
}

/** Connect (owner 2026-12-27): null where the bridge cannot answer. */
export function connectAgentBridge(which: BridgeAgent): Promise<BridgeConnectResult | null> {
  const api = agentBridgeApi();
  if (api === undefined || typeof api.connect !== "function") {
    return Promise.resolve(null);
  }
  return api.connect(which).catch(() => null);
}

export function renewAgentBridgeToken(): Promise<BridgeState | null> {
  return agentBridgeApi()?.newToken().catch(() => null) ?? Promise.resolve(null);
}

/** Settings → AI's controls, or undefined when this build's preload predates them. */
function aiApi(): BelaytermApi["ai"] | undefined {
  const api = getBelaytermApi() as unknown as { ai?: BelaytermApi["ai"] } | undefined;
  return api?.ai !== undefined && bridgeHasFunction(api.ai, "get") ? api.ai : undefined;
}

/** Null when there is no bridge to ask, or main refused. Never the key: main keeps it. */
export function getAi(): Promise<AiState | null> {
  return aiApi()?.get().catch(() => null) ?? Promise.resolve(null);
}

export function setAiProvider(provider: AiProvider): Promise<AiState | null> {
  return aiApi()?.setProvider(provider).catch(() => null) ?? Promise.resolve(null);
}

/** Main reads the key from the clipboard itself; nothing is passed from here. */
export function takeAiKeyFromClipboard(): Promise<AiKeyAnswer | null> {
  return aiApi()?.useClipboardKey().catch(() => null) ?? Promise.resolve(null);
}

export function removeAiKey(): Promise<AiState | null> {
  return aiApi()?.removeKey().catch(() => null) ?? Promise.resolve(null);
}

export function setAiModel(model: AiModel): Promise<AiState | null> {
  return aiApi()?.setModel(model).catch(() => null) ?? Promise.resolve(null);
}

export function findLocalAiModels(address: string): Promise<AiLocalModels> {
  const unreachable: AiLocalModels = { ok: false, problem: "unreachable" };
  return aiApi()?.findLocalModels(address).catch(() => unreachable) ?? Promise.resolve(unreachable);
}

export function setLocalAi(address: string, model: string): Promise<AiState | null> {
  return aiApi()?.setLocal(address, model).catch(() => null) ?? Promise.resolve(null);
}

export function setAiSpendLimit(usd: number): Promise<AiState | null> {
  return aiApi()?.setSpendLimit(usd).catch(() => null) ?? Promise.resolve(null);
}

/** Main reads the session and answers what it would send; nothing is sent yet. */
export function prepareAway(hostId: string, sessionId: string): Promise<AwayPrepare> {
  const failed: AwayPrepare = { ok: false, problem: "failed" };
  return aiApi()?.prepareAway(hostId, sessionId).catch(() => failed) ?? Promise.resolve(failed);
}

/** Sends exactly what `prepareAway` showed under that id, and nothing else. */
export function sendAway(previewId: string): Promise<AwayAnswer> {
  const failed: AwayAnswer = { ok: false, problem: "failed" };
  return aiApi()?.sendAway(previewId).catch(() => failed) ?? Promise.resolve(failed);
}

export function dropAway(previewId: string): void {
  void aiApi()?.dropAway(previewId).catch(() => undefined);
}

/** The `settings` part of the bridge, or undefined when this build's preload predates it. */
function settingsApi(): BelaytermApi["settings"] | undefined {
  const api = getBelaytermApi();
  const settings = (
    api as unknown as { settings?: BelaytermApi["settings"] } | undefined
  )?.settings;
  return settings !== undefined && bridgeHasFunction(settings, "getAppearance")
    ? settings
    : undefined;
}

/** The appearance main has in force, or undefined when there is no bridge to ask. */
export function getAppearance(): Promise<Appearance> | undefined {
  return settingsApi()?.getAppearance();
}

/** Resolves true once main has applied it; false if there is no bridge or main refused. */
export function setAppearance(appearance: Appearance): Promise<boolean> {
  const settings = settingsApi();
  if (settings === undefined || !bridgeHasFunction(settings, "setAppearance")) {
    return Promise.resolve(false);
  }
  return settings.setAppearance(appearance).then(
    () => true,
    () => false,
  );
}

/** What main's update check knows, or undefined when this build's preload predates it. */
export function getUpdates(): Promise<UpdateState> | undefined {
  const settings = settingsApi();
  return settings !== undefined && bridgeHasFunction(settings, "getUpdates")
    ? settings.getUpdates()
    : undefined;
}

/** Resolves true once main has it; false if there is no bridge or main refused. */
/** Needs attention's notification switches; null where the bridge cannot answer. */
export function getAttentionSettings(): Promise<AttentionSettings | null> {
  const settings = settingsApi();
  if (settings === undefined || !bridgeHasFunction(settings, "getAttention")) {
    return Promise.resolve(null);
  }
  return settings.getAttention().catch(() => null);
}

export function setAttentionSetting(which: AttentionSwitch, on: boolean): Promise<AttentionSettings | null> {
  const settings = settingsApi();
  if (settings === undefined || !bridgeHasFunction(settings, "setAttention")) {
    return Promise.resolve(null);
  }
  return settings.setAttention(which, on).catch(() => null);
}

/** Whether the meter of this computer's CPU and memory is shown; null where the bridge cannot answer. */
export function getSystemMeter(): Promise<boolean | null> {
  const settings = settingsApi();
  if (settings === undefined || !bridgeHasFunction(settings, "getSystemMeter")) {
    return Promise.resolve(null);
  }
  return settings.getSystemMeter().catch(() => null);
}

export function setSystemMeter(on: boolean): Promise<boolean | null> {
  const settings = settingsApi();
  if (settings === undefined || !bridgeHasFunction(settings, "setSystemMeter")) {
    return Promise.resolve(null);
  }
  return settings.setSystemMeter(on).catch(() => null);
}

export function getSystemUsage(): Promise<SystemUsage | null> {
  const settings = settingsApi();
  if (settings === undefined || !bridgeHasFunction(settings, "getSystemUsage")) {
    return Promise.resolve(null);
  }
  return settings.getSystemUsage().catch(() => null);
}

export function setUpdateCheck(enabled: boolean): Promise<boolean> {
  const settings = settingsApi();
  if (
    settings === undefined ||
    !bridgeHasFunction(settings, "setUpdateCheck")
  ) {
    return Promise.resolve(false);
  }
  return settings.setUpdateCheck(enabled).then(
    () => true,
    () => false,
  );
}

/** Asks main to open the newer release's notes or installer. A word, never a URL. */
export function openUpdate(which: UpdateLink): void {
  const settings = settingsApi();
  if (settings !== undefined && bridgeHasFunction(settings, "openUpdate")) {
    settings.openUpdate(which).catch(() => undefined);
  }
}

/** Asks main to check GitHub once, now. A failed answer when there is no bridge or main refused. */
export function checkUpdates(): Promise<UpdateCheckResult> {
  const settings = settingsApi();
  const failed: UpdateCheckResult = { outcome: "failed", available: null };
  if (settings === undefined || !bridgeHasFunction(settings, "checkUpdates")) {
    return Promise.resolve(failed);
  }
  return settings.checkUpdates().catch(() => failed);
}

/** The `attach` part of the bridge (phase 4), or undefined when this build's preload predates it. */
export function attachApi(): BelaytermApi["attach"] | undefined {
  const api = getBelaytermApi();
  const attach = (
    api as unknown as { attach?: BelaytermApi["attach"] } | undefined
  )?.attach;
  return attach !== undefined &&
    bridgeHasFunction(attach, "open") &&
    bridgeHasFunction(attach, "onEvent")
    ? attach
    : undefined;
}

/**
 * Opens a session in this window. A refusal (not a listed host, not a session id) is a
 * renderer bug; it is reported as the connection having gone, which is what the user can act on.
 */
export function openAttachment(
  hostId: string,
  sessionId: string,
): Promise<AttachOpenResult> | undefined {
  return attachApi()
    ?.open(hostId, sessionId)
    .catch((): AttachOpenResult => ({ ok: false, problem: "connection-lost" }));
}

/**
 * Fire-and-forget calls on an open attachment. Main refuses an id it did not hand out or a
 * window it did not report; that can only mean the attachment ended a moment ago, and the
 * `ended` event that says so is already on its way.
 */
export const attachCalls = {
  detach: (attachId: string): void =>
    void attachApi()
      ?.detach(attachId)
      .catch(() => undefined),
  input: (attachId: string, windowId: string, data: string): void =>
    void attachApi()
      ?.input(attachId, windowId, data)
      .catch(() => undefined),
  resize: (attachId: string, columns: number, rows: number): void =>
    void attachApi()
      ?.resize(attachId, columns, rows)
      .catch(() => undefined),
  fitHere: (attachId: string): void =>
    void attachApi()
      ?.fitHere(attachId)
      .catch(() => undefined),
  selectWindow: (attachId: string, windowId: string): void =>
    void attachApi()
      ?.selectWindow(attachId, windowId)
      .catch(() => undefined),
  newWindow: (attachId: string): void =>
    void attachApi()
      ?.newWindow(attachId)
      .catch(() => undefined),
  killWindow: (attachId: string, windowId: string): void =>
    void attachApi()
      ?.killWindow(attachId, windowId)
      .catch(() => undefined),
  killSession: (attachId: string): void =>
    void attachApi()
      ?.killSession(attachId)
      .catch(() => undefined),
  renameWindow: (attachId: string, windowId: string, name: string): void =>
    void attachApi()
      ?.renameWindow(attachId, windowId, name)
      .catch(() => undefined),
  setJournal: (attachId: string, on: boolean): void =>
    void attachApi()
      ?.setJournal(attachId, on)
      .catch(() => undefined),
};

/** The folder a window is in now, or null when that cannot be told. Never rejects. */
export function windowFolder(attachId: string, windowId: string): Promise<string | null> {
  const api = attachApi();
  return api === undefined || !bridgeHasFunction(api, "windowFolder")
    ? Promise.resolve(null)
    : api.windowFolder(attachId, windowId).catch(() => null);
}

/** Opens a link from the session in the user's browser, through main. Never rejects. */
export function openLink(attachId: string, url: string): Promise<OpenLinkResult> {
  const api = attachApi();
  return api === undefined || !bridgeHasFunction(api, "openLink")
    ? Promise.resolve("refused")
    : api.openLink(attachId, url).catch((): OpenLinkResult => "refused");
}

/** Saves a dropped picture's bytes on the attachment's host. Never rejects. */
export function dropImage(attachId: string, bytes: Uint8Array): Promise<PasteImageResult> {
  const api = attachApi();
  return api === undefined || !bridgeHasFunction(api, "dropImage")
    ? Promise.resolve({ ok: false, problem: "failed" })
    : api.dropImage(attachId, bytes).catch((): PasteImageResult => ({ ok: false, problem: "failed" }));
}

/** Pastes the clipboard's picture into the attachment's host. Never rejects. */
export function pasteImage(attachId: string): Promise<PasteImageResult> {
  const api = attachApi();
  return api === undefined || !bridgeHasFunction(api, "pasteImage")
    ? Promise.resolve({ ok: false, problem: "failed" })
    : api.pasteImage(attachId).catch((): PasteImageResult => ({ ok: false, problem: "failed" }));
}

export function subscribeToAttachEvents(
  handler: (event: AttachEvent) => void,
): (() => void) | undefined {
  return attachApi()?.onEvent(handler);
}

/** The Add host part of the hosts bridge, or undefined when this build's preload predates it. */
function addHostApi(): BelaytermApi["hosts"] | undefined {
  const hosts = getBelaytermApi()?.hosts;
  return hosts !== undefined &&
    bridgeHasFunction(hosts, "previewNew") &&
    bridgeHasFunction(hosts, "addNew")
    ? hosts
    : undefined;
}

export function canAddHosts(): boolean {
  return addHostApi() !== undefined;
}

/** Main's check and the exact text; null when there is no bridge or main refused the shape. */
export function previewNewHost(host: NewHost): Promise<NewHostPreview | null> {
  const hosts = addHostApi();
  return hosts === undefined
    ? Promise.resolve(null)
    : hosts.previewNew(host).catch(() => null);
}

export function addNewHost(host: NewHost): Promise<AddHostResult | null> {
  const hosts = addHostApi();
  return hosts === undefined
    ? Promise.resolve(null)
    : hosts.addNew(host).catch(() => null);
}

export function parsePastedHost(
  text: string,
): Promise<ParsedHostResult | null> {
  const hosts = addHostApi();
  return hosts === undefined || !bridgeHasFunction(hosts, "parsePasted")
    ? Promise.resolve(null)
    : hosts.parsePasted(text).catch(() => null);
}

/** Contacts the host for its key only. Null when there is nothing to ask about, or no bridge. */
export function lookUpHostKey(id: string): Promise<NewHostKey | null> {
  const hosts = getBelaytermApi()?.hosts;
  return hosts === undefined || !bridgeHasFunction(hosts, "lookUpHostKey")
    ? Promise.resolve(null)
    : hosts.lookUpHostKey(id).catch(() => null);
}

/** Main asks the user in its own dialog; resolves true once the key is recorded. */
export function trustHostKey(
  id: string,
  fingerprint: string,
): Promise<boolean> {
  const hosts = getBelaytermApi()?.hosts;
  return hosts === undefined || !bridgeHasFunction(hosts, "trustHostKey")
    ? Promise.resolve(false)
    : hosts.trustHostKey(id, fingerprint).catch(() => false);
}

/** RTM F-06a. Main asks the user in its own dialog. Null without a bridge, or when main refused. */
export function askToUseDefaultKey(id: string): Promise<UseDefaultKeyResult | null> {
  const hosts = getBelaytermApi()?.hosts;
  return hosts === undefined || !bridgeHasFunction(hosts, "useDefaultKey")
    ? Promise.resolve(null)
    : hosts.useDefaultKey(id).catch(() => null);
}

// RTM F-12b: edit or remove a host belayterm added. Null: no bridge, or main refused the call.
export function getEditableHost(id: string): Promise<NewHost | null> {
  const hosts = addHostApi();
  return hosts === undefined || !bridgeHasFunction(hosts, "getEditable")
    ? Promise.resolve(null)
    : hosts.getEditable(id).catch(() => null);
}

export function previewEditHost(
  id: string,
  host: NewHost,
): Promise<NewHostPreview | null> {
  const hosts = addHostApi();
  return hosts === undefined || !bridgeHasFunction(hosts, "previewEdit")
    ? Promise.resolve(null)
    : hosts.previewEdit(id, host).catch(() => null);
}

export function saveEditedHost(
  id: string,
  host: NewHost,
): Promise<EditHostResult | null> {
  const hosts = addHostApi();
  return hosts === undefined || !bridgeHasFunction(hosts, "saveEdit")
    ? Promise.resolve(null)
    : hosts.saveEdit(id, host).catch(() => null);
}

/** "Make editable": null without a bridge, or when main refused the call. */
export function adoptHost(id: string): Promise<AdoptHostResult | null> {
  const hosts = addHostApi();
  return hosts === undefined || !bridgeHasFunction(hosts, "adopt")
    ? Promise.resolve(null)
    : hosts.adopt(id).catch(() => null);
}

export function removeHost(id: string): Promise<EditHostResult | null> {
  const hosts = addHostApi();
  return hosts === undefined || !bridgeHasFunction(hosts, "remove")
    ? Promise.resolve(null)
    : hosts.remove(id).catch(() => null);
}

// RTM F-65: start and stop a host's cloud server. Each takes a listed host id only.
function cloudApi(): BelaytermApi["cloud"] | undefined {
  const cloud = (getBelaytermApi() as unknown as { cloud?: BelaytermApi["cloud"] } | undefined)?.cloud;
  return cloud !== undefined && bridgeHasFunction(cloud, "status") ? cloud : undefined;
}

/** Undefined without a bridge, or when main refused the call. */
export function setCloudEnabled(id: string, enabled: boolean): Promise<HostList | undefined> {
  const cloud = cloudApi();
  return cloud === undefined ? Promise.resolve(undefined) : cloud.setEnabled(id, enabled).catch(() => undefined);
}

const NO_CLOUD: CloudResult = { ok: false, problem: "not-enabled" };

export function cloudStatus(id: string): Promise<CloudResult> {
  return cloudApi()?.status(id).catch(() => NO_CLOUD) ?? Promise.resolve(NO_CLOUD);
}

export function cloudStart(id: string): Promise<CloudResult> {
  return cloudApi()?.start(id).catch(() => NO_CLOUD) ?? Promise.resolve(NO_CLOUD);
}

/** Main asks the user first; `cancelled` when they said no. */
export function cloudStop(id: string): Promise<CloudResult> {
  return cloudApi()?.stop(id).catch(() => NO_CLOUD) ?? Promise.resolve(NO_CLOUD);
}

/** The terminal panel's part of the bridge, or undefined when this build's preload predates it. */
function localApi(): BelaytermApi["local"] | undefined {
  const local = (getBelaytermApi() as unknown as { local?: BelaytermApi["local"] } | undefined)?.local;
  return local !== undefined && bridgeHasFunction(local, "open") && bridgeHasFunction(local, "onEvent") ? local : undefined;
}

/** Starts a shell on this computer for the terminal panel. Never rejects. */
export function localOpen(columns: number, rows: number): Promise<LocalOpenResult> {
  const local = localApi();
  return local === undefined
    ? Promise.resolve({ ok: false, problem: "unavailable" })
    : local.open(columns, rows).catch((): LocalOpenResult => ({ ok: false, problem: "failed" }));
}

/** Owner 2026-12-27: a shell on a connected host, over its connection. Never rejects. */
export function localOpenOnHost(hostId: string, columns: number, rows: number): Promise<LocalOpenResult> {
  const local = localApi();
  return local === undefined || !bridgeHasFunction(local, "openOnHost")
    ? Promise.resolve({ ok: false, problem: "unavailable" })
    : local.openOnHost(hostId, columns, rows).catch((): LocalOpenResult => ({ ok: false, problem: "connection-lost" }));
}

/** Typing, a new size and closing. A shell that ended meanwhile is no error worth showing. */
export function localInput(termId: string, data: string): void {
  void localApi()?.input(termId, data).catch(() => undefined);
}

export function localResize(termId: string, columns: number, rows: number): void {
  void localApi()?.resize(termId, columns, rows).catch(() => undefined);
}

export function localClose(termId: string): void {
  void localApi()?.close(termId).catch(() => undefined);
}

export function onLocalEvent(handler: (event: LocalEvent) => void): () => void {
  return localApi()?.onEvent(handler) ?? (() => undefined);
}

/**
 * Approval cards (RTM F-71). Ids and a choice only; main reads the screen and picks the key.
 * An older preload without them reads as "no card", so the panel falls back to Open.
 */
function approvalsApi(): BelaytermApi["approvals"] | undefined {
  const api = getBelaytermApi();
  const approvals = (api as unknown as { approvals?: BelaytermApi["approvals"] } | undefined)?.approvals;
  return approvals !== undefined && bridgeHasFunction(approvals, "read") && bridgeHasFunction(approvals, "answer")
    ? approvals
    : undefined;
}

export function readApproval(hostId: string, windowId: string): Promise<ApprovalReadResult> {
  const approvals = approvalsApi();
  if (approvals === undefined) {
    return Promise.resolve({ ok: true, prompt: null });
  }
  return approvals.read(hostId, windowId).catch(() => ({ ok: false, problem: "failed" }) as const);
}

export function answerApproval(
  hostId: string,
  windowId: string,
  fingerprint: string,
  choice: ApprovalChoice,
): Promise<ApprovalAnswerResult> {
  const approvals = approvalsApi();
  if (approvals === undefined) {
    return Promise.resolve({ ok: false, problem: "failed" });
  }
  return approvals.answer(hostId, windowId, fingerprint, choice).catch(() => ({ ok: false, problem: "failed" }) as const);
}

/** Folders on a connected host that match what was typed; null when that cannot be told. Never rejects. */
export function findFolders(hostId: string, text: string): Promise<string[] | null> {
  const folders = foldersApi();
  return folders === undefined || !bridgeHasFunction(folders, "find")
    ? Promise.resolve(null)
    : folders.find(hostId, text).catch(() => null);
}

/**
 * Folder groups (RTM F-27c, F-27d), kept by main on this computer. Without the bridge (a
 * browser, an older preload) there are none and a change is simply not remembered.
 */
function foldersApi(): BelaytermApi["folders"] | undefined {
  const api = getBelaytermApi();
  const folders = (api as unknown as { folders?: BelaytermApi["folders"] } | undefined)?.folders;
  return folders !== undefined && bridgeHasFunction(folders, "get") && bridgeHasFunction(folders, "set")
    ? folders
    : undefined;
}

export function getFolderLayouts(): Promise<FolderLayouts> {
  const folders = foldersApi();
  if (folders === undefined) {
    return Promise.resolve({});
  }
  return folders.get().catch(() => ({}));
}

/** Resolves false when main did not take it, so the sidebar can say it was not kept. */
export function setFolderLayout(hostId: string, layout: FolderLayout): Promise<boolean> {
  const folders = foldersApi();
  if (folders === undefined) {
    return Promise.resolve(false);
  }
  return folders.set(hostId, layout).then(
    () => true,
    () => false,
  );
}

/**
 * Agent tasks (RTM F-70). An older preload without them reads as no tasks, and none can be
 * started. A failure while starting is reported as one: the panel says what to look at.
 */
function tasksApi(): BelaytermApi["tasks"] | undefined {
  const api = getBelaytermApi();
  const tasks = (api as unknown as { tasks?: BelaytermApi["tasks"] } | undefined)?.tasks;
  return tasks !== undefined && (["get", "prepare", "start", "forget"] as const).every((key) => bridgeHasFunction(tasks, key))
    ? tasks
    : undefined;
}

const NO_TASKS: TaskList = { tasks: [], last: null };

export function getTasks(): Promise<TaskList> {
  return tasksApi()?.get().catch(() => NO_TASKS) ?? Promise.resolve(NO_TASKS);
}

export function prepareTask(request: TaskRequest): Promise<TaskPrepareResult> {
  const failed = { ok: false, problem: "failed" } as const;
  return tasksApi()?.prepare(request).catch(() => failed) ?? Promise.resolve(failed);
}

export function startTask(planId: string): Promise<TaskStartResult> {
  const failed = { ok: false, problem: "failed" } as const;
  return tasksApi()?.start(planId).catch(() => failed) ?? Promise.resolve(failed);
}

/** Null when it could not be done: the list on screen stays as it is. */
export function forgetTask(taskId: string): Promise<TaskList | null> {
  return tasksApi()?.forget(taskId).catch(() => null) ?? Promise.resolve(null);
}

/** Send a secret (RTM F-92). An older preload without it offers no button (canSendSecrets). */
function secretsApi(): BelaytermApi["secrets"] | undefined {
  const api = getBelaytermApi();
  const secrets = (api as unknown as { secrets?: BelaytermApi["secrets"] } | undefined)?.secrets;
  return secrets !== undefined && (["take", "prepare", "send", "drop"] as const).every((key) => bridgeHasFunction(secrets, key))
    ? secrets
    : undefined;
}

export function canSendSecrets(): boolean {
  return secretsApi() !== undefined;
}

export function takeSecret(): Promise<SecretTakeResult> {
  const empty = { ok: false, problem: "empty" } as const;
  return secretsApi()?.take().catch(() => empty) ?? Promise.resolve(empty);
}

export function prepareSecret(request: SecretRequest): Promise<SecretPrepareResult> {
  const failed = { ok: false, problem: "failed" } as const;
  return secretsApi()?.prepare(request).catch(() => failed) ?? Promise.resolve(failed);
}

export function sendSecret(planId: string, replace: boolean): Promise<SecretSendResult> {
  const failed = { ok: false, problem: "failed" } as const;
  return secretsApi()?.send(planId, replace).catch(() => failed) ?? Promise.resolve(failed);
}

export function dropSecret(): void {
  void secretsApi()?.drop().catch(() => undefined);
}
