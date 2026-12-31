/**
 * Every privileged operation the renderer can ask for, and nothing else.
 *
 * The README points auditors here, so this file is written to be read: one handler per channel
 * in `IPC_CHANNELS`, each validating its own input before it does anything. CLAUDE.md security
 * rule 3 — "All privileged work happens in the main process behind a narrow,
 * explicitly-enumerated IPC surface. Every IPC handler validates its input."
 *
 * How unknown channels are rejected, in three layers:
 *   1. The preload exposes named functions, not a generic `invoke(channel, …)`, so a renderer
 *      using the supported API cannot name a channel at all.
 *   2. `ipcMain.handle` only answers channels that were registered; an `invoke` on anything
 *      else rejects with "No handler registered for '<channel>'". Registration is driven by
 *      `IPC_CHANNELS` below, so the registered set *is* the contract.
 *   3. The two type assertions at the bottom of this file fail the build if a channel in the
 *      contract has no handler, or if a handler is written for a channel that is not in the
 *      contract.
 */
import { BrowserWindow, ipcMain, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import {
  APPEARANCES,
  IPC_CHANNELS,
  UPDATE_LINKS,
  type AppInfo,
  type Appearance,
  type CloseResolution,
  type CloudResult,
  type HostList,
  type AttachOpenResult,
  type ApprovalAnswerResult,
  type ApprovalReadResult,
  type IpcChannel,
  type SessionListResult,
  type AddHostResult,
  type AdoptHostResult,
  type UseDefaultKeyResult,
  type EditHostResult,
  type NewHost,
  type NewHostKey,
  type NewHostPreview,
  type ParsedHostResult,
  type UpdateLink,
  BRIDGE_AGENTS,
  BRIDGE_COPIES,
  ATTENTION_SWITCHES,
  type AttentionSettings,
  type AttentionSwitch,
  type SystemUsage,
  type BridgeAgent,
  type BridgeConnectResult,
  type BridgeCopy,
  AI_MODELS,
  AI_PROVIDERS,
  type AiKeyAnswer,
  type AiLocalModels,
  type AiModel,
  type AiProvider,
  type AiState,
  type AwayAnswer,
  type AwayPrepare,
  type BridgeState,
  type UpdateCheckResult,
  type LocalOpenResult,
  type OpenLinkResult,
  type PasteImageResult,
  type SessionMenuState,
  SESSION_MENU_KEYS,
  type UpdateState,
  HOST_SORTS,
  type SecretPrepareResult,
  type SecretRequest,
  type SecretSendResult,
  type SecretTakeResult,
  TASK_AGENTS,
  type TaskList,
  type TaskPrepareResult,
  type TaskRequest,
  type TaskStartResult,
} from '../../shared/ipc.js';
import { briefProblem, MAX_BRIEF_BYTES, MAX_TASK_TITLE, tidyBrief } from '../../shared/task-brief.js';
import { isHostSort } from '../appearance.js';
import { isEmptyLayout, parseFolderLayout, type FolderLayout, type FolderLayouts } from '../../shared/folder-layout.js';
import { DEFAULT_LIMIT_USD, isAiModel, isAiProvider, isSpendLimit, MAX_LIMIT_USD } from '../ai/ai-service.js';
import { isLocalModelName, parseLocalAddress } from '../ai/local-address.js';

/** 16 random bytes, base64url: what away.ts hands out. */
const AWAY_PREVIEW_ID = /^[A-Za-z0-9_-]{22}$/;
import { AttachmentRegistry } from '../attachments.js';
import { MAX_CHOSEN_HOSTS, parseHostChoice } from '../host-choice.js';
import type { Attachment } from '../tmux/attachment.js';
import { isWindowName } from '../tmux/control-commands.js';
import { MAX_INPUT_BYTES } from '../tmux/attachment.js';
import { isSessionId, isWindowId } from '../tmux/control.js';
import { noApprovals, type ApprovalControl } from '../agents/approvals.js';
import { isTaskAgent } from '../agents/task-store.js';
import { noTasks, type TaskControl } from '../agents/tasks.js';
import { noSecrets, type SecretControl } from '../secrets/send-secret.js';
import { isTerminalSize } from '../tmux/control-commands.js';
import { getAppInfo } from '../app-info.js';
import { resolveClose } from '../close-guard.js';
import { APP_ORIGIN } from '../app-protocol.js';
import { devServerUrl, isDevelopment } from '../env.js';
import { createHostService, parseHostId, type HostService } from '../ssh/host-service.js';
import { asNewHost } from '../host-files.js';
import { ENV_NAME, MAX_SESSION_FOLDER_LENGTH, parseSessionFolder, parseSessionName, pastedImageName } from '../tmux/commands.js';
import { planFolderSearch } from '../folder-search.js';
import { readPictureHeader } from '../dropped-image.js';
import { parseExternalUrl } from '../external-url.js';
import { LocalTerminals } from '../local-terminals.js';
import { randomBytes } from 'node:crypto';

type InvokeHandler = (event: IpcMainInvokeEvent, ...args: unknown[]) => unknown;
type SendHandler = (event: IpcMainEvent, ...args: unknown[]) => void;

/**
 * A sender we did not put on screen is not a sender we answer.
 *
 * Every renderer this app creates is a `BrowserWindow`'s top-level webContents, so anything
 * without an owning window — a webview, an orphaned webContents — did not come from the UI.
 * `webviewTag` is false and `will-attach-webview` is blocked, so this is the second lock on
 * that door rather than the first.
 */
function assertTrustedSender(event: IpcMainInvokeEvent): void {
  if (BrowserWindow.fromWebContents(event.sender) === null || !isOwnPage(event)) {
    throw new Error('IPC rejected: sender is not a belayterm window');
  }
}

/** Where the UI is served from: `app://belayterm`, or the local dev server in development. */
const EXPECTED_ORIGIN = isDevelopment ? new URL(devServerUrl).origin : APP_ORIGIN;

/**
 * The message came from the window's TOP frame, showing the app's own page.
 *
 * The window check above says which window; this says which document. A frame inside the page
 * (there are none, and `frame-src 'none'` forbids them) or a page navigated elsewhere (blocked
 * by `will-navigate`) would otherwise share the window's bridge. A second lock on doors that
 * are already locked — added after the security review of 2026-12-22.
 *
 * Compared as scheme + host rather than `URL.origin`: for a custom scheme like `app:` the
 * WHATWG origin is the opaque "null", which would match any other custom-scheme page too.
 */
export function isOwnPage(event: Pick<IpcMainEvent, 'sender' | 'senderFrame'>): boolean {
  const frame = event.senderFrame;
  if (frame === null || frame !== event.sender.mainFrame) {
    return false;
  }
  try {
    const url = new URL(frame.url);
    return `${url.protocol}//${url.host}` === EXPECTED_ORIGIN;
  } catch {
    return false;
  }
}

/**
 * Channels that take no arguments still get validated, because receiving one means the caller
 * is not the preload we shipped, and that is worth failing loudly over rather than ignoring.
 */
function assertNoArguments(channel: IpcChannel, args: readonly unknown[]): void {
  if (args.length !== 0) {
    throw new Error(`IPC rejected: ${channel} takes no arguments`);
  }
}

function handleGetInfo(event: IpcMainInvokeEvent, ...args: unknown[]): AppInfo {
  assertTrustedSender(event);
  assertNoArguments('app:getInfo', args);
  // Nothing here is sensitive: version strings and a platform name. The contract forbids this
  // channel from ever growing a field that is.
  return getAppInfo();
}

/**
 * Narrowed by hand rather than with a cast, so an unexpected value cannot reach
 * `resolveClose` typed as something it is not. The compile-time check below fails the build
 * if `CloseResolution` ever grows a member this guard does not test.
 */
function isCloseResolution(value: unknown): value is CloseResolution {
  return value === 'detach' || value === 'kill' || value === 'cancel';
}

/**
 * The renderer's answer to a `menu:closeRequest`.
 *
 * This is the channel that makes the detach-vs-kill safeguard real, so it validates hard: a
 * window that closes on a malformed message would be the bug the safeguard exists to prevent.
 */
function handleResolveClose(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  // Doubles as the trusted-sender check: a webContents with no owning window is not a
  // surface this app put on screen, and certainly not one that may close a window.
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window === null || !isOwnPage(event)) {
    throw new Error('IPC rejected: sender is not a belayterm window');
  }
  if (args.length !== 1) {
    throw new Error('IPC rejected: window:resolveClose takes exactly one argument');
  }
  const [resolution] = args;
  if (!isCloseResolution(resolution)) {
    throw new Error(
      "IPC rejected: window:resolveClose expects 'detach', 'kill' or 'cancel'",
    );
  }
  // The window is resolved from the sender, so a renderer can only ever resolve its own
  // close request.
  resolveClose(window, resolution);
}

let sessionMenu: (state: SessionMenuState) => void = () => undefined;

/** Exactly the three booleans, no more keys: the menu is rebuilt from what this returns. */
export function parseSessionMenuState(value: unknown): SessionMenuState | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  if (keys.length !== SESSION_MENU_KEYS.length || !SESSION_MENU_KEYS.every((key) => keys.includes(key))) return null;
  const record = value as Record<string, unknown>;
  if (!SESSION_MENU_KEYS.every((key) => typeof record[key] === 'boolean')) return null;
  return { open: record['open'] as boolean, hasWindow: record['hasWindow'] as boolean, canReopen: record['canReopen'] as boolean };
}

function handleSetSessionMenu(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  const window = BrowserWindow.fromWebContents(event.sender);
  if (window === null || !isOwnPage(event)) {
    throw new Error('IPC rejected: sender is not a belayterm window');
  }
  if (args.length !== 1) {
    throw new Error('IPC rejected: window:setSessionMenu takes exactly one argument');
  }
  const state = parseSessionMenuState(args[0]);
  if (state === null) {
    throw new Error('IPC rejected: window:setSessionMenu expects { open, hasWindow, canReopen } as booleans');
  }
  sessionMenu(state);
}

/**
 * Window controls are fire-and-forget (`void` in the contract), so they are `ipcMain.on`
 * rather than `handle`. A throw here would surface as an uncaught exception in main with no
 * one to tell, so invalid input is refused and logged instead. Nothing identifying is logged:
 * these channels carry no payload at all.
 */
function windowCommand(
  channel: IpcChannel,
  apply: (window: BrowserWindow) => void,
): SendHandler {
  return (event, ...args) => {
    if (args.length !== 0) {
      console.warn(`[ipc] ${channel} ignored: expected no arguments`);
      return;
    }
    const window = BrowserWindow.fromWebContents(event.sender);
    if (window === null || !isOwnPage(event)) {
      console.warn(`[ipc] ${channel} ignored: sender is not a belayterm window`);
      return;
    }
    // Resolved from the sender, never from an id the renderer supplies, so a window can only
    // ever act on itself.
    apply(window);
  };
}

/**
 * Set by `registerIpcHandlers`. The handlers below reach the host service through this one
 * binding, so there is a single place where "which config, which connections" is decided.
 */
let hosts: HostService | null = null;

function hostService(): HostService {
  if (hosts === null) {
    throw new Error('IPC rejected: handlers are not registered');
  }
  return hosts;
}

function handleListHosts(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<HostList> {
  assertTrustedSender(event);
  // No argument, by design: there is no way to ask main to read a config other than the
  // user's own, because there is nowhere to put the path.
  assertNoArguments('hosts:list', args);
  return hostService().list();
}

/** Which hosts to show: exactly `{ all: true }` or `{ aliases }` (host-choice.ts). */
function handleSetShown(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<HostList> {
  assertTrustedSender(event);
  assertArgumentCount('hosts:setShown', args, 1);
  const choice = parseHostChoice(args[0]);
  if (choice === null) {
    throw new Error('IPC rejected: hosts:setShown expects { all: true } or { aliases: string[] }');
  }
  return hostService().setShown(choice);
}

/**
 * The one argument a connection request carries, validated.
 *
 * This is the check that keeps a compromised renderer from turning the app into an SSH
 * client for a host of its choosing. The value must be the id of a host the last `hosts:list`
 * returned — a lookup key into the user's own config, never an address. Everything a
 * connection needs (HostName, Port, User, the jump chain) is then read from that config in
 * main. The error does not echo the value: it may well be a hostname, and it travels back to
 * the renderer and into bug reports.
 */
function listedHostId(channel: IpcChannel, args: readonly unknown[]): string {
  if (args.length !== 1) {
    throw new Error(`IPC rejected: ${channel} takes exactly one argument`);
  }
  const id = parseHostId(args[0]);
  if (id === null || !hostService().knows(id)) {
    throw new Error(`IPC rejected: ${channel} expects the id of a host returned by hosts:list`);
  }
  return id;
}

/**
 * RTM F-12c: the sidebar order. Exactly one array of distinct listed host ids, and nothing
 * else: no alias main has not handed out reaches the preferences file.
 */
function handleSetOrder(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<HostList> {
  assertTrustedSender(event);
  assertArgumentCount('hosts:setOrder', args, 1);
  const ids = args[0];
  if (
    !Array.isArray(ids) ||
    ids.length > MAX_CHOSEN_HOSTS ||
    new Set(ids).size !== ids.length ||
    !ids.every((id) => {
      const parsed = parseHostId(id);
      return parsed !== null && hostService().knows(parsed);
    })
  ) {
    throw new Error('IPC rejected: hosts:setOrder expects distinct ids of hosts returned by hosts:list');
  }
  return hostService().setOrder(ids as string[]);
}

function handleSetSort(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<HostList> {
  assertTrustedSender(event);
  assertArgumentCount('hosts:setSort', args, 1);
  if (!isHostSort(args[0])) {
    throw new Error(`IPC rejected: hosts:setSort expects one of ${HOST_SORTS.join(', ')}`);
  }
  return hostService().setSort(args[0]);
}

function handleConnectHost(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  hostService().connect(listedHostId('hosts:connect', args));
}

function handleDisconnectHost(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  const id = listedHostId('hosts:disconnect', args);
  // Detach first, so the sessions are reported as detached — still running — rather than as
  // a lost connection.
  attachments?.detachHost(id);
  hostService().disconnect(id);
}

/** A NewHost's shape, checked here; its values are checked by host-files.ts. */
function newHostArgument(channel: IpcChannel, args: readonly unknown[]): NewHost {
  assertArgumentCount(channel, args, 1);
  const host = asNewHost(args[0]);
  if (host === null) {
    throw new Error(`IPC rejected: ${channel} expects a new host's fields and nothing else`);
  }
  return host;
}

function handlePreviewNewHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<NewHostPreview> {
  assertTrustedSender(event);
  return hostService().previewNew(newHostArgument('hosts:previewNew', args));
}

function handleAddNewHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AddHostResult> {
  assertTrustedSender(event);
  return hostService().addNew(newHostArgument('hosts:addNew', args));
}

/** RTM F-12b: a listed host's id, then a NewHost's shape. host-service decides if it is editable. */
function editArguments(channel: IpcChannel, args: readonly unknown[]): { id: string; host: NewHost } {
  assertArgumentCount(channel, args, 2);
  const id = parseHostId(args[0]);
  if (id === null || !hostService().knows(id)) {
    throw new Error(`IPC rejected: ${channel} expects the id of a host returned by hosts:list`);
  }
  const host = asNewHost(args[1]);
  if (host === null) {
    throw new Error(`IPC rejected: ${channel} expects a host's fields and nothing else`);
  }
  return { id, host };
}

function handleGetEditableHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<NewHost | null> {
  assertTrustedSender(event);
  return hostService().getEditable(listedHostId('hosts:getEditable', args));
}

function handlePreviewEditHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<NewHostPreview> {
  assertTrustedSender(event);
  const { id, host } = editArguments('hosts:previewEdit', args);
  return hostService().previewEdit(id, host);
}

function handleSaveEditHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<EditHostResult> {
  assertTrustedSender(event);
  const { id, host } = editArguments('hosts:saveEdit', args);
  return hostService().saveEdit(id, host);
}

function handleRemoveHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<EditHostResult> {
  assertTrustedSender(event);
  return hostService().remove(listedHostId('hosts:remove', args));
}

/** "Make editable": a listed host id and nothing else. What is copied is read in main. */
function handleAdoptHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AdoptHostResult> {
  assertTrustedSender(event);
  return hostService().adopt(listedHostId('hosts:adopt', args));
}

/** Pasted text is only ever parsed, never written: the user still sees the fields and clicks Add. */
function handleParsePastedHost(event: IpcMainInvokeEvent, ...args: unknown[]): ParsedHostResult {
  assertTrustedSender(event);
  assertArgumentCount('hosts:parsePasted', args, 1);
  const text = args[0];
  if (typeof text !== 'string' || text.length > 16 * 1024) {
    throw new Error('IPC rejected: hosts:parsePasted expects text of at most 16 KiB');
  }
  return hostService().parsePasted(text);
}

function handleLookUpHostKey(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<NewHostKey | null> {
  assertTrustedSender(event);
  return hostService().lookUpHostKey(listedHostId('hosts:lookUpHostKey', args));
}

/** RTM F-65. A listed host id and a boolean; main decides whether the host is a cloud server. */
function handleSetCloudEnabled(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<HostList> {
  assertTrustedSender(event);
  assertArgumentCount('cloud:setEnabled', args, 2);
  const id = listedHostId('cloud:setEnabled', [args[0]]);
  if (typeof args[1] !== 'boolean') {
    throw new Error('IPC rejected: cloud:setEnabled expects a boolean');
  }
  return hostService().setCloudEnabled(id, args[1]);
}

function handleCloudStatus(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<CloudResult> {
  assertTrustedSender(event);
  return hostService().cloudStatus(listedHostId('cloud:status', args));
}

function handleCloudStart(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<CloudResult> {
  assertTrustedSender(event);
  return hostService().cloudStart(listedHostId('cloud:start', args));
}

/** Main asks the user in its own dialog before anything is stopped. */
function handleCloudStop(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<CloudResult> {
  assertTrustedSender(event);
  return hostService().cloudStop(listedHostId('cloud:stop', args));
}

/** `ssh`'s SHA256 fingerprint: 43 base64 characters, unpadded. */
const FINGERPRINT = /^SHA256:[A-Za-z0-9+/]{43}$/;

function handleTrustHostKey(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<boolean> {
  assertTrustedSender(event);
  assertArgumentCount('hosts:trustHostKey', args, 2);
  const id = listedHostId('hosts:trustHostKey', [args[0]]);
  const fingerprint = args[1];
  if (typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) {
    throw new Error('IPC rejected: hosts:trustHostKey expects a SHA256 fingerprint');
  }
  return hostService().trustHostKey(id, fingerprint);
}

/** RTM F-06a. A listed host id and nothing else: which key files that means is main's to work out. */
function handleUseDefaultKey(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<UseDefaultKeyResult> {
  assertTrustedSender(event);
  return hostService().useDefaultKey(listedHostId('hosts:useDefaultKey', args));
}

function handleListSessions(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<SessionListResult> {
  assertTrustedSender(event);
  return hostService().listSessions(listedHostId('sessions:list', args));
}

/**
 * The one channel where renderer text reaches a remote command line, so the name is held to
 * `[A-Za-z0-9_-]`, 1–64 characters, before anything else happens. The renderer checks the
 * same rule first so the user sees why; this is the check that counts.
 */
function handleCreateSession(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<SessionListResult> {
  assertTrustedSender(event);
  if (args.length !== 2 && args.length !== 3) {
    throw new Error('IPC rejected: sessions:create takes a host, a name and, optionally, a folder');
  }
  const id = listedHostId('sessions:create', args.slice(0, 1));
  const name = parseSessionName(args[1]);
  if (name === null) {
    throw new Error('IPC rejected: sessions:create expects a name of letters, digits, _ and -');
  }
  if (args.length === 2) {
    return hostService().createSession(id, name);
  }
  const folder = parseSessionFolder(args[2]);
  if (folder === null) {
    throw new Error('IPC rejected: sessions:create expects a folder that is ~, ~/… or absolute, on one line');
  }
  return hostService().createSession(id, name, folder);
}

function handleRenameSession(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<SessionListResult> {
  assertTrustedSender(event);
  if (args.length !== 3) {
    throw new Error('IPC rejected: sessions:rename takes exactly three arguments');
  }
  const id = listedHostId('sessions:rename', args.slice(0, 1));
  if (typeof args[1] !== 'string' || !/^\$\d{1,9}$/.test(args[1])) {
    throw new Error('IPC rejected: sessions:rename expects a tmux session id');
  }
  const name = parseSessionName(args[2]);
  if (name === null) {
    throw new Error('IPC rejected: sessions:rename expects a name of letters, digits, _ and -');
  }
  return hostService().setSessionName(id, args[1], name);
}

/** What the Settings page may read and change. Main owns the value; see appearance.ts. */
/* ------------------------------------------------------------------ *
 * Attach (phase 4)
 *
 * The renderer names an attachment by the id `attach:open` gave it and a window by the tmux id
 * an `attach:event` reported. Nothing else crosses: no pane, no host address, no tmux command.
 * Which pane keystrokes reach, and every line written to tmux, is decided in attachment.ts.
 * ------------------------------------------------------------------ */

let attachments: AttachmentRegistry | null = null;

function attachmentRegistry(): AttachmentRegistry {
  if (attachments === null) {
    throw new Error('IPC rejected: handlers are not registered');
  }
  return attachments;
}

/** The attachment a renderer-supplied id names, or a refusal. */
function knownAttachment(channel: IpcChannel, value: unknown): Attachment {
  const attachment = typeof value === 'string' && value.length <= 64 ? attachmentRegistry().get(value) : undefined;
  if (attachment === undefined) {
    throw new Error(`IPC rejected: ${channel} expects the id of an open attachment`);
  }
  return attachment;
}

function windowIdArgument(channel: IpcChannel, value: unknown): string {
  if (!isWindowId(value)) {
    throw new Error(`IPC rejected: ${channel} expects a tmux window id`);
  }
  return value;
}

function assertArgumentCount(channel: IpcChannel, args: readonly unknown[], count: number): void {
  if (args.length !== count) {
    throw new Error(`IPC rejected: ${channel} takes exactly ${String(count)} argument${count === 1 ? '' : 's'}`);
  }
}

function handleAttachOpen(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AttachOpenResult> {
  assertTrustedSender(event);
  assertArgumentCount('attach:open', args, 2);
  const hostId = listedHostId('attach:open', args.slice(0, 1));
  if (!isSessionId(args[1])) {
    throw new Error('IPC rejected: attach:open expects a tmux session id');
  }
  return attachmentRegistry().open(hostId, args[1]);
}

function handleAttachDetach(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:detach', args, 1);
  knownAttachment('attach:detach', args[0]).detach();
}

function handleAttachInput(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:input', args, 3);
  const attachment = knownAttachment('attach:input', args[0]);
  const windowId = windowIdArgument('attach:input', args[1]);
  const data = args[2];
  // A UTF-16 length bound first, so an absurd string is refused before it is encoded.
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_INPUT_BYTES || Buffer.byteLength(data) > MAX_INPUT_BYTES) {
    throw new Error('IPC rejected: attach:input expects between 1 byte and 64 KiB of text');
  }
  attachment.input(windowId, data);
}

/** Bigger than any screenshot of a few screens; a larger PNG is not a picture someone pasted to show. */
export const MAX_PASTED_IMAGE_BYTES = 25 * 1024 * 1024;

/** The system clipboard's picture as PNG, or null. Main's own read: the renderer sends no bytes. */
let readClipboardPng: () => Promise<Buffer | null> = () => Promise.resolve(null);

/** Set by registerIpcHandlers: main's dialog and the system browser, in index.ts. */
let openLinkInBrowser: (url: URL, seen: boolean) => Promise<OpenLinkResult> = () => Promise.resolve('cancelled');

async function handleAttachPasteImage(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<PasteImageResult> {
  assertTrustedSender(event);
  assertArgumentCount('attach:pasteImage', args, 1);
  knownAttachment('attach:pasteImage', args[0]);
  const hostId = attachmentRegistry().hostOf(args[0] as string);
  if (hostId === undefined) {
    return { ok: false, problem: 'not-connected' };
  }
  const png = await readClipboardPng().catch(() => null);
  if (png === null || png.length === 0) {
    return { ok: false, problem: 'no-image' };
  }
  if (png.length > MAX_PASTED_IMAGE_BYTES) {
    return { ok: false, problem: 'too-large' };
  }
  return hostService().savePastedImage(hostId, png, pastedImageName(new Date(), randomBytes(4).toString('hex')));
}

/** Dropped bytes as a PNG, or null when they do not decode. Main's own decoder, set in index.ts. */
let droppedToPng: (bytes: Buffer) => Buffer | null = () => null;

/**
 * A picture dropped onto a session (RTM F-22g). The bytes are the only thing taken from the
 * page; the header is read before anything decodes them, and what is saved is main's own PNG
 * of the picture, so whatever else the file carried (a photo's location, say) stays behind.
 */
async function handleAttachDropImage(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<PasteImageResult> {
  assertTrustedSender(event);
  assertArgumentCount('attach:dropImage', args, 2);
  knownAttachment('attach:dropImage', args[0]);
  const bytes = args[1];
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) {
    throw new Error('IPC rejected: attach:dropImage expects the dropped picture\'s bytes');
  }
  if (bytes.length > MAX_PASTED_IMAGE_BYTES) {
    return { ok: false, problem: 'too-large' };
  }
  const hostId = attachmentRegistry().hostOf(args[0] as string);
  if (hostId === undefined) {
    return { ok: false, problem: 'not-connected' };
  }
  if (readPictureHeader(bytes) === null) {
    return { ok: false, problem: 'not-image' };
  }
  let png: Buffer | null;
  try {
    png = droppedToPng(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  } catch {
    png = null;
  }
  if (png === null || png.length === 0) {
    return { ok: false, problem: 'not-image' };
  }
  if (png.length > MAX_PASTED_IMAGE_BYTES) {
    return { ok: false, problem: 'too-large' };
  }
  return hostService().savePastedImage(hostId, png, pastedImageName(new Date(), randomBytes(4).toString('hex')));
}

/**
 * A link from a session (owner 2026-12-26). Only an open attachment's id and an http(s) link
 * main's one validator accepts. Whether it was seen decides only whether main asks first.
 */
async function handleAttachOpenLink(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<OpenLinkResult> {
  assertTrustedSender(event);
  assertArgumentCount('attach:openLink', args, 2);
  knownAttachment('attach:openLink', args[0]);
  const url = parseExternalUrl(args[1]);
  if (url === null) {
    return 'refused';
  }
  // Compared as the page sent it: what the pane printed, byte for byte, not a normalised form.
  const seen = typeof args[1] === 'string' && attachmentRegistry().sawLink(args[0] as string, args[1]);
  return openLinkInBrowser(url, seen);
}

/*
 * Approval cards (RTM F-71). The page names a listed host and a tmux window id, and for an
 * answer the card's fingerprint and approve/deny. Which key is pressed, and whether any is,
 * is decided in agents/approvals.ts from the screen as main reads it then.
 */
let approvalControl: ApprovalControl = noApprovals();

function fingerprintArgument(channel: IpcChannel, value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`IPC rejected: ${channel} expects the fingerprint of a card`);
  }
  return value;
}

function approvalHost(channel: IpcChannel, value: unknown): string {
  const id = parseHostId(value);
  if (id === null || !hostService().knows(id)) {
    throw new Error(`IPC rejected: ${channel} expects the id of a host returned by hosts:list`);
  }
  return id;
}

async function handleApprovalsRead(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<ApprovalReadResult> {
  assertTrustedSender(event);
  assertArgumentCount('approvals:read', args, 2);
  const hostId = approvalHost('approvals:read', args[0]);
  const windowId = windowIdArgument('approvals:read', args[1]);
  return approvalControl.read(hostId, windowId);
}

async function handleApprovalsAnswer(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<ApprovalAnswerResult> {
  assertTrustedSender(event);
  assertArgumentCount('approvals:answer', args, 4);
  const hostId = approvalHost('approvals:answer', args[0]);
  const windowId = windowIdArgument('approvals:answer', args[1]);
  const fingerprint = fingerprintArgument('approvals:answer', args[2]);
  if (args[3] !== 'approve' && args[3] !== 'deny') {
    throw new Error('IPC rejected: approvals:answer expects "approve" or "deny"');
  }
  return approvalControl.answer(hostId, windowId, fingerprint, args[3]);
}

/*
 * Agent tasks (RTM F-70). `prepare` is the only channel that takes what the user typed, and it
 * starts nothing; `start` takes the id of a plan main holds. See agents/tasks.ts.
 */
let taskControl: TaskControl = noTasks();

const TASK_REQUEST_KEYS = ['hostId', 'folder', 'agent', 'brief', 'title', 'ownBranch'] as const;

/** Exactly the form's six fields, each checked. The brief comes back tidied, as it will be shown. */
function taskRequestArgument(value: unknown): TaskRequest {
  const refuse = (what: string): Error => new Error(`IPC rejected: tasks:prepare expects ${what}`);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw refuse('one request object');
  }
  const keys = Object.keys(value);
  if (keys.length !== TASK_REQUEST_KEYS.length || !TASK_REQUEST_KEYS.every((key) => keys.includes(key))) {
    throw refuse(`exactly ${TASK_REQUEST_KEYS.join(', ')}`);
  }
  const { hostId, folder, agent, brief, title, ownBranch } = value as Record<string, unknown>;
  const id = parseHostId(hostId);
  if (id === null || !hostService().knows(id)) {
    throw refuse('the id of a host returned by hosts:list');
  }
  const place = parseSessionFolder(folder);
  if (place === null) {
    throw refuse('a folder: ~, ~/… or absolute, on one line');
  }
  if (!isTaskAgent(agent)) {
    throw refuse(`one of ${TASK_AGENTS.join(', ')}`);
  }
  // Length first: nothing else should run over a megabyte of text.
  if (typeof brief !== 'string' || brief.length > MAX_BRIEF_BYTES * 2) {
    throw refuse('a brief of a reasonable length');
  }
  const tidied = tidyBrief(brief);
  if (briefProblem(tidied) !== null) {
    throw refuse('a brief that passes shared/task-brief.ts');
  }
  if (typeof title !== 'string' || title.length > MAX_TASK_TITLE || title !== title.trim() || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(title)) {
    throw refuse('a title on one line, or an empty one');
  }
  if (typeof ownBranch !== 'boolean') {
    throw refuse('ownBranch as a boolean');
  }
  return { hostId: id, folder: place, agent, brief: tidied, title, ownBranch };
}

/** 16 random bytes, base64url: what main hands out for a plan, a task and a copied secret. */
function isHandedOutId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{22}$/.test(value);
}

function taskIdArgument(channel: IpcChannel, args: readonly unknown[]): string {
  assertArgumentCount(channel, args, 1);
  if (!isHandedOutId(args[0])) {
    throw new Error(`IPC rejected: ${channel} expects an id belayterm handed out`);
  }
  return args[0];
}

function handleTasksGet(event: IpcMainInvokeEvent, ...args: unknown[]): TaskList {
  assertTrustedSender(event);
  assertNoArguments('tasks:get', args);
  return taskControl.get();
}

async function handleTasksPrepare(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<TaskPrepareResult> {
  assertTrustedSender(event);
  assertArgumentCount('tasks:prepare', args, 1);
  return taskControl.prepare(taskRequestArgument(args[0]));
}

async function handleTasksStart(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<TaskStartResult> {
  assertTrustedSender(event);
  return taskControl.start(taskIdArgument('tasks:start', args));
}

function handleTasksForget(event: IpcMainInvokeEvent, ...args: unknown[]): TaskList {
  assertTrustedSender(event);
  return taskControl.forget(taskIdArgument('tasks:forget', args));
}

/*
 * Send a secret (RTM F-92). No channel carries a value: see secrets/send-secret.ts. A refusal
 * names the field, never what was in it.
 */
let secretControl: SecretControl = noSecrets();

const SECRET_REQUEST_KEYS = ['draftId', 'hostId', 'folder', 'name'] as const;

function secretRequestArgument(value: unknown): SecretRequest {
  const refuse = (what: string): Error => new Error(`IPC rejected: secrets:prepare expects ${what}`);
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw refuse('one request object');
  }
  const keys = Object.keys(value);
  if (keys.length !== SECRET_REQUEST_KEYS.length || !SECRET_REQUEST_KEYS.every((key) => keys.includes(key))) {
    throw refuse(`exactly ${SECRET_REQUEST_KEYS.join(', ')}`);
  }
  const { draftId, hostId, folder, name } = value as Record<string, unknown>;
  if (!isHandedOutId(draftId)) {
    throw refuse('an id belayterm handed out');
  }
  const id = parseHostId(hostId);
  if (id === null || !hostService().knows(id)) {
    throw refuse('the id of a host returned by hosts:list');
  }
  const place = parseSessionFolder(folder);
  if (place === null) {
    throw refuse('a folder: ~, ~/… or absolute, on one line');
  }
  if (typeof name !== 'string' || (name !== '' && !ENV_NAME.test(name))) {
    throw refuse('a variable name, or an empty one');
  }
  return { draftId, hostId: id, folder: place, name };
}

async function handleSecretsTake(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<SecretTakeResult> {
  assertTrustedSender(event);
  assertNoArguments('secrets:take', args);
  return secretControl.take();
}

async function handleSecretsPrepare(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<SecretPrepareResult> {
  assertTrustedSender(event);
  assertArgumentCount('secrets:prepare', args, 1);
  return secretControl.prepare(secretRequestArgument(args[0]));
}

async function handleSecretsSend(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<SecretSendResult> {
  assertTrustedSender(event);
  assertArgumentCount('secrets:send', args, 2);
  const [planId, replace] = args;
  if (!isHandedOutId(planId) || typeof replace !== 'boolean') {
    throw new Error('IPC rejected: secrets:send expects an id belayterm handed out and a boolean');
  }
  return secretControl.send(planId, replace);
}

function handleSecretsDrop(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertNoArguments('secrets:drop', args);
  secretControl.drop();
}

let localTerminals: LocalTerminals = new LocalTerminals(() => undefined, () => null);

function knownLocal(channel: IpcChannel, value: unknown): string {
  if (typeof value !== 'string' || value.length > 64 || !localTerminals.has(value)) {
    throw new Error(`IPC rejected: ${channel} expects the id of an open panel terminal`);
  }
  return value;
}

/** The terminal panel. A size and nothing else: the shell, its folder and environment are main's. */
function handleLocalOpen(event: IpcMainInvokeEvent, ...args: unknown[]): LocalOpenResult {
  assertTrustedSender(event);
  assertArgumentCount('local:open', args, 2);
  if (!isTerminalSize(args[0], args[1])) {
    throw new Error('IPC rejected: local:open expects whole-number columns and rows in range');
  }
  return localTerminals.open(args[0] as number, args[1] as number);
}

/**
 * A host terminal (owner 2026-12-27): a listed host's id and a size, nothing else. The host
 * must already be connected; this never connects (HostService.openShell).
 */
function handleLocalOpenOnHost(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<LocalOpenResult> {
  assertTrustedSender(event);
  assertArgumentCount('local:openOnHost', args, 3);
  const hostId = listedHostId('local:openOnHost', args.slice(0, 1));
  if (!isTerminalSize(args[1], args[2])) {
    throw new Error('IPC rejected: local:openOnHost expects whole-number columns and rows in range');
  }
  return localTerminals.openOnHost(hostId, args[1] as number, args[2] as number);
}

function handleLocalInput(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('local:input', args, 2);
  const termId = knownLocal('local:input', args[0]);
  const data = args[1];
  if (typeof data !== 'string' || data.length === 0 || data.length > MAX_INPUT_BYTES || Buffer.byteLength(data) > MAX_INPUT_BYTES) {
    throw new Error('IPC rejected: local:input expects between 1 byte and 64 KiB of text');
  }
  localTerminals.input(termId, data);
}

function handleLocalResize(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('local:resize', args, 3);
  const termId = knownLocal('local:resize', args[0]);
  if (!isTerminalSize(args[1], args[2])) {
    throw new Error('IPC rejected: local:resize expects whole-number columns and rows in range');
  }
  localTerminals.resize(termId, args[1] as number, args[2] as number);
}

function handleLocalClose(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('local:close', args, 1);
  localTerminals.close(knownLocal('local:close', args[0]));
}

function handleAttachResize(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:resize', args, 3);
  const attachment = knownAttachment('attach:resize', args[0]);
  if (!isTerminalSize(args[1], args[2])) {
    throw new Error('IPC rejected: attach:resize expects whole-number columns and rows in range');
  }
  attachment.resize(args[1] as number, args[2] as number);
}

function handleAttachFitHere(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:fitHere', args, 1);
  knownAttachment('attach:fitHere', args[0]).fitHere();
}

function handleAttachSelectWindow(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:selectWindow', args, 2);
  knownAttachment('attach:selectWindow', args[0]).selectWindow(windowIdArgument('attach:selectWindow', args[1]));
}

function handleAttachNewWindow(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:newWindow', args, 1);
  knownAttachment('attach:newWindow', args[0]).newWindow();
}

function handleAttachKillWindow(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:killWindow', args, 2);
  knownAttachment('attach:killWindow', args[0]).killWindow(windowIdArgument('attach:killWindow', args[1]));
}

function handleAttachRenameWindow(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:renameWindow', args, 3);
  const attachment = knownAttachment('attach:renameWindow', args[0]);
  const windowId = windowIdArgument('attach:renameWindow', args[1]);
  if (!isWindowName(args[2])) {
    throw new Error('IPC rejected: attach:renameWindow expects a window name (letters, digits, spaces, . _ -)');
  }
  attachment.renameWindow(windowId, args[2]);
}

function handleAttachSetJournal(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:setJournal', args, 2);
  const attachment = knownAttachment('attach:setJournal', args[0]);
  if (typeof args[1] !== 'boolean') {
    throw new Error('IPC rejected: attach:setJournal expects true or false');
  }
  attachment.setJournal(args[1]);
}

/** Answers a folder to start a form from, never acts on one: whatever uses it checks it again. */
function handleAttachWindowFolder(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<string | null> {
  assertTrustedSender(event);
  assertArgumentCount('attach:windowFolder', args, 2);
  return knownAttachment('attach:windowFolder', args[0]).windowFolder(windowIdArgument('attach:windowFolder', args[1]));
}

function handleAttachKillSession(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('attach:killSession', args, 1);
  knownAttachment('attach:killSession', args[0]).killSession();
}

export interface AppearanceControl {
  get(): Appearance;
  set(appearance: Appearance): void;
}

/** For tests and for a main that has not wired one: remembers the choice and does nothing else. */
function memoryAppearance(): AppearanceControl {
  let current: Appearance = 'dark';
  return {
    get: () => current,
    set: (appearance) => {
      current = appearance;
    },
  };
}

let appearanceControl: AppearanceControl = memoryAppearance();

function handleGetAppearance(event: IpcMainInvokeEvent, ...args: unknown[]): Appearance {
  assertTrustedSender(event);
  assertNoArguments('settings:getAppearance', args);
  return appearanceControl.get();
}

/** One of three words, and nothing else reaches `nativeTheme` or the preferences file. */
function handleSetAppearance(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  if (args.length !== 1) {
    throw new Error('IPC rejected: settings:setAppearance takes exactly one argument');
  }
  const value = args[0];
  if (typeof value !== 'string' || !(APPEARANCES as readonly string[]).includes(value)) {
    throw new Error(`IPC rejected: settings:setAppearance expects one of ${APPEARANCES.join(', ')}`);
  }
  appearanceControl.set(value as Appearance);
}

/* ------------------------------------------------------------------ *
 * Folder groups (RTM F-27c, F-27d). On this computer only: no command reaches the host.
 * ------------------------------------------------------------------ */

export interface FolderLayoutControl {
  get(): FolderLayouts;
  set(hostId: string, layout: FolderLayout): void;
}

/** For tests and for a main that has not wired one: remembers in memory and nothing else. */
export function memoryFolderLayouts(): FolderLayoutControl {
  const layouts = new Map<string, FolderLayout>();
  return {
    get: () => Object.fromEntries(layouts),
    set: (hostId, layout) => {
      if (isEmptyLayout(layout)) {
        layouts.delete(hostId);
      } else {
        layouts.set(hostId, layout);
      }
    },
  };
}

let folderLayoutControl: FolderLayoutControl = memoryFolderLayouts();

function handleFoldersGet(event: IpcMainInvokeEvent, ...args: unknown[]): FolderLayouts {
  assertTrustedSender(event);
  assertNoArguments('folders:get', args);
  return folderLayoutControl.get();
}

/** A listed host and a box's text. What it stands for is worked out here; the text is never a command. */
function handleFoldersFind(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<string[] | null> {
  assertTrustedSender(event);
  assertArgumentCount('folders:find', args, 2);
  const id = listedHostId('folders:find', args.slice(0, 1));
  if (typeof args[1] !== 'string' || args[1].length > MAX_SESSION_FOLDER_LENGTH) {
    throw new Error('IPC rejected: folders:find expects text of at most 1024 characters');
  }
  const search = planFolderSearch(args[1]);
  return search === null ? Promise.resolve([]) : hostService().findFolders(id, search);
}

/** A listed host and one whole layout that passes the shared check; nothing partial is kept. */
function handleFoldersSet(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  if (args.length !== 2) {
    throw new Error('IPC rejected: folders:set takes exactly two arguments');
  }
  const id = listedHostId('folders:set', args.slice(0, 1));
  const layout = parseFolderLayout(args[1]);
  if (layout === null) {
    throw new Error('IPC rejected: folders:set expects { moved, extra } with session names and folders that are ~, ~/… or absolute');
  }
  folderLayoutControl.set(id, layout);
}

export interface UpdateControl {
  state(): UpdateState;
  setEnabled(enabled: boolean): void;
  open(which: UpdateLink): void;
  /** One check now, by hand; never rejects. */
  checkNow(): Promise<UpdateCheckResult>;
}

/** For tests and for a main that has not wired one: never finds an update, opens nothing. */
function memoryUpdates(): UpdateControl {
  let enabled = true;
  return {
    state: () => ({ enabled, available: null, download: { phase: 'idle' } }),
    setEnabled: (value) => {
      enabled = value;
    },
    open: () => undefined,
    checkNow: () => Promise.resolve({ outcome: 'current', available: null }),
  };
}

let updateControl: UpdateControl = memoryUpdates();

function handleGetUpdates(event: IpcMainInvokeEvent, ...args: unknown[]): UpdateState {
  assertTrustedSender(event);
  assertNoArguments('settings:getUpdates', args);
  return updateControl.state();
}

function handleSetUpdateCheck(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('settings:setUpdateCheck', args, 1);
  if (typeof args[0] !== 'boolean') {
    throw new Error('IPC rejected: settings:setUpdateCheck expects true or false');
  }
  updateControl.setEnabled(args[0]);
}

/** Needs attention's two notification switches (owner 2026-12-27), kept in preferences.json. */
export interface AttentionControl {
  get(): AttentionSettings;
  set(which: AttentionSwitch, on: boolean): AttentionSettings;
}

function memoryAttention(): AttentionControl {
  const settings: AttentionSettings = { needs: true, done: false };
  return {
    get: () => ({ ...settings }),
    set: (which, on) => {
      settings[which] = on;
      return { ...settings };
    },
  };
}

let attentionControl: AttentionControl = memoryAttention();

function handleGetAttention(event: IpcMainInvokeEvent, ...args: unknown[]): AttentionSettings {
  assertTrustedSender(event);
  assertArgumentCount('settings:getAttention', args, 0);
  return attentionControl.get();
}

function handleSetAttention(event: IpcMainInvokeEvent, ...args: unknown[]): AttentionSettings {
  assertTrustedSender(event);
  assertArgumentCount('settings:setAttention', args, 2);
  const [which, on] = args;
  if (typeof which !== 'string' || !(ATTENTION_SWITCHES as readonly string[]).includes(which) || typeof on !== 'boolean') {
    throw new Error(`IPC rejected: settings:setAttention expects one of ${ATTENTION_SWITCHES.join(', ')} and true or false`);
  }
  return attentionControl.set(which as AttentionSwitch, on);
}

/** The meter of this computer's CPU and memory (RTM F-27g), and whether it is shown. */
export interface MeterControl {
  get(): boolean;
  set(on: boolean): boolean;
  usage(): SystemUsage;
}

function memoryMeter(): MeterControl {
  let shown = true;
  return {
    get: () => shown,
    set: (on) => (shown = on),
    usage: () => ({ cpuPercent: null, memoryUsedKb: 0, memoryTotalKb: 0 }),
  };
}

let meterControl: MeterControl = memoryMeter();

function handleGetSystemMeter(event: IpcMainInvokeEvent, ...args: unknown[]): boolean {
  assertTrustedSender(event);
  assertNoArguments('settings:getSystemMeter', args);
  return meterControl.get();
}

function handleSetSystemMeter(event: IpcMainInvokeEvent, ...args: unknown[]): boolean {
  assertTrustedSender(event);
  assertArgumentCount('settings:setSystemMeter', args, 1);
  if (typeof args[0] !== 'boolean') {
    throw new Error('IPC rejected: settings:setSystemMeter expects true or false');
  }
  return meterControl.set(args[0]);
}

function handleGetSystemUsage(event: IpcMainInvokeEvent, ...args: unknown[]): SystemUsage | null {
  assertTrustedSender(event);
  assertNoArguments('settings:getSystemUsage', args);
  return meterControl.get() ? meterControl.usage() : null;
}

/** One of two words. The URL is built in main (update-check.ts); none crosses from the page. */
function handleOpenUpdate(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  assertArgumentCount('settings:openUpdate', args, 1);
  const which = args[0];
  if (typeof which !== 'string' || !(UPDATE_LINKS as readonly string[]).includes(which)) {
    throw new Error(`IPC rejected: settings:openUpdate expects one of ${UPDATE_LINKS.join(', ')}`);
  }
  updateControl.open(which as UpdateLink);
}

/** About → the update line. Nothing crosses from the page; main asks a fixed URL. */
function handleCheckUpdates(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<UpdateCheckResult> {
  assertTrustedSender(event);
  assertNoArguments('settings:checkUpdates', args);
  return updateControl.checkNow();
}

/** The agent bridge's controls (agent-bridge/bridge.ts). */
export interface BridgeControl {
  state(): BridgeState;
  setEnabled(enabled: boolean): Promise<BridgeState>;
  renewToken(): Promise<BridgeState>;
  copy(which: BridgeCopy): Promise<void>;
  connect(which: BridgeAgent): Promise<BridgeConnectResult>;
}

function memoryBridge(): BridgeControl {
  let enabled = false;
  const state = (): BridgeState => ({ enabled, running: enabled, port: 41923, problem: null, tokenKept: 'until-quit', allowedAgents: 0 });
  return {
    state,
    setEnabled: (on) => {
      enabled = on;
      return Promise.resolve(state());
    },
    renewToken: () => Promise.resolve(state()),
    copy: () => Promise.resolve(),
    connect: () => Promise.resolve({ ok: false, problem: 'not-found' }),
  };
}

let bridgeControl: BridgeControl = memoryBridge();

function handleBridgeGet(event: IpcMainInvokeEvent, ...args: unknown[]): BridgeState {
  assertTrustedSender(event);
  assertNoArguments('bridge:get', args);
  return bridgeControl.state();
}

function handleBridgeSet(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<BridgeState> {
  assertTrustedSender(event);
  assertArgumentCount('bridge:set', args, 1);
  if (typeof args[0] !== 'boolean') {
    throw new Error('IPC rejected: bridge:set expects true or false');
  }
  return bridgeControl.setEnabled(args[0]);
}

/** One of two words. What is copied, token included, is built in main. */
function handleBridgeCopy(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<void> {
  assertTrustedSender(event);
  assertArgumentCount('bridge:copy', args, 1);
  const which = args[0];
  if (typeof which !== 'string' || !(BRIDGE_COPIES as readonly string[]).includes(which)) {
    throw new Error(`IPC rejected: bridge:copy expects one of ${BRIDGE_COPIES.join(', ')}`);
  }
  return bridgeControl.copy(which as BridgeCopy);
}

function handleBridgeConnect(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<BridgeConnectResult> {
  assertTrustedSender(event);
  assertArgumentCount('bridge:connect', args, 1);
  const which = args[0];
  if (typeof which !== 'string' || !(BRIDGE_AGENTS as readonly string[]).includes(which)) {
    throw new Error(`IPC rejected: bridge:connect expects one of ${BRIDGE_AGENTS.join(', ')}`);
  }
  return bridgeControl.connect(which as BridgeAgent);
}

function handleBridgeNewToken(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<BridgeState> {
  assertTrustedSender(event);
  assertNoArguments('bridge:newToken', args);
  return bridgeControl.renewToken();
}

/** Settings → AI (ai/ai-service.ts). The key is never an argument: main reads the clipboard. */
export interface AiControl {
  state(): AiState;
  setProvider(provider: AiProvider): AiState;
  useClipboardKey(): Promise<AiKeyAnswer>;
  removeKey(): AiState;
  setModel(model: AiModel): AiState;
  findLocalModels(address: string): Promise<AiLocalModels>;
  setLocal(address: string, model: string): AiState;
  setSpendLimit(usd: number): AiState;
  prepareAway(hostId: string, sessionId: string): Promise<AwayPrepare>;
  sendAway(previewId: string): Promise<AwayAnswer>;
  dropAway(previewId: string): void;
}

function memoryAi(): AiControl {
  let state: AiState = {
    provider: 'off',
    keySaved: false,
    keyKept: 'until-quit',
    model: AI_MODELS[0],
    localAddress: null,
    localModel: null,
    limitUsd: DEFAULT_LIMIT_USD,
    spentUsd: 0,
  };
  const set = (change: Partial<AiState>): AiState => (state = { ...state, ...change });
  return {
    state: () => state,
    setProvider: (provider) => set({ provider }),
    useClipboardKey: () => Promise.resolve({ result: 'no-key', state }),
    removeKey: () => set({ keySaved: false }),
    setModel: (model) => set({ model }),
    findLocalModels: () => Promise.resolve({ ok: false, problem: 'unreachable' }),
    setLocal: (localAddress, localModel) => set({ localAddress, localModel }),
    setSpendLimit: (limitUsd) => set({ limitUsd }),
    prepareAway: () => Promise.resolve({ ok: false, problem: state.provider === 'off' ? 'off' : 'not-connected' }),
    sendAway: () => Promise.resolve({ ok: false, problem: 'expired' }),
    dropAway: () => undefined,
  };
}

let aiControl: AiControl = memoryAi();

function handleAiGet(event: IpcMainInvokeEvent, ...args: unknown[]): AiState {
  assertTrustedSender(event);
  assertNoArguments('ai:get', args);
  return aiControl.state();
}

function handleAiSetProvider(event: IpcMainInvokeEvent, ...args: unknown[]): AiState {
  assertTrustedSender(event);
  assertArgumentCount('ai:setProvider', args, 1);
  if (!isAiProvider(args[0])) {
    throw new Error(`IPC rejected: ai:setProvider expects one of ${AI_PROVIDERS.join(', ')}`);
  }
  return aiControl.setProvider(args[0]);
}

/** No argument, so no key can ever arrive from the page: main reads the clipboard itself. */
function handleAiUseClipboardKey(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AiKeyAnswer> {
  assertTrustedSender(event);
  assertNoArguments('ai:useClipboardKey', args);
  return aiControl.useClipboardKey();
}

function handleAiRemoveKey(event: IpcMainInvokeEvent, ...args: unknown[]): AiState {
  assertTrustedSender(event);
  assertNoArguments('ai:removeKey', args);
  return aiControl.removeKey();
}

function handleAiSetModel(event: IpcMainInvokeEvent, ...args: unknown[]): AiState {
  assertTrustedSender(event);
  assertArgumentCount('ai:setModel', args, 1);
  if (!isAiModel(args[0])) {
    throw new Error(`IPC rejected: ai:setModel expects one of ${AI_MODELS.join(', ')}`);
  }
  return aiControl.setModel(args[0]);
}

function handleAiFindLocalModels(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AiLocalModels> {
  assertTrustedSender(event);
  assertArgumentCount('ai:findLocalModels', args, 1);
  const address = args[0];
  if (typeof address !== 'string' || address.length > 200) {
    throw new Error('IPC rejected: ai:findLocalModels expects an address of at most 200 characters');
  }
  return aiControl.findLocalModels(address);
}

function handleAiSetLocal(event: IpcMainInvokeEvent, ...args: unknown[]): AiState {
  assertTrustedSender(event);
  assertArgumentCount('ai:setLocal', args, 2);
  const [address, model] = args;
  if (parseLocalAddress(address) === null || !isLocalModelName(model)) {
    throw new Error('IPC rejected: ai:setLocal expects an http address on this computer and a model name');
  }
  return aiControl.setLocal(address as string, model);
}

/** A listed host and a tmux session id; main reads the windows itself. */
function handleAiPrepareAway(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AwayPrepare> {
  // Shape first, synchronously; whether the host is listed needs the list, so it follows.
  assertTrustedSender(event);
  assertArgumentCount('ai:prepareAway', args, 2);
  const [hostId, sessionId] = args;
  if (typeof hostId !== 'string' || !isSessionId(sessionId)) {
    throw new Error('IPC rejected: ai:prepareAway expects a host id and a tmux session id');
  }
  return hostService()
    .list()
    .then((listed) => {
      if (!listed.hosts.some((host) => host.id === hostId)) {
        throw new Error('IPC rejected: ai:prepareAway names a host that is not listed');
      }
      return aiControl.prepareAway(hostId, sessionId);
    });
}

function previewIdArgument(channel: IpcChannel, args: unknown[]): string {
  assertArgumentCount(channel, args, 1);
  const id = args[0];
  if (typeof id !== 'string' || !AWAY_PREVIEW_ID.test(id)) {
    throw new Error(`IPC rejected: ${channel} expects a preview id`);
  }
  return id;
}

/** The id only: what is sent is the text main kept under it, never anything from the page. */
function handleAiSendAway(event: IpcMainInvokeEvent, ...args: unknown[]): Promise<AwayAnswer> {
  assertTrustedSender(event);
  return aiControl.sendAway(previewIdArgument('ai:sendAway', args));
}

function handleAiDropAway(event: IpcMainInvokeEvent, ...args: unknown[]): void {
  assertTrustedSender(event);
  aiControl.dropAway(previewIdArgument('ai:dropAway', args));
}

function handleAiSetSpendLimit(event: IpcMainInvokeEvent, ...args: unknown[]): AiState {
  assertTrustedSender(event);
  assertArgumentCount('ai:setSpendLimit', args, 1);
  if (!isSpendLimit(args[0])) {
    throw new Error(`IPC rejected: ai:setSpendLimit expects whole dollars from 1 to ${String(MAX_LIMIT_USD)}`);
  }
  return aiControl.setSpendLimit(args[0]);
}

const INVOKE_HANDLERS = {
  'app:getInfo': handleGetInfo,
  'window:resolveClose': handleResolveClose,
  'window:setSessionMenu': handleSetSessionMenu,
  'hosts:list': handleListHosts,
  'hosts:setShown': handleSetShown,
  'hosts:setOrder': handleSetOrder,
  'hosts:setSort': handleSetSort,
  'hosts:connect': handleConnectHost,
  'hosts:disconnect': handleDisconnectHost,
  'hosts:previewNew': handlePreviewNewHost,
  'hosts:addNew': handleAddNewHost,
  'hosts:parsePasted': handleParsePastedHost,
  'hosts:getEditable': handleGetEditableHost,
  'hosts:previewEdit': handlePreviewEditHost,
  'hosts:saveEdit': handleSaveEditHost,
  'hosts:remove': handleRemoveHost,
  'hosts:adopt': handleAdoptHost,
  'hosts:lookUpHostKey': handleLookUpHostKey,
  'hosts:trustHostKey': handleTrustHostKey,
  'hosts:useDefaultKey': handleUseDefaultKey,
  'cloud:setEnabled': handleSetCloudEnabled,
  'cloud:status': handleCloudStatus,
  'cloud:start': handleCloudStart,
  'cloud:stop': handleCloudStop,
  'sessions:list': handleListSessions,
  'sessions:create': handleCreateSession,
  'sessions:rename': handleRenameSession,
  'settings:getAppearance': handleGetAppearance,
  'settings:setAppearance': handleSetAppearance,
  'settings:getUpdates': handleGetUpdates,
  'settings:setUpdateCheck': handleSetUpdateCheck,
  'settings:getAttention': handleGetAttention,
  'settings:setAttention': handleSetAttention,
  'settings:getSystemMeter': handleGetSystemMeter,
  'settings:setSystemMeter': handleSetSystemMeter,
  'settings:getSystemUsage': handleGetSystemUsage,
  'bridge:get': handleBridgeGet,
  'bridge:set': handleBridgeSet,
  'bridge:copy': handleBridgeCopy,
  'bridge:newToken': handleBridgeNewToken,
  'bridge:connect': handleBridgeConnect,
  'ai:get': handleAiGet,
  'ai:setProvider': handleAiSetProvider,
  'ai:useClipboardKey': handleAiUseClipboardKey,
  'ai:removeKey': handleAiRemoveKey,
  'ai:setModel': handleAiSetModel,
  'ai:findLocalModels': handleAiFindLocalModels,
  'ai:setLocal': handleAiSetLocal,
  'ai:setSpendLimit': handleAiSetSpendLimit,
  'ai:prepareAway': handleAiPrepareAway,
  'ai:sendAway': handleAiSendAway,
  'ai:dropAway': handleAiDropAway,
  'settings:openUpdate': handleOpenUpdate,
  'settings:checkUpdates': handleCheckUpdates,
  'attach:open': handleAttachOpen,
  'attach:detach': handleAttachDetach,
  'attach:input': handleAttachInput,
  'attach:resize': handleAttachResize,
  'attach:fitHere': handleAttachFitHere,
  'attach:selectWindow': handleAttachSelectWindow,
  'attach:newWindow': handleAttachNewWindow,
  'attach:killWindow': handleAttachKillWindow,
  'attach:killSession': handleAttachKillSession,
  'attach:renameWindow': handleAttachRenameWindow,
  'attach:setJournal': handleAttachSetJournal,
  'attach:windowFolder': handleAttachWindowFolder,
  'attach:pasteImage': handleAttachPasteImage,
  'attach:dropImage': handleAttachDropImage,
  'attach:openLink': handleAttachOpenLink,
  'local:open': handleLocalOpen,
  'local:openOnHost': handleLocalOpenOnHost,
  'local:input': handleLocalInput,
  'local:resize': handleLocalResize,
  'local:close': handleLocalClose,
  'approvals:read': handleApprovalsRead,
  'approvals:answer': handleApprovalsAnswer,
  'folders:get': handleFoldersGet,
  'folders:set': handleFoldersSet,
  'folders:find': handleFoldersFind,
  'tasks:get': handleTasksGet,
  'tasks:prepare': handleTasksPrepare,
  'tasks:start': handleTasksStart,
  'tasks:forget': handleTasksForget,
  'secrets:take': handleSecretsTake,
  'secrets:prepare': handleSecretsPrepare,
  'secrets:send': handleSecretsSend,
  'secrets:drop': handleSecretsDrop,
} satisfies Partial<Record<IpcChannel, InvokeHandler>>;

const SEND_HANDLERS = {
  // The same as the Edit menu's paste role. The window is the sender's own (windowCommand).
  'window:paste': windowCommand('window:paste', (window) => {
    window.webContents.paste();
  }),
  'window:minimize': windowCommand('window:minimize', (window) => {
    window.minimize();
  }),
  'window:maximize': windowCommand('window:maximize', (window) => {
    // The contract calls it "maximize" but the control it backs is the titlebar's restore
    // toggle, which has to go both ways or the window gets stuck maximised.
    if (window.isMaximized()) {
      window.unmaximize();
    } else {
      window.maximize();
    }
  }),
  'window:close': windowCommand('window:close', (window) => {
    // `close()`, not `destroy()`: it is cancellable and runs the normal close path, which is
    // where the detach-vs-kill confirmation from DESIGN.md §4.3 will eventually live.
    window.close();
  }),
} satisfies Partial<Record<IpcChannel, SendHandler>>;

/**
 * `service` is a parameter so main can hand in the one whose state changes it forwards to
 * the renderer, and so a test can hand in one that reads a fixture instead of `~/.ssh`.
 */
export function registerIpcHandlers(
  service: HostService = createHostService(),
  appearance: AppearanceControl = memoryAppearance(),
  registry: AttachmentRegistry = new AttachmentRegistry(service, () => undefined),
  updates: UpdateControl = memoryUpdates(),
  onSessionMenu: (state: SessionMenuState) => void = () => undefined,
  clipboardPng: () => Promise<Buffer | null> = () => Promise.resolve(null),
  openLink: (url: URL, seen: boolean) => Promise<OpenLinkResult> = () => Promise.resolve('cancelled'),
  locals: LocalTerminals = new LocalTerminals(() => undefined, () => null),
  bridge: BridgeControl = memoryBridge(),
  ai: AiControl = memoryAi(),
  attention: AttentionControl = memoryAttention(),
  approvals: ApprovalControl = noApprovals(),
  dropToPng: (bytes: Buffer) => Buffer | null = () => null,
  folderLayouts: FolderLayoutControl = memoryFolderLayouts(),
  meter: MeterControl = memoryMeter(),
  tasks: TaskControl = noTasks(),
  secrets: SecretControl = noSecrets(),
): void {
  meterControl = meter;
  folderLayoutControl = folderLayouts;
  taskControl = tasks;
  secretControl = secrets;
  droppedToPng = dropToPng;
  approvalControl = approvals;
  attentionControl = attention;
  bridgeControl = bridge;
  aiControl = ai;
  localTerminals = locals;
  sessionMenu = onSessionMenu;
  readClipboardPng = clipboardPng;
  openLinkInBrowser = openLink;
  hosts = service;
  appearanceControl = appearance;
  updateControl = updates;
  attachments = registry;

  // Widened views: `satisfies` keeps the literal key types (which is what proves coverage
  // below), but a literal-keyed object cannot be indexed by the full channel union.
  const invokeHandlers: Partial<Record<IpcChannel, InvokeHandler>> = INVOKE_HANDLERS;
  const sendHandlers: Partial<Record<IpcChannel, SendHandler>> = SEND_HANDLERS;

  // Driven by the contract array rather than by the handler maps, so the registered set is
  // exactly what `src/shared/ipc.ts` declares — no more, no fewer.
  for (const channel of IPC_CHANNELS) {
    const invokeHandler = invokeHandlers[channel];
    if (invokeHandler !== undefined) {
      ipcMain.handle(channel, invokeHandler);
      continue;
    }

    const sendHandler = sendHandlers[channel];
    if (sendHandler !== undefined) {
      ipcMain.on(channel, sendHandler);
      continue;
    }

    // Unreachable while the assertions below compile; kept so that a contract edited without
    // a matching handler fails at startup rather than at first use.
    throw new Error(`IPC channel "${channel}" has no handler`);
  }
}

type HandledChannel = keyof typeof INVOKE_HANDLERS | keyof typeof SEND_HANDLERS;
type Assert<T extends true> = T;
/** `[T] extends [never]` rather than `T extends never`, which distributes and is always `never`. */
type IsNever<T> = [T] extends [never] ? true : false;

/** Build fails if a channel in `IPC_CHANNELS` has no handler. */
export type EveryContractChannelIsHandled = Assert<IsNever<Exclude<IpcChannel, HandledChannel>>>;
/** Build fails if a handler exists for a channel the contract does not declare. */
export type NoHandlerOutsideTheContract = Assert<IsNever<Exclude<HandledChannel, IpcChannel>>>;
/** Build fails if `CloseResolution` grows a member `isCloseResolution` does not test. */
export type EveryCloseResolutionIsChecked = Assert<
  IsNever<Exclude<CloseResolution, 'detach' | 'kill' | 'cancel'>>
>;
