/**
 * What the IPC handlers talk to: the host list from `~/.ssh/config`, and connections to the
 * hosts on it.
 *
 * The rule this file exists to enforce is that A CONNECTION CAN ONLY GO WHERE THE CONFIG
 * SAYS. `connect` takes the id of a host that `list` returned and nothing else; the address,
 * port, user and jump chain are looked up here, from the config as it was when the list was
 * shown. The renderer never supplies any of them, so a compromised renderer can ask for a
 * connection to a host the user already configured — and to nowhere else.
 */
import { readFile, stat } from 'node:fs/promises';
import { userInfo, homedir } from 'node:os';
import nodePath from 'node:path';
import type {
  AddHostResult,
  CloudResult,
  AdoptHostResult,
  EditHostResult,
  HostList,
  HostSort,
  PasteImageResult,
  HostStateEvent,
  HostStatus,
  NewHost,
  NewHostErrors,
  NewHostKey,
  NewHostPreview,
  ParsedHostResult,
  SessionListResult,
  SessionProblem,
  TaskAgent,
  UseDefaultKeyResult,
} from '../../shared/ipc.js';
import {
  appendKnownHost,
  checkNewHost,
  editableHosts,
  ownConfigHosts,
  hostBlock,
  hostBlockText,
  hostKeyFingerprint,
  needsInclude,
  parsePastedHost,
  rewriteHost,
  sshPaths,
  writeNewHost,
} from '../host-files.js';
import { readPaneReport, withAgentStatus, type PaneReport } from '../tmux/agent-status.js';
import { mayRunClaude, readClaudeAgents, type AgentReport } from '../tmux/claude-agents.js';
import { choiceKind, isShown, withAddedHost, type HostChoice } from '../host-choice.js';
import {
  agentStatusCommand,
  attachControlCommand,
  claudeAgentsCommand,
  listSessionsCommand,
  newSessionCommand,
  NO_SUCH_FOLDER_EXIT,
  newSessionInFolderCommand,
  sessionFolderInput,
  type SessionFolder,
  PASTED_IMAGE_NAME,
  readWindowCommand,
  savePastedImageCommand,
  sendPromptKeyCommand,
  taskCheckCommand,
  taskStartCommand,
  taskStartInput,
  type TaskStart,
  envCheckCommand,
  envCheckInput,
  type EnvLine,
  envSaveCommand,
  envSaveInput,
  sessionRenameCommand,
  type SessionName,
} from '../tmux/commands.js';
import { readCreateResult, readListResult, readWindowText, type RemoteResult, type WindowTextOutcome } from '../tmux/sessions.js';
import { folderSearchCommand, parseFoundFolders, type FolderSearch } from '../folder-search.js';
import type { PromptKey } from '../agents/approval-prompt.js';
import {
  diskConfigFiles,
  loadUserConfig,
  type ConfigEnvironment,
  type ConfigFiles,
  type ConfigTree,
} from './config-load.js';
import { keyFileNames, listHosts, resolveHost, type AgentChoice } from './config-resolve.js';
import { ConnectionManager, type Connector } from './connection-manager.js';
import { checkHostKey, parseKnownHosts, type KnownHostEntry } from './known-hosts.js';
import { proxyCommandEnvironment, startProxyCommand } from './proxy-command.js';
import { derivePublicKey, type KeyLoader } from './key-loader.js';
import { readPublicKeyFor } from './public-keys.js';
import { defaultKeysWithPub, namesNoKey, planRoute, withDefaultKeys } from './route.js';
import { awsCliCheck, awsRunner, awsTargetOf, runAws, type AwsRunner, type AwsTarget } from '../cloud/aws-instance.js';
import {
  ConnectFailure,
  openRoute,
  RemoteCommandFailure,
  type OpenConnection,
  type RemoteChannel,
  type RemoteChannelHandlers,
  type RemoteShell,
  type RemoteShellHandlers,
  type TransportDependencies,
  type UnknownHostKey,
} from './transport.js';

/** A command's raw answer, read by whoever asked for it, or why there is none. */
export type RemoteOutcome = { ok: true; result: RemoteResult } | { ok: false; problem: SessionProblem };
export type TaskCommandOutcome = RemoteOutcome;

export interface HostService {
  list(): Promise<HostList>;
  /** Saves which hosts to show (RTM F-12), keeping only aliases in the config now; resolves with the fresh list. */
  setShown(choice: HostChoice): Promise<HostList>;
  /** True when `id` is a host the last `list()` returned. The handlers' input validation. */
  knows(id: string): boolean;
  connect(id: string): void;
  disconnect(id: string): void;
  /**
   * The tmux sessions on a CONNECTED host. Never connects: a host the user has not asked to
   * connect to is never contacted for this.
   */
  listSessions(id: string): Promise<SessionListResult>;
  /** Starts a detached session, then lists again so the caller sees it. */
  createSession(id: string, name: SessionName, folder?: SessionFolder | null): Promise<SessionListResult>;
  /** Renames the session with tmux id `sessionId`; resolves with the fresh list. */
  setSessionName(id: string, sessionId: string, name: SessionName): Promise<SessionListResult>;
  /**
   * The last `lines` lines of one window (`@5`) on a CONNECTED host, as plain text, for the
   * agent bridge. Never connects. Reads only: `readWindowCommand`'s fixed template.
   */
  readWindow(id: string, windowId: string, lines: number): Promise<WindowTextOutcome>;
  /**
   * Presses ONE key in a window, for an approval card (RTM F-71). Never connects. Only
   * `sendPromptKeyCommand`'s fixed template: a digit or Esc. True once tmux took it.
   */
  sendPromptKey(id: string, windowId: string, key: PromptKey): Promise<boolean>;
  /** Agent tasks: looks at the folder, git, tmux and the agent. Never connects; changes nothing. */
  checkTask(id: string, name: SessionName, agent: TaskAgent, folder: SessionFolder): Promise<TaskCommandOutcome>;
  /** Agent tasks: runs the one start script (tmux/commands.ts). Never connects. */
  startTask(id: string, start: TaskStart): Promise<TaskCommandOutcome>;
  /** Folders on a CONNECTED host, for a Folder box. Never connects; reads names only. Null: could not tell. */
  findFolders(id: string, search: FolderSearch): Promise<string[] | null>;
  /** Send a secret: is `.env` in this folder safe to write, and which names are in it. Never connects; changes nothing. */
  checkEnvFile(id: string, folder: SessionFolder, names: readonly string[]): Promise<RemoteOutcome>;
  /** Send a secret: saves the lines, on stdin only (tmux/commands.ts). Never connects. */
  saveEnvFile(id: string, folder: SessionFolder, lines: readonly EnvLine[]): Promise<RemoteOutcome>;
  /**
   * Starts a tmux control-mode client for one session over the host's EXISTING connection
   * (phase 4). Never connects. `sessionId` must be a tmux id (`$3`); the command is
   * `attachControlCommand`'s fixed template.
   */
  /** Saves a pasted PNG on a connected host (savePastedImageCommand); answers its path there. */
  savePastedImage(id: string, png: Buffer, name: string): Promise<PasteImageResult>;
  openControl(
    id: string,
    sessionId: string,
    handlers: RemoteChannelHandlers,
  ): Promise<{ ok: true; channel: RemoteChannel } | { ok: false; problem: 'not-connected' | 'connection-lost' }>;
  /**
   * The terminal panel's host terminal (owner 2026-12-27): the user's login shell over the
   * host's EXISTING connection. Never connects. Takes a size and nothing else.
   */
  openShell(
    id: string,
    columns: number,
    rows: number,
    handlers: RemoteShellHandlers,
  ): Promise<{ ok: true; shell: RemoteShell } | { ok: false; problem: 'not-connected' | 'connection-lost' }>;
  /** Add host: what would be written, field errors, and whether the Include line is needed. Writes nothing. */
  previewNew(host: NewHost): Promise<NewHostPreview>;
  /** Add host: checks again against a fresh read of the config, then writes (host-files.ts). */
  addNew(host: NewHost): Promise<AddHostResult>;
  parsePasted(text: string): ParsedHostResult;
  /** RTM F-12b: the fields of a host belayterm added and can still edit, or null. */
  getEditable(id: string): Promise<NewHost | null>;
  /** Edit: the block that would replace the host's current one, or field errors. Writes nothing. */
  previewEdit(id: string, host: NewHost): Promise<NewHostPreview>;
  /** Edit: checks again against fresh files, asks, backs up belayterm.conf, rewrites one block. */
  saveEdit(id: string, host: NewHost): Promise<EditHostResult>;
  /** Removes a host belayterm added, the same way. */
  remove(id: string): Promise<EditHostResult>;
  /** "Make editable": copies the host's own block into belayterm.conf, after the user's yes. */
  adopt(id: string): Promise<AdoptHostResult>;
  /**
   * Only when the user asks: contacts the host (its ProxyCommand included) for the key
   * exchange alone and answers the unknown key's fingerprint, or null when there is none to
   * ask about (already trusted, changed, revoked, or the host could not be reached).
   */
  lookUpHostKey(id: string): Promise<NewHostKey | null>;
  /**
   * Records that key in ~/.ssh/known_hosts and connects, only if `fingerprint` is the one the
   * user was shown and the key is still unknown (not changed) against a fresh read.
   */
  trustHostKey(id: string, fingerprint: string): Promise<boolean>;
  /**
   * RTM F-06a, "Use my default key": for a host whose config names no key, after the user's
   * yes in main's own dialog, its default key files (those with a `.pub`) are loaded into the
   * agent on every connect, as named ones are (key-loader.ts). Then it connects.
   */
  useDefaultKey(id: string): Promise<UseDefaultKeyResult>;
  /** The computer woke from sleep: dropped connections being retried are tried now. */
  wake(): void;
  /** RTM F-65: per-host opt-in, then status, start and stop of its cloud server. */
  setCloudEnabled(id: string, enabled: boolean): Promise<HostList>;
  /** RTM F-12c: the user's own sidebar order, as listed ids. Unlisted ids are dropped. */
  setOrder(ids: readonly string[]): Promise<HostList>;
  setSort(sort: HostSort): Promise<HostList>;
  cloudStatus(id: string): Promise<CloudResult>;
  cloudStart(id: string): Promise<CloudResult>;
  cloudStop(id: string): Promise<CloudResult>;
  /** Closes every connection. Called on quit. */
  shutdown(): void;
}

/**
 * What the user is asked before belayterm writes to their SSH files. Main answers it with a
 * NATIVE dialog it owns (index.ts), so a page that has gone wrong cannot click it for them.
 */
export type WriteConfirmation =
  | { kind: 'add-host'; alias: string; text: string; addsInclude: boolean }
  | { kind: 'edit-host'; alias: string; before: string; text: string }
  | { kind: 'remove-host'; alias: string; before: string; alsoInOwnConfig: boolean }
  | { kind: 'adopt-host'; alias: string; text: string; addsInclude: boolean }
  | { kind: 'trust-key'; alias: string; server: string; keyType: string; fingerprint: string }
  /** Not a file write either: `files` are shown as `~/.ssh/…`, and loaded by `ssh-add` alone. */
  | { kind: 'use-default-key'; alias: string; files: string[] }
  /** Not a file write, but the same rule: only after the user's yes in main's own dialog. */
  | { kind: 'stop-server'; alias: string; connected: boolean };

export interface HostServiceOptions {
  /** Asks the user. Without one, nothing is ever written. */
  confirmWrite?: (request: WriteConfirmation) => Promise<boolean>;
  files?: ConfigFiles;
  environment?: ConfigEnvironment;
  /** Receives every state change. Main points this at the renderer. */
  notify?: (event: HostStateEvent) => void;
  transport?: Partial<TransportDependencies>;
  /** Replaces the SSH transport altogether. For tests of everything around it. */
  connector?: Connector;
  /** Loads keys the config names into the agent when it lacks them (macOS; key-loader.ts). */
  keyLoader?: KeyLoader;
  /**
   * The number of windows, across every connected host, that look as if they are waiting for
   * the user (DESIGN §5, phase 7b). Called when it changes. Main shows it as the app icon's
   * badge: something to notice, never something that interrupts.
   */
  onAwaiting?: (count: number) => void;
  /**
   * Every session listing of a connected host, as it arrives, for Needs attention
   * (attention.ts). Statuses only travel this way; nothing here is logged.
   */
  onListed?: (hostId: string, result: SessionListResult) => void;
  /**
   * Which hosts the user chose to show (RTM F-12), kept in belayterm's own preferences.
   * Without one, the choice lives in memory and starts unanswered.
   */
  hostChoice?: HostChoiceStore;
  /** Hosts with cloud Start/Stop switched on (RTM F-65). Without one, kept in memory, all off. */
  cloudHosts?: CloudHostsStore;
  /** Hosts the user said may use their default keys (RTM F-06a). Without one, kept in memory. */
  defaultKeyHosts?: CloudHostsStore;
  /** Runs the `aws` CLI. Replaced in tests; never a shell. */
  awsRunner?: AwsRunner;
  /** The user's own sidebar order, as aliases (RTM F-12c). Without one, kept in memory. */
  hostOrder?: CloudHostsStore;
  /** The sidebar's sort (RTM F-12c). Without one, kept in memory, 'own'. */
  hostSort?: { get(): HostSort; set(sort: HostSort): void };
}

/**
 * The hosts in the user's own order: those in `order` first, as placed there, then the rest
 * in config order. A name in `order` that is no longer a host is passed over.
 */
export function inUserOrder<T extends { alias: string }>(hosts: readonly T[], order: readonly string[]): T[] {
  const place = new Map(order.map((alias, index) => [alias, index]));
  return hosts
    .map((host, index) => ({ host, rank: place.get(host.alias) ?? order.length + index }))
    .sort((a, b) => a.rank - b.rank)
    .map((entry) => entry.host);
}

export interface CloudHostsStore {
  get(): string[];
  set(aliases: string[]): void;
}

function memoryCloudHosts(): CloudHostsStore {
  let aliases: string[] = [];
  return {
    get: () => aliases,
    set: (next) => {
      aliases = next;
    },
  };
}

/** Where the host choice is kept. Main backs it with preferences.json. */
export interface HostChoiceStore {
  get(): HostChoice | null;
  set(choice: HostChoice): void;
}

function memoryHostChoice(): HostChoiceStore {
  let current: HostChoice | null = null;
  return {
    get: () => current,
    set: (choice) => {
      current = choice;
    },
  };
}

/** How many of a listing's windows look as if they are waiting for the user. */
function awaitingIn(result: SessionListResult): number {
  if (!result.ok) {
    return 0;
  }
  return result.sessions.reduce(
    (total, session) => total + session.windowStatuses.filter((window) => window.status === 'awaiting-you').length,
    0,
  );
}

/** The longest id worth looking up. Anything longer is not something `list()` produced. */
const MAX_HOST_ID_LENGTH = 255;

/** Narrows an untrusted IPC argument to something that could be a host id. No lookup yet. */
export function parseHostId(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HOST_ID_LENGTH) {
    return null;
  }
  return value;
}

function localUserName(): string {
  try {
    return userInfo().username;
  } catch {
    // os.userInfo() throws when the uid has no passwd entry, as in some containers.
    return process.env['USER'] ?? process.env['USERNAME'] ?? '';
  }
}

export function processEnvironment(): ConfigEnvironment {
  return {
    homeDir: homedir(),
    localUser: localUserName(),
    env: process.env,
    path: nodePath,
  };
}

/**
 * Where the agent is. `$SSH_AUTH_SOCK` everywhere; on Windows, where that variable is rarely
 * set, the named pipe the built-in OpenSSH agent service listens on.
 */
export function agentSocketFor(
  choice: AgentChoice,
  env: Readonly<Record<string, string | undefined>>,
  platform: NodeJS.Platform,
): string | null {
  if (choice.kind === 'none') {
    return null;
  }
  if (choice.kind === 'socket') {
    return choice.path;
  }
  const fromEnvironment = env['SSH_AUTH_SOCK'];
  if (fromEnvironment !== undefined && fromEnvironment !== '') {
    return fromEnvironment;
  }
  return platform === 'win32' ? '\\\\.\\pipe\\openssh-ssh-agent' : null;
}

/** The user's file, then the system's — the same places `ssh` looks by default. */
export function knownHostsPaths(environment: ConfigEnvironment, platform: NodeJS.Platform): string[] {
  const { path, homeDir, env } = environment;
  const system =
    platform === 'win32'
      ? path.join(env['PROGRAMDATA'] ?? 'C:\\ProgramData', 'ssh')
      : path.join(path.sep, 'etc', 'ssh');
  return [
    path.join(homeDir, '.ssh', 'known_hosts'),
    path.join(homeDir, '.ssh', 'known_hosts2'),
    path.join(system, 'ssh_known_hosts'),
    path.join(system, 'ssh_known_hosts2'),
  ];
}

/**
 * Far beyond any real known_hosts (about 100 bytes a line). A larger file is skipped, which —
 * like a missing one — can only make a host LESS trusted; read whole, it would stall the
 * process that holds every connection. (Security review, 2026-12-22.)
 */
export const MAX_KNOWN_HOSTS_BYTES = 8 * 1024 * 1024;

/** Exported for its test: the size cap is only observable here. */
export async function readKnownHosts(paths: readonly string[]): Promise<KnownHostEntry[]> {
  const entries: KnownHostEntry[] = [];
  for (const file of paths) {
    try {
      if ((await stat(file)).size > MAX_KNOWN_HOSTS_BYTES) {
        continue;
      }
      entries.push(...parseKnownHosts(await readFile(file, 'utf8')));
    } catch {
      // A file that is not there contributes nothing, which can only make a host LESS trusted.
    }
  }
  return entries;
}

/** A transport failure, as a problem the renderer has words for. Anything else is a bug: reported, not forwarded. */
function problemOf(error: unknown): SessionProblem {
  if (error instanceof RemoteCommandFailure) {
    return error.problem === 'output-too-large' ? 'unreadable-output' : error.problem;
  }
  return 'tmux-failed';
}

/**
 * How long a host that could not answer is left alone. An older Claude Code takes a second or two
 * of the server's processor to say "unknown option", too much to spend every few seconds.
 */
export const ASK_CLAUDE_AGAIN_MS = 10 * 60_000;
/** After no answer at all (a slow server, a hiccup), which says nothing about its version. */
export const ASK_CLAUDE_RETRY_MS = 60_000;
/** The session list waits for this answer, so not for long. It normally takes under a second. */
const ASK_CLAUDE_TIMEOUT_MS = 5_000;
/** Per connection, so a reconnect asks again. */
const claudeSilentUntil = new WeakMap<OpenConnection, number>();

/** What the Claude Code sessions on this host say of themselves; empty when that cannot be known. */
async function askClaude(connection: OpenConnection, report: PaneReport | null): Promise<ReadonlyMap<string, AgentReport>> {
  if (report === null || !mayRunClaude(report) || Date.now() < (claudeSilentUntil.get(connection) ?? 0)) {
    return new Map();
  }
  let quietFor = ASK_CLAUDE_AGAIN_MS;
  try {
    // No input: this is the call that takes a time limit.
    const answer = readClaudeAgents(await connection.runWithInput(claudeAgentsCommand(), Buffer.alloc(0), ASK_CLAUDE_TIMEOUT_MS));
    if (answer !== null) {
      return answer;
    }
  } catch {
    quietFor = ASK_CLAUDE_RETRY_MS;
  }
  claudeSilentUntil.set(connection, Date.now() + quietFor);
  return new Map();
}

async function listOn(connection: OpenConnection): Promise<SessionListResult> {
  let listed: SessionListResult;
  try {
    listed = readListResult(await connection.run(listSessionsCommand()));
  } catch (error) {
    return { ok: false, problem: problemOf(error) };
  }
  if (!listed.ok || listed.sessions.length === 0) {
    return listed;
  }
  // Statuses are hints on top of the list: if they cannot be read, the list still stands,
  // with no hints rather than old or invented ones (DESIGN §5).
  let report: PaneReport | null = null;
  try {
    report = readPaneReport(await connection.run(agentStatusCommand()));
  } catch {
    report = null;
  }
  return { ok: true, sessions: withAgentStatus(listed.sessions, report, await askClaude(connection, report)) };
}

/** Long enough for a large screenshot over a slow link; a picture that takes longer is not coming. */
const PASTE_TIMEOUT_MS = 120_000;
/** Entering a folder and starting tmux: as quick as a plain new-session; generous for a slow link. */
const FOLDER_SESSION_TIMEOUT_MS = 30_000;
/** The check waits for the user's own shell to start, which with some setups takes seconds. */
const TASK_CHECK_TIMEOUT_MS = 30_000;
/** Checking out a large project into its own folder takes a while. */
const TASK_START_TIMEOUT_MS = 180_000;
/** One small file, read or written; generous for a slow link. */
/** A box that is typed into: an answer later than this is no use to it. */
const FIND_FOLDERS_TIMEOUT_MS = 10_000;
const ENV_TIMEOUT_MS = 30_000;

/**
 * The path the host printed for a pasted picture: absolute, ending in the name main made, and
 * free of control characters, since it is typed into a terminal next.
 */
export function isPastedImagePath(path: string, name: string): boolean {
  return (
    path.startsWith('/') &&
    path.length <= 4096 &&
    path.endsWith(`/.belayterm/pastes/${name}.png`) &&
    // Control characters, C0 and C1, and DEL: none may reach a terminal from a host.
    ![...path].some((char) => { const code = char.charCodeAt(0); return code < 0x20 || (code >= 0x7f && code <= 0x9f); })
  );
}

export function createHostService(options: HostServiceOptions = {}): HostService {
  const hostChoice = options.hostChoice ?? memoryHostChoice();
  const files = options.files ?? diskConfigFiles;
  const environment = options.environment ?? processEnvironment();
  const notify = options.notify ?? ((): void => undefined);

  const transport: TransportDependencies = {
    loadKnownHosts: () => readKnownHosts(knownHostsPaths(environment, process.platform)),
    agentSocket: (choice) => agentSocketFor(choice, environment.env, process.platform),
    readPublicKey: readPublicKeyFor,
    proxyEnvironment: () => proxyCommandEnvironment(),
    startProxy: startProxyCommand,
    localUser: environment.localUser,
    homeDir: environment.homeDir,
    readyTimeoutMs: 15_000,
    ...(options.keyLoader === undefined ? {} : { loadKeys: options.keyLoader }),
    // The loader's own (the same ssh-keygen step) when there is one. Windows' OpenSSH lives
    // elsewhere and is untested; there a .pem keeps the agent's order.
    ...(options.keyLoader !== undefined
      ? { publicKeyOf: options.keyLoader.publicKeyOf.bind(options.keyLoader) }
      : process.platform === 'win32'
        ? {}
        : { publicKeyOf: (file: string, signal: AbortSignal) => derivePublicKey(file, signal, environment.homeDir) }),
    ...options.transport,
  };

  /** The config as of the last `list()`: what the user is looking at. */
  let tree: ConfigTree = { entries: [] };
  let known = new Set<string>();

  const defaultKeyHosts = options.defaultKeyHosts ?? memoryCloudHosts();
  const defaultKeysFound = (): Promise<string[]> => defaultKeysWithPub(environment.homeDir, (file) => transport.readPublicKey(file));

  const dial: Connector =
    options.connector ??
    (async (id, signal) => {
      const allowed = new Set(defaultKeyHosts.get());
      // RTM F-06a: only for a host the user said yes for, and only while its config names no key.
      const defaults = allowed.size > 0 ? await defaultKeysFound() : [];
      const plan = planRoute(id, (name) => {
        const host = resolveHost(tree, name, environment);
        return allowed.has(name) ? withDefaultKeys(host, defaults) : host;
      });
      if (!plan.ok) {
        return Promise.reject(new ConnectFailure('failed', plan.reason, plan.failedHop));
      }
      return openRoute(plan.hops, transport, signal);
    });

  const connector: Connector = (id, signal) => {
    unknownKeys.delete(id);
    return dial(id, signal);
  };
  /** Per host, the unknown key the user last looked up. In memory only; gone on quit. */
  const unknownKeys = new Map<string, UnknownHostKey>();
  const paths = sshPaths(environment.homeDir);
  const confirmWrite = options.confirmWrite ?? ((): Promise<boolean> => Promise.resolve(false));
  const cloudHosts = options.cloudHosts ?? memoryCloudHosts();
  const hostOrder = options.hostOrder ?? memoryCloudHosts();
  let sortInMemory: HostSort = 'own';
  const hostSort = options.hostSort ?? {
    get: () => sortInMemory,
    set: (sort: HostSort) => {
      sortInMemory = sort;
    },
  };
  const runAwsCli = options.awsRunner ?? awsRunner(() => proxyCommandEnvironment());
  const awsCliFound = awsCliCheck(runAwsCli);
  /** The instance a listed host reaches, from its config as of the last list(). */
  const awsTarget = (id: string): AwsTarget | null => {
    if (!known.has(id)) {
      return null;
    }
    const host = resolveHost(tree, id, environment);
    return awsTargetOf(host.proxyCommand, host.hostName);
  };
  /** Only a cloud host the user switched on; anything else is refused before `aws` runs. */
  const enabledTarget = (id: string): AwsTarget | null =>
    cloudHosts.get().includes(id) ? awsTarget(id) : null;

  /** A host in use: renaming or removing it would leave a connection to a name that is gone. */
  const inUse = (id: string): boolean => {
    const { state } = manager.status(id);
    return state === 'connected' || state === 'connecting';
  };
  /** Checks an edit of `id` against a fresh read: the others' names are taken, its own is not. */
  const checkEdit = async (id: string, host: NewHost): Promise<NewHostErrors> => {
    const taken = new Set([...(await freshAliases()).aliases].filter((alias) => alias.toLowerCase() !== id.toLowerCase()));
    return checkNewHost(host, taken);
  };
  /** The host choice, with a renamed or removed host's alias carried over or dropped. */
  const carryOverInChoice = (from: string, to: string | null): void => {
    const choice = hostChoice.get();
    if (choice !== null && 'aliases' in choice && choice.aliases.includes(from)) {
      const aliases = choice.aliases.filter((alias) => alias !== from);
      hostChoice.set({ aliases: to === null ? aliases : [...aliases, to] });
    }
    // A renamed host keeps its place in the user's order; a removed one leaves it.
    const order = hostOrder.get();
    if (order.includes(from)) {
      hostOrder.set(to === null ? order.filter((alias) => alias !== from) : order.map((alias) => (alias === from ? to : alias)));
    }
  };

  /** Every alias in the config as it is on disk now, not as of the last list(). */
  const freshAliases = async (): Promise<{ aliases: Set<string>; problem: string | null }> => {
    const loaded = await loadUserConfig(files, environment);
    return { aliases: new Set(listHosts(loaded.tree, environment).map((host) => host.alias)), problem: loaded.problem };
  };

  /** Per host, from its latest listing. A host that is not connected claims nothing. */
  const awaiting = new Map<string, number>();
  let awaitingTotal = 0;
  const setAwaiting = (id: string, count: number): void => {
    if (count === 0) {
      awaiting.delete(id);
    } else {
      awaiting.set(id, count);
    }
    const total = [...awaiting.values()].reduce((sum, each) => sum + each, 0);
    if (total !== awaitingTotal) {
      awaitingTotal = total;
      options.onAwaiting?.(total);
    }
  };
  const listed = async (id: string, pending: Promise<SessionListResult>): Promise<SessionListResult> => {
    const result = await pending;
    // A listing that failed is no evidence either way: the host's count goes, not stays.
    const connected = manager.connection(id) !== null;
    setAwaiting(id, connected ? awaitingIn(result) : 0);
    if (connected) {
      options.onListed?.(id, result);
    }
    return result;
  };

  const manager = new ConnectionManager(connector, (id: string, status: HostStatus) => {
    if (status.state !== 'connected') {
      setAwaiting(id, 0);
    }
    notify({ id, ...status });
  });

  return {
    async list() {
      const loaded = await loadUserConfig(files, environment);
      tree = loaded.tree;
      const hosts = inUserOrder(listHosts(tree, environment), hostOrder.get());
      known = new Set(hosts.map((host) => host.alias));

      // A host edited out of the config must not keep a connection nobody can see or close.
      for (const id of manager.ids()) {
        if (!known.has(id)) {
          manager.forget(id);
          setAwaiting(id, 0);
        }
      }

      const choice = hostChoice.get();
      const editable = await editableHosts(paths).catch(() => new Map<string, NewHost>());
      const own = await ownConfigHosts(paths).catch(() => ({ named: new Set<string>(), copyable: new Map<string, NewHost>() }));
      const cloudOn = new Set(cloudHosts.get());
      const targets = new Map(hosts.map((host) => [host.alias, awsTargetOf(host.proxyCommand, host.hostName)]));
      // Only asked when there is a cloud host: nobody else's list should start a program.
      const cliFound = [...targets.values()].some((target) => target !== null) ? await awsCliFound() : false;
      return {
        configProblem: loaded.problem,
        choice: choiceKind(choice),
        sort: hostSort.get(),
        hosts: hosts.map((host) => ({
          // The alias is the id: it is what the user knows the host by, it is unique within
          // a config, and it survives a reload. It is still only ever LOOKED UP, never dialled.
          id: host.alias,
          alias: host.alias,
          address: host.hostName,
          skippedMatch: host.skippedMatch,
          user: host.user,
          port: host.port,
          jumpHosts: (host.proxyJump ?? []).map((hop) => hop.host),
          usesProxyCommand: host.proxyCommand !== null,
          keyFiles: keyFileNames(host),
          shown: isShown(choice, host.alias),
          editable: editable.has(host.alias),
          adoptable: !editable.has(host.alias) && own.copyable.has(host.alias),
          alsoInOwnConfig: editable.has(host.alias) && own.named.has(host.alias),
          cloud:
            targets.get(host.alias) == null
              ? null
              : { provider: 'aws' as const, enabled: cloudOn.has(host.alias), cliFound },
          ...manager.status(host.alias),
        })),
      };
    },
    async setShown(choice) {
      // Only aliases that are in the config now are kept: a name that is not a host has no
      // business in the list, and must not quietly show a host added later under it.
      const current = (await freshAliases()).aliases;
      hostChoice.set('all' in choice ? choice : { aliases: choice.aliases.filter((alias) => current.has(alias)) });
      return this.list();
    },
    knows: (id) => known.has(id),
    connect(id) {
      if (known.has(id)) {
        manager.connect(id);
      }
    },
    disconnect(id) {
      if (known.has(id)) {
        manager.disconnect(id);
      }
    },
    async listSessions(id) {
      const connection = known.has(id) ? manager.connection(id) : null;
      return connection === null ? { ok: false, problem: 'not-connected' } : listed(id, listOn(connection));
    },
    async createSession(id, name, folder = null) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        const created = readCreateResult(
          await (folder === null
            ? connection.run(newSessionCommand(name))
            : connection.runWithInput(newSessionInFolderCommand(name), sessionFolderInput(folder), FOLDER_SESSION_TIMEOUT_MS)),
        );
        if (!created.ok) {
          return created;
        }
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
      return listed(id, listOn(connection));
    },
    async setSessionName(id, sessionId, name) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        // Same outcomes as new-session: tmux says "duplicate session: NAME" for a taken name.
        const renamed = readCreateResult(await connection.run(sessionRenameCommand(sessionId, name)));
        if (!renamed.ok) {
          return renamed;
        }
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
      return listed(id, listOn(connection));
    },
    async readWindow(id, windowId, lines) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return readWindowText(await connection.run(readWindowCommand(windowId, lines)), lines);
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
    },
    async sendPromptKey(id, windowId, key) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return false;
      }
      try {
        return (await connection.run(sendPromptKeyCommand(windowId, key))).code === 0;
      } catch {
        return false;
      }
    },
    async checkTask(id, name, agent, folder) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return { ok: true, result: await connection.runWithInput(taskCheckCommand(name, agent), sessionFolderInput(folder), TASK_CHECK_TIMEOUT_MS) };
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
    },
    async startTask(id, start) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return { ok: true, result: await connection.runWithInput(taskStartCommand(start.name), taskStartInput(start), TASK_START_TIMEOUT_MS) };
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
    },
    async findFolders(id, search) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return null;
      }
      const { command, input } = folderSearchCommand(search);
      try {
        const result = await connection.runWithInput(command, input, FIND_FOLDERS_TIMEOUT_MS);
        // No such folder is an answer too: nothing is in it.
        return result.code === 0 ? parseFoundFolders(search, result.stdout) : result.code === NO_SUCH_FOLDER_EXIT ? [] : null;
      } catch {
        return null;
      }
    },
    async checkEnvFile(id, folder, names) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return { ok: true, result: await connection.runWithInput(envCheckCommand(), envCheckInput(folder, names), ENV_TIMEOUT_MS) };
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
    },
    async saveEnvFile(id, folder, lines) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return { ok: true, result: await connection.runWithInput(envSaveCommand(), envSaveInput(folder, lines), ENV_TIMEOUT_MS) };
      } catch (error) {
        return { ok: false, problem: problemOf(error) };
      }
    },
    async savePastedImage(id, png, name) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      if (!PASTED_IMAGE_NAME.test(name)) {
        return { ok: false, problem: 'failed' };
      }
      try {
        const result = await connection.runWithInput(savePastedImageCommand(name), png, PASTE_TIMEOUT_MS);
        const path = result.stdout;
        // Only a path that ends in the name main made, with nothing a terminal would act on.
        return result.code === 0 && isPastedImagePath(path, name) ? { ok: true, path } : { ok: false, problem: 'failed' };
      } catch {
        return { ok: false, problem: 'failed' };
      }
    },
    async openControl(id, sessionId, handlers) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return { ok: true, channel: await connection.openChannel(attachControlCommand(sessionId), handlers) };
      } catch {
        return { ok: false, problem: 'connection-lost' };
      }
    },
    async openShell(id, columns, rows, handlers) {
      const connection = known.has(id) ? manager.connection(id) : null;
      if (connection === null) {
        return { ok: false, problem: 'not-connected' };
      }
      try {
        return { ok: true, shell: await connection.openShell(columns, rows, handlers) };
      } catch {
        return { ok: false, problem: 'connection-lost' };
      }
    },
    async previewNew(host) {
      const errors = checkNewHost(host, (await freshAliases()).aliases);
      if (Object.keys(errors).length > 0) {
        return { ok: false, errors };
      }
      return { ok: true, text: hostBlock(host), addsInclude: await needsInclude(paths).catch(() => true) };
    },
    async addNew(host) {
      const fresh = await freshAliases();
      if (fresh.problem === 'unsafe-permissions') {
        // ssh would refuse this config; adding to it would only hide that.
        return { ok: false, problem: 'config-unsafe' };
      }
      const errors = checkNewHost(host, fresh.aliases);
      if (Object.keys(errors).length > 0) {
        return { ok: false, errors };
      }
      const addsInclude = await needsInclude(paths).catch(() => true);
      if (!(await confirmWrite({ kind: 'add-host', alias: host.alias, text: hostBlock(host), addsInclude }))) {
        return { ok: false, problem: 'cancelled' };
      }
      try {
        const written = await writeNewHost(paths, host);
        hostChoice.set(withAddedHost(hostChoice.get(), host.alias));
        return { ok: true, ...written };
      } catch {
        return { ok: false, problem: 'write-failed' };
      }
    },
    async adopt(id) {
      if (!known.has(id)) {
        return { ok: false, problem: 'not-adoptable' };
      }
      const fresh = await freshAliases();
      if (fresh.problem === 'unsafe-permissions') {
        return { ok: false, problem: 'config-unsafe' };
      }
      // Read again now: what is copied is the file as it is, not as it was when listed.
      const own = await ownConfigHosts(paths).catch(() => null);
      const host = own?.copyable.get(id);
      if (host === undefined || (await editableHosts(paths).catch(() => new Map())).has(id)) {
        return { ok: false, problem: 'not-adoptable' };
      }
      const addsInclude = await needsInclude(paths).catch(() => true);
      if (!(await confirmWrite({ kind: 'adopt-host', alias: id, text: hostBlock(host), addsInclude }))) {
        return { ok: false, problem: 'cancelled' };
      }
      try {
        await writeNewHost(paths, host);
        return { ok: true };
      } catch {
        return { ok: false, problem: 'write-failed' };
      }
    },
    parsePasted: (text) => parsePastedHost(text),
    async getEditable(id) {
      return known.has(id) ? ((await editableHosts(paths).catch(() => null))?.get(id) ?? null) : null;
    },
    async previewEdit(id, host) {
      const errors = await checkEdit(id, host);
      if (Object.keys(errors).length > 0) {
        return { ok: false, errors };
      }
      return { ok: true, text: hostBlock(host), addsInclude: false };
    },
    async saveEdit(id, host) {
      const before = known.has(id) ? await hostBlockText(paths, id).catch(() => null) : null;
      if (before === null || !(await editableHosts(paths).catch(() => new Map())).has(id)) {
        return { ok: false, problem: 'not-editable' };
      }
      const errors = await checkEdit(id, host);
      if (Object.keys(errors).length > 0) {
        return { ok: false, errors };
      }
      if (host.alias !== id && inUse(id)) {
        return { ok: false, problem: 'connected' };
      }
      if (!(await confirmWrite({ kind: 'edit-host', alias: id, before, text: hostBlock(host) }))) {
        return { ok: false, problem: 'cancelled' };
      }
      try {
        await rewriteHost(paths, id, host);
      } catch {
        return { ok: false, problem: 'write-failed' };
      }
      if (host.alias !== id) {
        carryOverInChoice(id, host.alias);
      }
      return { ok: true };
    },
    async remove(id) {
      const before = known.has(id) ? await hostBlockText(paths, id).catch(() => null) : null;
      if (before === null || !(await editableHosts(paths).catch(() => new Map())).has(id)) {
        return { ok: false, problem: 'not-editable' };
      }
      if (inUse(id)) {
        return { ok: false, problem: 'connected' };
      }
      const fallback = (await ownConfigHosts(paths).catch(() => null))?.named.has(id) ?? false;
      if (!(await confirmWrite({ kind: 'remove-host', alias: id, before, alsoInOwnConfig: fallback }))) {
        return { ok: false, problem: 'cancelled' };
      }
      try {
        await rewriteHost(paths, id, null);
      } catch {
        return { ok: false, problem: 'write-failed' };
      }
      carryOverInChoice(id, null);
      return { ok: true };
    },
    async lookUpHostKey(id) {
      if (!known.has(id) || options.connector !== undefined) {
        return null;
      }
      const plan = planRoute(id, (name) => resolveHost(tree, name, environment));
      if (!plan.ok) {
        return null;
      }
      const controller = new AbortController();
      try {
        // Succeeds only if the key turned out to be on record after all; then nothing to ask.
        (await openRoute(plan.hops, transport, controller.signal, true)).close();
        return null;
      } catch (error) {
        if (!(error instanceof ConnectFailure) || error.unknownHostKey === null) {
          return null;
        }
        unknownKeys.set(id, error.unknownHostKey);
        return { fingerprint: hostKeyFingerprint(error.unknownHostKey.key), keyType: error.unknownHostKey.keyType };
      }
    },
    async trustHostKey(id, fingerprint) {
      const key = known.has(id) ? unknownKeys.get(id) : undefined;
      if (key === undefined || hostKeyFingerprint(key.key) !== fingerprint) {
        return false;
      }
      // Against the files as they are now: a key that turned "changed" meanwhile is never written.
      const verdict = checkHostKey(await transport.loadKnownHosts(), key.hostName, key.port, {
        keyType: key.keyType,
        key: key.key,
      });
      if (verdict !== 'unknown') {
        unknownKeys.delete(id);
        return verdict === 'trusted';
      }
      const server = key.port === 22 ? key.hostName : `${key.hostName} port ${String(key.port)}`;
      if (!(await confirmWrite({ kind: 'trust-key', alias: id, server, keyType: key.keyType, fingerprint }))) {
        return false;
      }
      // The user may have taken a while: the key must still be the one being asked about.
      if (unknownKeys.get(id) !== key) {
        return false;
      }
      try {
        await appendKnownHost(paths, key.hostName, key.port, key.keyType, key.key);
      } catch {
        return false;
      }
      unknownKeys.delete(id);
      manager.connect(id);
      return true;
    },
    async useDefaultKey(id) {
      if (!known.has(id) || !namesNoKey(resolveHost(tree, id, environment))) {
        return { ok: false, problem: 'not-eligible' };
      }
      if (options.keyLoader === undefined) {
        return { ok: false, problem: 'cannot-load' };
      }
      const files = await defaultKeysFound();
      if (files.length === 0) {
        return { ok: false, problem: 'no-default-key' };
      }
      const shown = files.map((file) => `~/.ssh/${nodePath.basename(file)}`);
      if (!(await confirmWrite({ kind: 'use-default-key', alias: id, files: shown }))) {
        return { ok: false, problem: 'cancelled' };
      }
      defaultKeyHosts.set([...defaultKeyHosts.get().filter((alias) => alias !== id), id]);
      manager.connect(id);
      return { ok: true };
    },
    wake() {
      manager.wake();
    },
    async setCloudEnabled(id, enabled) {
      // Only a host that is a cloud server can be switched on; switching off always works.
      const others = cloudHosts.get().filter((alias) => alias !== id);
      cloudHosts.set(enabled && awsTarget(id) !== null ? [...others, id] : others);
      return this.list();
    },
    async setOrder(ids) {
      // Only names that are hosts now, each once: the stored order is never a list of guesses.
      hostOrder.set([...new Set(ids)].filter((id) => known.has(id)));
      return this.list();
    },
    async setSort(sort) {
      hostSort.set(sort);
      return this.list();
    },
    async cloudStatus(id) {
      const target = enabledTarget(id);
      return target === null ? { ok: false, problem: 'not-enabled' } : runAws(runAwsCli, 'status', target);
    },
    async cloudStart(id) {
      const target = enabledTarget(id);
      return target === null ? { ok: false, problem: 'not-enabled' } : runAws(runAwsCli, 'start', target);
    },
    async cloudStop(id): Promise<CloudResult> {
      const target = enabledTarget(id);
      if (target === null) {
        return { ok: false, problem: 'not-enabled' };
      }
      const connected = manager.status(id).state !== 'idle';
      if (!(await confirmWrite({ kind: 'stop-server', alias: id, connected }))) {
        return { ok: false, problem: 'cancelled' };
      }
      // Dropped first, by the user's choice: otherwise the stop looks like a lost connection
      // and belayterm spends fifteen minutes trying to reconnect to a server that is off.
      if (connected) {
        manager.disconnect(id);
      }
      return runAws(runAwsCli, 'stop', target);
    },
    shutdown() {
      manager.disconnectAll();
    },
  };
}
