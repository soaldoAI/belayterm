/**
 * The only thing the renderer can see that main wrote.
 *
 * Exposes exactly `BelaytermApi` from `src/shared/ipc.ts` on `window.belayterm` and nothing
 * else. No `require`, no `process`, no `fs`, no `ipcRenderer` itself — a renderer compromise
 * should yield a view of the UI, not a handle on the host (DESIGN.md §3).
 *
 * Adding anything to this file is a change to the security boundary. The IPC contract calls
 * the surface "deliberately small. Growing it is a design decision, not an implementation
 * detail." Treat an edit here the same way.
 */

/*
 * Types come in through `import(...)` type queries rather than a top-level `import type`,
 * and the eslint exception below exists for the same reason. This looks odd and is
 * load-bearing.
 *
 * A file with any top-level import or export is a module in TypeScript's eyes, and when every
 * import is type-only and gets elided, `tsc` emits a bare `export {}` to keep it one. That
 * single line is a syntax error in the classic script a sandboxed preload is (see the next
 * note), so the preload would fail to load for a reason nothing in the source would explain.
 * An `import(...)` type query is erased leaving no such residue. Verified by reading the
 * emitted `dist/main/main/preload.js`.
 */
/* eslint-disable @typescript-eslint/consistent-type-imports -- see the note above */
type AppInfo = import('../shared/ipc.js').AppInfo;
type AttachEvent = import('../shared/ipc.js').AttachEvent;
type AttachEventChannel = import('../shared/ipc.js').AttachEventChannel;
type AttachOpenResult = import('../shared/ipc.js').AttachOpenResult;
type Appearance = import('../shared/ipc.js').Appearance;
type BelaytermApi = import('../shared/ipc.js').BelaytermApi;
type AiKeyAnswer = import('../shared/ipc.js').AiKeyAnswer;
type AwayAnswer = import('../shared/ipc.js').AwayAnswer;
type AwayPrepare = import('../shared/ipc.js').AwayPrepare;
type AiLocalModels = import('../shared/ipc.js').AiLocalModels;
type AiModel = import('../shared/ipc.js').AiModel;
type AiProvider = import('../shared/ipc.js').AiProvider;
type AiState = import('../shared/ipc.js').AiState;
type BridgeCopy = import('../shared/ipc.js').BridgeCopy;
type BridgeAgent = import('../shared/ipc.js').BridgeAgent;
type BridgeConnectResult = import('../shared/ipc.js').BridgeConnectResult;
type AttentionSettings = import('../shared/ipc.js').AttentionSettings;
type AttentionSwitch = import('../shared/ipc.js').AttentionSwitch;
type SystemUsage = import('../shared/ipc.js').SystemUsage;
type BridgeState = import('../shared/ipc.js').BridgeState;
type CloseResolution = import('../shared/ipc.js').CloseResolution;
type CloudResult = import('../shared/ipc.js').CloudResult;
type HostEvent = import('../shared/ipc.js').HostEvent;
type HostList = import('../shared/ipc.js').HostList;
type HostSort = import('../shared/ipc.js').HostSort;
type HostStateEvent = import('../shared/ipc.js').HostStateEvent;
type PasteImageResult = import('../shared/ipc.js').PasteImageResult;
type OpenLinkResult = import('../shared/ipc.js').OpenLinkResult;
type TaskList = import('../shared/ipc.js').TaskList;
type TaskPrepareResult = import('../shared/ipc.js').TaskPrepareResult;
type TaskRequest = import('../shared/ipc.js').TaskRequest;
type TaskStartResult = import('../shared/ipc.js').TaskStartResult;
type SecretTakeResult = import('../shared/ipc.js').SecretTakeResult;
type SecretRequest = import('../shared/ipc.js').SecretRequest;
type SecretPrepareResult = import('../shared/ipc.js').SecretPrepareResult;
type SecretSendResult = import('../shared/ipc.js').SecretSendResult;
type ApprovalReadResult = import('../shared/ipc.js').ApprovalReadResult;
type ApprovalAnswerResult = import('../shared/ipc.js').ApprovalAnswerResult;
type ApprovalChoice = import('../shared/ipc.js').ApprovalChoice;
type LocalEvent = import('../shared/ipc.js').LocalEvent;
type LocalEventChannel = import('../shared/ipc.js').LocalEventChannel;
type LocalOpenResult = import('../shared/ipc.js').LocalOpenResult;
type IpcChannel = import('../shared/ipc.js').IpcChannel;
type MainEvent = import('../shared/ipc.js').MainEvent;
type SessionListResult = import('../shared/ipc.js').SessionListResult;
type UpdateLink = import('../shared/ipc.js').UpdateLink;
type NewHost = import('../shared/ipc.js').NewHost;
type NewHostKey = import('../shared/ipc.js').NewHostKey;
type NewHostPreview = import('../shared/ipc.js').NewHostPreview;
type AddHostResult = import('../shared/ipc.js').AddHostResult;
type ParsedHostResult = import('../shared/ipc.js').ParsedHostResult;
type AdoptHostResult = import('../shared/ipc.js').AdoptHostResult;
type UseDefaultKeyResult = import('../shared/ipc.js').UseDefaultKeyResult;
type EditHostResult = import('../shared/ipc.js').EditHostResult;
type UpdateState = import('../shared/ipc.js').UpdateState;
type UpdateCheckResult = import('../shared/ipc.js').UpdateCheckResult;
type SessionMenuState = import('../shared/ipc.js').SessionMenuState;
type HostChoice = import('../shared/ipc.js').HostChoice;
type FolderLayout = import('../shared/ipc.js').FolderLayout;
type FolderLayouts = import('../shared/ipc.js').FolderLayouts;

/*
 * Why `require` and not `import`:
 *
 * Verified on Electron 33.4.11 (2026-12-21) in this repo's own `node_modules`. With
 * `sandbox: true` — which CLAUDE.md security rule 3 makes non-negotiable — a preload
 * containing an ESM `import` fails to load with
 *   "SyntaxError: Cannot use import statement outside a module"
 * and the renderer then gets no bridge at all, silently, with only a console line to say so.
 * This holds even though package.json sets `"type": "module"`: Electron treats a `.js`
 * preload as a classic script and only an `.mjs` preload as ESM, and an ESM preload in turn
 * requires the sandbox to be off. A sandboxed preload is evaluated with a restricted
 * `require` that serves `electron`, `events`, `timers` and `url` — so that is what we use.
 *
 * Do not "modernise" this to an import. The failure mode is a working app with a dead bridge.
 */
// eslint-disable-next-line @typescript-eslint/no-require-imports -- see the note above
const { contextBridge, ipcRenderer } = require('electron') as Pick<
  typeof import('electron'),
  'contextBridge' | 'ipcRenderer'
>;

/*
 * The contract's `IPC_CHANNELS` array cannot be imported here either: it is a runtime value,
 * and a value import would turn this file into an ES module, which the paragraph above rules
 * out. The channel *type* is imported instead — it is erased at compile time — so every
 * channel name below is still checked against the contract and a typo is a build error.
 */
const invoke = (channel: IpcChannel, ...args: readonly unknown[]): Promise<unknown> =>
  ipcRenderer.invoke(channel, ...args);

const send = (channel: IpcChannel, ...args: readonly unknown[]): void => {
  ipcRenderer.send(channel, ...args);
};

/*
 * `MAIN_EVENTS` is a runtime value, so it cannot be imported here for the same reason
 * `IPC_CHANNELS` cannot: a value import would make this file a module, and a sandboxed
 * preload is a classic script. The list is therefore written out — and then proved complete
 * against the contract at compile time, so it cannot drift. `satisfies` rejects a name that
 * is not a MainEvent; the `Exclude` below rejects a MainEvent that is missing from the list.
 */
const MENU_COMMANDS = [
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
] as const satisfies readonly MainEvent[];

type Assert<T extends true> = T;
/** `[T] extends [never]` rather than `T extends never`, which distributes and is always `never`. */
type IsNever<T> = [T] extends [never] ? true : false;
/** Build fails if a command in MAIN_EVENTS is not subscribed to above. */
type _EveryMainEventIsSubscribed = Assert<
  IsNever<Exclude<MainEvent, (typeof MENU_COMMANDS)[number]>>
>;

/*
 * The data-carrying push channels, written out for the same reason and guarded the same way.
 * There is one. A second would have to be added here AND subscribed to below, or the build
 * fails.
 */
const HOST_STATE = 'hosts:state' satisfies HostEvent;
/** Build fails if HOST_EVENTS grows a channel this file does not subscribe to. */
type _EveryHostEventIsSubscribed = Assert<IsNever<Exclude<HostEvent, typeof HOST_STATE>>>;

const ATTACH_EVENT = 'attach:event' satisfies AttachEventChannel;
/** Build fails if ATTACH_EVENTS grows a channel this file does not subscribe to. */
type _EveryAttachEventIsSubscribed = Assert<IsNever<Exclude<AttachEventChannel, typeof ATTACH_EVENT>>>;

const LOCAL_EVENT = 'local:event' satisfies LocalEventChannel;
/** Build fails if LOCAL_EVENTS grows a channel this file does not subscribe to. */
type _EveryLocalEventIsSubscribed = Assert<IsNever<Exclude<LocalEventChannel, typeof LOCAL_EVENT>>>;

/*
 * The casts on the `invoke` results are the one unavoidable assertion in this file: IPC
 * replies arrive structured-cloned and therefore untyped. They are safe because the matching
 * handlers in `src/main/ipc/handlers.ts` have declared return types and nothing else can
 * answer these channels. The renderer is still expected to treat the values as data, not as
 * instructions.
 */
const api: BelaytermApi = {
  getInfo: () => invoke('app:getInfo') as Promise<AppInfo>,
  window: {
    minimize: () => {
      send('window:minimize');
    },
    maximize: () => {
      send('window:maximize');
    },
    close: () => {
      send('window:close');
    },
    paste: () => {
      send('window:paste');
    },
    resolveClose: (resolution: CloseResolution) => {
      /*
       * Fire-and-forget by contract (`void`), but sent on an invoke channel so main can
       * refuse an invalid resolution with a real error instead of ignoring it. The rejection
       * is caught because the contract gives the renderer nothing to do with it and an
       * unhandled rejection would be noise; main logs the refusal on its own side, which is
       * where an auditor looks.
       */
      void invoke('window:resolveClose', resolution).catch(() => undefined);
    },
    setSessionMenu: (state: SessionMenuState) => {
      void invoke('window:setSessionMenu', state).catch(() => undefined);
    },
  },
  hosts: {
    list: () => invoke('hosts:list') as Promise<HostList>,
    setShown: (choice: HostChoice) => invoke('hosts:setShown', choice) as Promise<HostList>,
    setOrder: (ids: string[]) => invoke('hosts:setOrder', ids) as Promise<HostList>,
    setSort: (sort: HostSort) => invoke('hosts:setSort', sort) as Promise<HostList>,
    /*
     * An id and nothing else. The renderer has no way to say WHERE to connect — no address,
     * port, user or command crosses this bridge in either function.
     */
    connect: (id: string) => invoke('hosts:connect', id) as Promise<void>,
    disconnect: (id: string) => invoke('hosts:disconnect', id) as Promise<void>,
    onState: (handler: (event: HostStateEvent) => void) => {
      // The IpcRendererEvent is dropped here, as in onMenuCommand: only the payload goes on.
      const listener = (_event: unknown, payload: HostStateEvent): void => {
        handler(payload);
      };
      ipcRenderer.on(HOST_STATE, listener);
      return () => {
        ipcRenderer.removeListener(HOST_STATE, listener);
      };
    },
    // Fields, never config text; main checks each and builds the block from fixed templates.
    previewNew: (host: NewHost) => invoke('hosts:previewNew', host) as Promise<NewHostPreview>,
    addNew: (host: NewHost) => invoke('hosts:addNew', host) as Promise<AddHostResult>,
    parsePasted: (text: string) => invoke('hosts:parsePasted', text) as Promise<ParsedHostResult>,
    getEditable: (id: string) => invoke('hosts:getEditable', id) as Promise<NewHost | null>,
    previewEdit: (id: string, host: NewHost) => invoke('hosts:previewEdit', id, host) as Promise<NewHostPreview>,
    saveEdit: (id: string, host: NewHost) => invoke('hosts:saveEdit', id, host) as Promise<EditHostResult>,
    remove: (id: string) => invoke('hosts:remove', id) as Promise<EditHostResult>,
    adopt: (id: string) => invoke('hosts:adopt', id) as Promise<AdoptHostResult>,
    lookUpHostKey: (id: string) => invoke('hosts:lookUpHostKey', id) as Promise<NewHostKey | null>,
    // The fingerprint the user was shown goes back, so main records only that key.
    trustHostKey: (id: string, fingerprint: string) =>
      invoke('hosts:trustHostKey', id, fingerprint) as Promise<boolean>,
    useDefaultKey: (id: string) => invoke('hosts:useDefaultKey', id) as Promise<UseDefaultKeyResult>,
  },
  // RTM F-65. A host id (and a boolean); which instance is main's to work out.
  cloud: {
    setEnabled: (id: string, enabled: boolean) => invoke('cloud:setEnabled', id, enabled) as Promise<HostList>,
    status: (id: string) => invoke('cloud:status', id) as Promise<CloudResult>,
    start: (id: string) => invoke('cloud:start', id) as Promise<CloudResult>,
    stop: (id: string) => invoke('cloud:stop', id) as Promise<CloudResult>,
  },
  sessions: {
    // A host id, and for `create` a name that main checks again. No command crosses here.
    list: (hostId: string) => invoke('sessions:list', hostId) as Promise<SessionListResult>,
    create: (hostId: string, name: string, folder?: string) =>
      (folder === undefined ? invoke('sessions:create', hostId, name) : invoke('sessions:create', hostId, name, folder)) as Promise<SessionListResult>,
    rename: (hostId: string, sessionId: string, name: string) =>
      invoke('sessions:rename', hostId, sessionId, name) as Promise<SessionListResult>,
  },
  settings: {
    getAppearance: () => invoke('settings:getAppearance') as Promise<Appearance>,
    // One word; main checks it is one of the three before it touches anything.
    setAppearance: (appearance: Appearance) => invoke('settings:setAppearance', appearance) as Promise<void>,
    getUpdates: () => invoke('settings:getUpdates') as Promise<UpdateState>,
    setUpdateCheck: (enabled: boolean) => invoke('settings:setUpdateCheck', enabled) as Promise<void>,
    // A word, never a URL: main builds the github.com link itself.
    openUpdate: (which: UpdateLink) => invoke('settings:openUpdate', which) as Promise<void>,
    checkUpdates: () => invoke('settings:checkUpdates') as Promise<UpdateCheckResult>,
    getAttention: () => invoke('settings:getAttention') as Promise<AttentionSettings>,
    setAttention: (which: AttentionSwitch, on: boolean) => invoke('settings:setAttention', which, on) as Promise<AttentionSettings>,
    getSystemMeter: () => invoke('settings:getSystemMeter') as Promise<boolean>,
    setSystemMeter: (on: boolean) => invoke('settings:setSystemMeter', on) as Promise<boolean>,
    getSystemUsage: () => invoke('settings:getSystemUsage') as Promise<SystemUsage | null>,
  },
  bridge: {
    get: () => invoke('bridge:get') as Promise<BridgeState>,
    set: (enabled: boolean) => invoke('bridge:set', enabled) as Promise<BridgeState>,
    // A word: main builds what is copied, token and all, and the token never comes back here.
    copy: (which: BridgeCopy) => invoke('bridge:copy', which) as Promise<void>,
    newToken: () => invoke('bridge:newToken') as Promise<BridgeState>,
    connect: (which: BridgeAgent) => invoke('bridge:connect', which) as Promise<BridgeConnectResult>,
  },
  ai: {
    get: () => invoke('ai:get') as Promise<AiState>,
    setProvider: (provider: AiProvider) => invoke('ai:setProvider', provider) as Promise<AiState>,
    // No argument, on purpose: main reads the key from the clipboard, so it never passes here.
    useClipboardKey: () => invoke('ai:useClipboardKey') as Promise<AiKeyAnswer>,
    removeKey: () => invoke('ai:removeKey') as Promise<AiState>,
    setModel: (model: AiModel) => invoke('ai:setModel', model) as Promise<AiState>,
    findLocalModels: (address: string) => invoke('ai:findLocalModels', address) as Promise<AiLocalModels>,
    setLocal: (address: string, model: string) => invoke('ai:setLocal', address, model) as Promise<AiState>,
    setSpendLimit: (usd: number) => invoke('ai:setSpendLimit', usd) as Promise<AiState>,
    // Ids only. Main reads the windows itself, and sends only what it showed under that id.
    prepareAway: (hostId: string, sessionId: string) => invoke('ai:prepareAway', hostId, sessionId) as Promise<AwayPrepare>,
    sendAway: (previewId: string) => invoke('ai:sendAway', previewId) as Promise<AwayAnswer>,
    dropAway: (previewId: string) => invoke('ai:dropAway', previewId) as Promise<void>,
  },
  attach: {
    // Ids and text only. Main decides which pane keystrokes reach and writes every tmux line.
    open: (hostId: string, sessionId: string) => invoke('attach:open', hostId, sessionId) as Promise<AttachOpenResult>,
    detach: (attachId: string) => invoke('attach:detach', attachId) as Promise<void>,
    input: (attachId: string, windowId: string, data: string) =>
      invoke('attach:input', attachId, windowId, data) as Promise<void>,
    resize: (attachId: string, columns: number, rows: number) =>
      invoke('attach:resize', attachId, columns, rows) as Promise<void>,
    fitHere: (attachId: string) => invoke('attach:fitHere', attachId) as Promise<void>,
    selectWindow: (attachId: string, windowId: string) =>
      invoke('attach:selectWindow', attachId, windowId) as Promise<void>,
    newWindow: (attachId: string) => invoke('attach:newWindow', attachId) as Promise<void>,
    killWindow: (attachId: string, windowId: string) =>
      invoke('attach:killWindow', attachId, windowId) as Promise<void>,
    killSession: (attachId: string) => invoke('attach:killSession', attachId) as Promise<void>,
    renameWindow: (attachId: string, windowId: string, name: string) =>
      invoke('attach:renameWindow', attachId, windowId, name) as Promise<void>,
    setJournal: (attachId: string, on: boolean) => invoke('attach:setJournal', attachId, on) as Promise<void>,
    windowFolder: (attachId: string, windowId: string) => invoke('attach:windowFolder', attachId, windowId) as Promise<string | null>,
    pasteImage: (attachId: string) => invoke('attach:pasteImage', attachId) as Promise<PasteImageResult>,
    dropImage: (attachId: string, bytes: Uint8Array) => invoke('attach:dropImage', attachId, bytes) as Promise<PasteImageResult>,
    openLink: (attachId: string, url: string) => invoke('attach:openLink', attachId, url) as Promise<OpenLinkResult>,
    onEvent: (handler: (event: AttachEvent) => void) => {
      const listener = (_event: unknown, payload: AttachEvent): void => {
        handler(payload);
      };
      ipcRenderer.on(ATTACH_EVENT, listener);
      return () => {
        ipcRenderer.removeListener(ATTACH_EVENT, listener);
      };
    },
  },
  // Ids and a choice only: main reads the screen and picks the key (agents/approvals.ts).
  approvals: {
    read: (hostId: string, windowId: string) => invoke('approvals:read', hostId, windowId) as Promise<ApprovalReadResult>,
    answer: (hostId: string, windowId: string, fingerprint: string, choice: ApprovalChoice) =>
      invoke('approvals:answer', hostId, windowId, fingerprint, choice) as Promise<ApprovalAnswerResult>,
  },
  // A host id and the layout only; main checks both and keeps them on this computer.
  folders: {
    get: () => invoke('folders:get') as Promise<FolderLayouts>,
    set: (hostId: string, layout: FolderLayout) => invoke('folders:set', hostId, layout) as Promise<void>,
    find: (hostId: string, text: string) => invoke('folders:find', hostId, text) as Promise<string[] | null>,
  },
  // `start` carries a plan's id and nothing else: main holds what will run (agents/tasks.ts).
  tasks: {
    get: () => invoke('tasks:get') as Promise<TaskList>,
    prepare: (request: TaskRequest) => invoke('tasks:prepare', request) as Promise<TaskPrepareResult>,
    start: (planId: string) => invoke('tasks:start', planId) as Promise<TaskStartResult>,
    forget: (taskId: string) => invoke('tasks:forget', taskId) as Promise<TaskList>,
  },
  // Names, a folder and ids. The value stays in main, which reads it off the clipboard itself.
  secrets: {
    take: () => invoke('secrets:take') as Promise<SecretTakeResult>,
    prepare: (request: SecretRequest) => invoke('secrets:prepare', request) as Promise<SecretPrepareResult>,
    send: (planId: string, replace: boolean) => invoke('secrets:send', planId, replace) as Promise<SecretSendResult>,
    drop: () => invoke('secrets:drop') as Promise<void>,
  },
  local: {
    open: (columns: number, rows: number) => invoke('local:open', columns, rows) as Promise<LocalOpenResult>,
    openOnHost: (hostId: string, columns: number, rows: number) =>
      invoke('local:openOnHost', hostId, columns, rows) as Promise<LocalOpenResult>,
    input: (termId: string, data: string) => invoke('local:input', termId, data) as Promise<void>,
    resize: (termId: string, columns: number, rows: number) =>
      invoke('local:resize', termId, columns, rows) as Promise<void>,
    close: (termId: string) => invoke('local:close', termId) as Promise<void>,
    onEvent: (handler: (event: LocalEvent) => void) => {
      const listener = (_event: unknown, payload: LocalEvent): void => {
        handler(payload);
      };
      ipcRenderer.on(LOCAL_EVENT, listener);
      return () => {
        ipcRenderer.removeListener(LOCAL_EVENT, listener);
      };
    },
  },
  onMenuCommand: (handler: (command: MainEvent) => void) => {
    /*
     * One listener per command channel. Each listener closes over its own command name and
     * takes NO parameters, so the IpcRendererEvent is dropped at the boundary: the renderer
     * is handed a plain string and never a handle on `sender`, `ports`, `senderFrame` or
     * anything else Electron hangs off an event object.
     */
    const subscriptions = MENU_COMMANDS.map((command) => {
      const listener = (): void => {
        handler(command);
      };
      ipcRenderer.on(command, listener);
      return { command, listener };
    });

    // A real unsubscribe, not a no-op: a React effect that remounts must not leave the
    // previous handler attached and fire twice.
    return () => {
      for (const { command, listener } of subscriptions) {
        ipcRenderer.removeListener(command, listener);
      }
    };
  },
};

// `exposeInMainWorld` copies functions across the context bridge as proxies; the renderer
// receives no reference to `ipcRenderer`, to this module's scope, or to anything else here.
contextBridge.exposeInMainWorld('belayterm', api);
