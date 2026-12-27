/**
 * The only file that opens an SSH connection.
 *
 * What it will and will not do, so that an auditor has one place to read (README: "read the
 * IPC surface if you are handling production access" — this is what sits behind it):
 *
 *  - Authenticates with the SSH AGENT and nothing else. No password, no keyboard-interactive,
 *    and no private key file is opened: this module never holds key material, so there is
 *    none for it to leak (CLAUDE.md security rules 1 and 2). The `.pub` half of a configured
 *    IdentityFile is read only to ask the agent for that key first, as `ssh` does.
 *  - Runs a host's ProxyCommand, when its config has one, through proxy-command.ts — and
 *    still verifies the host key of whatever answers at the other end.
 *  - Verifies every host key, on every hop, against the user's known_hosts, and has no path
 *    that accepts a key that is not on record (rule 5). `ssh2` AUTO-ACCEPTS any host key when
 *    `hostVerifier` is omitted; `test/main/ssh-transport-posture.test.ts` exists to fail if
 *    the verifier ever goes missing.
 *  - Never forwards the agent to the remote side.
 *  - Runs a remote command only through `run`, which accepts a `RemoteCommand` — a type that
 *    only src/main/tmux/commands.ts can produce, from fixed templates. No pty, and the output
 *    is size-capped and kept in main. The one long-lived command, the tmux control-mode
 *    client, goes through `openChannel` and the same single `exec`.
 *  - Opens an interactive shell in exactly one place, `openShell`, for the terminal panel's
 *    host terminals (owner 2026-12-27): the user's own login shell on a host they connected,
 *    which they then type into, as `ssh host` would give them. belayterm names no command,
 *    folder or environment for it; it asks for a terminal of a size, and nothing else. No
 *    agent forwarding and no X11 on it either.
 *  - Never logs, and never lets a library error message out. `ssh2` errors embed addresses
 *    and usernames; they are reduced to an enumerated reason before they leave this file.
 */
import ssh2, {
  Client,
  type ClientChannel,
  type ConnectConfig,
  type IdentityCallback,
  type ParsedKey,
  type SignCallback,
  type SigningRequestOptions,
} from 'ssh2';
import type { Duplex } from 'node:stream';
import type { HostStateReason, HostStatus } from '../../shared/ipc.js';
import type { AgentChoice } from './config-resolve.js';
import {
  checkHostKey,
  keyTypeOfBlob,
  preferredHostKeyAlgorithms,
  type HostKeyVerdict,
  type KnownHostEntry,
} from './known-hosts.js';
import type { KeyLoader } from './key-loader.js';
import { expandProxyCommand, type ProxyProcess } from './proxy-command.js';
import type { RouteHop } from './route.js';
import type { RemoteCommand } from '../tmux/commands.js';
import type { RemoteResult } from '../tmux/sessions.js';

/*
 * Default import, then destructure: Node's ESM loader exposes only the CommonJS exports its
 * static analysis finds, and `BaseAgent`/`createAgent` are not among them (verified
 * 2026-12-22 on ssh2 2.0.0: a named import is a SyntaxError at load). `Client` is.
 */
const { BaseAgent, createAgent } = ssh2;

type AgentKey = string | Buffer | ParsedKey;

function blobOf(key: unknown): Buffer | null {
  if (Buffer.isBuffer(key)) {
    return key;
  }
  if (typeof key === 'object' && key !== null && typeof (key as ParsedKey).getPublicSSH === 'function') {
    return (key as ParsedKey).getPublicSSH();
  }
  return null;
}

/**
 * The agent's keys in the order to offer them: those the config names first — what `ssh`
 * does — and, with `IdentitiesOnly`, only those. With nothing named, or no `.pub` to name
 * them by, the agent's own order stands.
 */
export function orderAgentKeys<K>(
  keys: readonly K[],
  wanted: readonly Buffer[],
  identitiesOnly: boolean,
): { keys: K[]; matched: number } {
  const matches = keys.filter((key) => {
    const blob = blobOf(key);
    return blob !== null && wanted.some((candidate) => candidate.equals(blob));
  });
  const rest = keys.filter((key) => !matches.includes(key));
  return {
    keys: identitiesOnly && wanted.length > 0 ? matches : [...matches, ...rest],
    matched: matches.length,
  };
}

/** The public halves of the keys the agent at `socket` holds; none if it cannot be asked. */
function agentKeyBlobs(socket: string): Promise<Buffer[]> {
  return new Promise((resolve) => {
    createAgent(socket).getIdentities((error, keys) => {
      if (error || keys === undefined) {
        resolve([]);
        return;
      }
      resolve(keys.map((key) => blobOf(key)).filter((blob): blob is Buffer => blob !== null));
    });
  });
}

/** The system agent, asked for the configured key first. Signing goes straight through. */
/**
 * Holds nothing and signs nothing: the agent for a server with no key on record. Its verifier
 * says no before authentication starts, so this is never asked; it exists so that even a
 * library bug could offer that server no key at all.
 */
class EmptyAgent extends BaseAgent {
  getIdentities(callback: IdentityCallback): void {
    callback(null, []);
  }

  sign(_key: ParsedKey, _data: Buffer, _options: SigningRequestOptions | SignCallback, callback?: SignCallback): void {
    const done = typeof _options === 'function' ? _options : callback;
    done?.(new Error('refused'));
  }
}

class PreferringAgent extends BaseAgent {
  /** How many configured keys the agent turned out to hold; null until it was asked. */
  matched: number | null = null;

  constructor(
    private readonly inner: InstanceType<typeof BaseAgent>,
    readonly wanted: readonly Buffer[],
    private readonly identitiesOnly: boolean,
  ) {
    super();
  }

  getIdentities(callback: IdentityCallback): void {
    this.inner.getIdentities((error, keys) => {
      if (error || keys === undefined) {
        callback(error ?? null);
        return;
      }
      const ordered = orderAgentKeys(keys, this.wanted, this.identitiesOnly);
      this.matched = ordered.matched;
      callback(null, ordered.keys);
    });
  }

  sign(key: AgentKey, data: Buffer, options: SigningRequestOptions | SignCallback, callback?: SignCallback): void {
    if (typeof options === 'function') {
      this.inner.sign(key, data, options);
    } else {
      this.inner.sign(key, data, options, callback);
    }
  }
}

export interface OpenConnection {
  close(): void;
  /** Fires once, when the connection ends for a reason other than `close()` being called. */
  onLost(listener: () => void): void;
  /**
   * Runs one command on the host over this connection and collects its output. Rejects with
   * a `RemoteCommandFailure` and never with a library error.
   */
  run(command: RemoteCommand): Promise<RemoteResult>;
  /**
   * `run`, with `input` written to the command's stdin and then closed: how a pasted picture
   * reaches the host (savePastedImageCommand). Bytes, not text, so nothing is re-encoded.
   */
  runWithInput(command: RemoteCommand, input: Buffer, timeoutMs: number): Promise<RemoteResult>;
  /**
   * Starts one long-running command and keeps its stdin and stdout open: the tmux
   * control-mode client (DESIGN §3, Attachment). Still a `RemoteCommand`, still no pty.
   * `onData` sees stdout as it arrives; `onClose` fires once, however it ends.
   */
  openChannel(command: RemoteCommand, handlers: RemoteChannelHandlers): Promise<RemoteChannel>;
  /**
   * The user's login shell on this host, in a terminal of this size (owner 2026-12-27: the
   * terminal panel follows the host). The only interactive shell belayterm opens.
   */
  openShell(columns: number, rows: number, handlers: RemoteShellHandlers): Promise<RemoteShell>;
}

export interface RemoteShellHandlers {
  /** What the shell printed, as bytes. */
  onData(chunk: Buffer): void;
  /** Once, however it ends: `exit`, the connection dropping, or `close()`. */
  onClose(exitCode: number | null): void;
}

export interface RemoteShell {
  /** Ignored once the shell has closed. */
  write(text: string): void;
  resize(columns: number, rows: number): void;
  close(): void;
}

export interface RemoteChannelHandlers {
  onData(chunk: Buffer): void;
  /** `exitCode` is null when the server sent none — the connection dropped, for one. */
  onClose(exitCode: number | null): void;
}

export interface RemoteChannel {
  /** Writes to the command's stdin. Ignored once the channel has closed. */
  write(text: string): void;
  /** Closes stdin and the channel. For a control-mode client that is a detach. */
  close(): void;
}

export type RemoteCommandProblem = 'timed-out' | 'output-too-large' | 'connection-lost';

/** Like ConnectFailure: a code and a fixed message, so nothing from the wire rides along. */
export class RemoteCommandFailure extends Error {
  constructor(readonly problem: RemoteCommandProblem) {
    super('remote command failed');
    this.name = 'RemoteCommandFailure';
  }
}

/** A thousand sessions is about 60 KiB of list-sessions output; this is generous. */
const MAX_STDOUT_BYTES = 1024 * 1024;
/** Only read to tell one tmux error from another. */
const MAX_STDERR_BYTES = 4 * 1024;
const RUN_TIMEOUT_MS = 15_000;

/**
 * The one place a remote command starts. No `pty` option: the command gets no terminal, so
 * nothing it starts can prompt — and the tmux control-mode client does not want one.
 */
function startRemote(client: Client, command: RemoteCommand, callback: (channel: ClientChannel | null) => void): void {
  client.exec(command, (error, channel) => {
    callback(error ? null : channel);
  });
}

function openRemoteChannel(client: Client, command: RemoteCommand, handlers: RemoteChannelHandlers): Promise<RemoteChannel> {
  return new Promise((resolve, reject) => {
    startRemote(client, command, (channel) => {
      if (channel === null) {
        reject(new RemoteCommandFailure('connection-lost'));
        return;
      }
      let open = true;
      let exitCode: number | null = null;
      channel.on('data', (chunk: Buffer) => {
        handlers.onData(chunk);
      });
      // Not read: tmux reports in-band, and this is the only other thing it could say.
      channel.stderr.resume();
      channel.on('exit', (code: unknown) => {
        exitCode = typeof code === 'number' ? code : null;
      });
      channel.on('close', () => {
        if (open) {
          open = false;
          handlers.onClose(exitCode);
        }
      });
      resolve({
        write(text) {
          if (open) {
            channel.write(text);
          }
        },
        close() {
          if (open) {
            channel.end();
            channel.close();
          }
        },
      });
    });
  });
}

/**
 * The one interactive shell. Only a terminal type and a size are sent: no command, no
 * environment, no agent forwarding, no X11. Its stderr is the terminal's too, so both reach
 * the user's screen and nowhere else.
 */
function openRemoteShell(client: Client, columns: number, rows: number, handlers: RemoteShellHandlers): Promise<RemoteShell> {
  return new Promise((resolve, reject) => {
    client.shell({ term: 'xterm-256color', cols: columns, rows, width: 0, height: 0 }, (error, channel) => {
      if (error) {
        reject(new RemoteCommandFailure('connection-lost'));
        return;
      }
      let open = true;
      let exitCode: number | null = null;
      channel.on('data', (chunk: Buffer) => {
        handlers.onData(chunk);
      });
      channel.stderr.on('data', (chunk: Buffer) => {
        handlers.onData(chunk);
      });
      channel.on('exit', (code: unknown) => {
        exitCode = typeof code === 'number' ? code : null;
      });
      channel.on('close', () => {
        if (open) {
          open = false;
          handlers.onClose(exitCode);
        }
      });
      resolve({
        write(text) {
          if (open) {
            channel.write(text);
          }
        },
        resize(newColumns, newRows) {
          if (open) {
            channel.setWindow(newRows, newColumns, 0, 0);
          }
        },
        close() {
          if (open) {
            channel.end();
            channel.close();
          }
        },
      });
    });
  });
}

function runCommand(client: Client, command: RemoteCommand): Promise<RemoteResult> {
  return runCommandWithInput(client, command, null, RUN_TIMEOUT_MS);
}

/** `runCommand`, with bytes for the command's stdin (closed after them) and its own time limit. */
function runCommandWithInput(
  client: Client,
  command: RemoteCommand,
  input: Buffer | null,
  timeoutMs: number,
): Promise<RemoteResult> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let closeChannel = (): void => undefined;
    const settle = (outcome: RemoteResult | RemoteCommandFailure): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (outcome instanceof RemoteCommandFailure) {
        closeChannel();
        reject(outcome);
      } else {
        resolve(outcome);
      }
    };
    const timer = setTimeout(() => settle(new RemoteCommandFailure('timed-out')), timeoutMs);

    startRemote(client, command, (channel) => {
      if (channel === null) {
        settle(new RemoteCommandFailure('connection-lost'));
        return;
      }
      closeChannel = () => channel.close();
      if (input !== null) {
        channel.end(input);
      }
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let stdoutBytes = 0;
      let stderrBytes = 0;
      let code: number | null = null;
      channel.on('data', (chunk: Buffer) => {
        stdoutBytes += chunk.length;
        if (stdoutBytes > MAX_STDOUT_BYTES) {
          settle(new RemoteCommandFailure('output-too-large'));
        } else {
          stdout.push(chunk);
        }
      });
      channel.stderr.on('data', (chunk: Buffer) => {
        // Past the cap it is dropped, not an error: only its first lines are ever read.
        if (stderrBytes < MAX_STDERR_BYTES) {
          stderr.push(chunk.subarray(0, MAX_STDERR_BYTES - stderrBytes));
          stderrBytes += chunk.length;
        }
      });
      channel.on('exit', (exitCode: unknown) => {
        code = typeof exitCode === 'number' ? exitCode : null;
      });
      channel.on('close', () => {
        settle({
          code,
          stdout: Buffer.concat(stdout).toString('utf8'),
          stderr: Buffer.concat(stderr).toString('utf8'),
        });
      });
    });
  });
}

/** Carries a status and nothing else. Its message is fixed, so it is safe wherever it lands. */
/** A server key that was not on record: what Trust (host-files.ts) would record, if asked. */
export interface UnknownHostKey {
  hostName: string;
  port: number;
  keyType: string;
  key: Buffer;
}

export class ConnectFailure extends Error {
  readonly status: HostStatus;
  /**
   * Set only for `host-key-unknown`, and only in main: the key the server showed, so the user
   * can be asked about its fingerprint. Never on a changed or revoked key.
   */
  unknownHostKey: UnknownHostKey | null = null;

  constructor(state: 'failed' | 'offline', reason: HostStateReason, failedHop: string | null) {
    super('SSH connection failed');
    this.name = 'ConnectFailure';
    this.status = { state, reason, failedHop };
  }
}

export interface TransportDependencies {
  /** Read fresh for every attempt, so a key the user has just accepted with `ssh` counts. */
  loadKnownHosts(): Promise<KnownHostEntry[]>;
  /** The agent socket for a host, or null when there is none to use. */
  agentSocket(choice: AgentChoice): string | null;
  /** The blob in `<identityFile>.pub`, or null. Never the private key (public-keys.ts). */
  readPublicKey(identityFile: string): Promise<Buffer | null>;
  /** Environment for a ProxyCommand — on macOS, with the login shell's PATH. */
  proxyEnvironment(): Promise<NodeJS.ProcessEnv>;
  startProxy(command: string, env: NodeJS.ProcessEnv): ProxyProcess;
  /**
   * Puts keys the config names into the agent when it lacks them (key-loader.ts). Absent —
   * every platform but macOS — the agent is the user's to fill, as before.
   */
  loadKeys?: KeyLoader;
  /**
   * The public blob of a named key that has no `.pub` (an AWS `.pem`), by `ssh-keygen -y`;
   * absent on Windows. `loadKeys.publicKeyOf` stands in when this is not given.
   */
  publicKeyOf?: (identityFile: string, signal: AbortSignal) => Promise<Buffer | null>;
  /** For the %u and %d tokens of a ProxyCommand. */
  localUser: string;
  homeDir: string;
  readyTimeoutMs: number;
}

const OFFLINE_REASONS = new Set<HostStateReason>([
  'name-not-found',
  'unreachable',
  'refused',
  'timed-out',
  'connection-lost',
]);

const SOCKET_ERROR_REASONS: Readonly<Record<string, HostStateReason>> = {
  ENOTFOUND: 'name-not-found',
  EAI_AGAIN: 'name-not-found',
  EAI_NONAME: 'name-not-found',
  ECONNREFUSED: 'refused',
  ETIMEDOUT: 'timed-out',
  ECONNRESET: 'connection-lost',
  EPIPE: 'connection-lost',
};

/** Reduces whatever `ssh2` or `net` threw to a reason code. Reads fields, never the message. */
export function classifyConnectError(error: unknown): HostStateReason {
  const fields = (typeof error === 'object' && error !== null ? error : {}) as {
    level?: unknown;
    code?: unknown;
  };
  switch (fields.level) {
    case 'client-socket':
      return (typeof fields.code === 'string' ? SOCKET_ERROR_REASONS[fields.code] : undefined) ?? 'unreachable';
    case 'client-dns':
      return 'name-not-found';
    case 'client-timeout':
      return 'timed-out';
    case 'client-authentication':
      return 'auth-rejected';
    case 'agent':
      return 'agent-unavailable';
    default:
      return 'protocol-error';
  }
}

/** OpenSSH's default identities, in the order `ssh` tries them (ssh_config(5), IdentityFile). */
export function defaultIdentityFiles(homeDir: string): string[] {
  return ['id_rsa', 'id_ecdsa', 'id_ecdsa_sk', 'id_ed25519', 'id_ed25519_sk'].map((name) => `${homeDir}/.ssh/${name}`);
}

const VERDICT_REASONS: Readonly<Record<Exclude<HostKeyVerdict, 'trusted'>, HostStateReason>> = {
  changed: 'host-key-changed',
  revoked: 'host-key-revoked',
  unknown: 'host-key-unknown',
};

function failure(reason: HostStateReason, failedHop: string | null): ConnectFailure {
  return new ConnectFailure(OFFLINE_REASONS.has(reason) ? 'offline' : 'failed', reason, failedHop);
}

/**
 * Host-key algorithms to offer: the ones on record first, then the rest. SHA-1 `ssh-rsa` and
 * `ssh-dss` are never offered — a server with nothing better fails the handshake instead.
 */
const ACCEPTABLE_HOST_KEY_ALGORITHMS = [
  'ssh-ed25519',
  'ecdsa-sha2-nistp256',
  'ecdsa-sha2-nistp384',
  'ecdsa-sha2-nistp521',
  'rsa-sha2-512',
  'rsa-sha2-256',
] as const;

type HostKeyAlgorithm = (typeof ACCEPTABLE_HOST_KEY_ALGORITHMS)[number];

function tunnelThrough(previous: Client, hop: RouteHop): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    // The source address is advisory and the jump host only logs it; loopback says "from me".
    previous.forwardOut('127.0.0.1', 0, hop.hostName, hop.port, (error, stream) => {
      if (error) {
        reject(error instanceof Error ? error : new Error('tunnel refused'));
      } else {
        resolve(stream);
      }
    });
  });
}

function connectHop(
  hop: RouteHop,
  failedHop: string | null,
  entries: readonly KnownHostEntry[],
  agent: PreferringAgent,
  preferred: readonly string[],
  sock: Duplex | undefined,
  proxy: ProxyProcess | undefined,
  dependencies: TransportDependencies,
  track: (client: Client) => void,
): Promise<Client> {
  return new Promise((resolve, reject) => {
    const client = new Client();
    track(client);

    let verdict: HostKeyVerdict | null = null;
    let presented: { keyType: string; key: Buffer } | null = null;
    let settled = false;
    const fail = (error: ConnectFailure): void => {
      if (!settled) {
        if (verdict === 'unknown' && presented !== null && error.status.reason === 'host-key-unknown') {
          error.unknownHostKey = { hostName: hop.hostName, port: hop.port, ...presented };
        }
        settled = true;
        client.end();
        reject(error);
      }
    };

    client.once('ready', () => {
      if (settled) {
        return;
      }
      /*
       * Belt and braces. `ready` cannot fire without the verifier having said yes — but if a
       * future ssh2 ever skipped the verifier, this is the line that would refuse to call an
       * unverified connection "connected".
       */
      if (verdict !== 'trusted') {
        fail(failure('host-key-unknown', failedHop));
        return;
      }
      settled = true;
      resolve(client);
    });
    /*
     * What went wrong, most specific first. A rejected host key surfaces from ssh2 as a
     * generic handshake error, so the verdict wins over whatever the error looks like. A
     * ProxyCommand that died before the server said anything is the proxy's failure, not a
     * lost connection.
     */
    const reasonFor = (error: unknown): HostStateReason => {
      if (verdict !== null && verdict !== 'trusted') {
        return VERDICT_REASONS[verdict];
      }
      if (verdict === null && proxy?.ended() === true) {
        return 'proxy-command-failed';
      }
      let reason = error === undefined ? 'connection-lost' : classifyConnectError(error);
      // The server hung up after the host key checked out and keys were on offer: that is
      // OpenSSH's "Too many authentication failures", a disconnect ssh2 reports as a protocol
      // error. Calling it a failed handshake sent the user looking in the wrong place.
      if (verdict === 'trusted' && agent.matched !== null && reason === 'protocol-error') {
        reason = 'auth-rejected';
      }
      if (reason === 'auth-rejected' && agent.wanted.length > 0 && agent.matched === 0) {
        return 'key-not-in-agent';
      }
      return reason;
    };
    // A ProxyCommand that died first: wait for what it printed, then say why it died.
    const failWith = (error: unknown): void => {
      if (verdict === null && proxy?.ended() === true) {
        const stopped = proxy;
        void stopped.closed().then(() => fail(failure(stopped.problem(), failedHop)));
        return;
      }
      fail(failure(reasonFor(error), failedHop));
    };
    client.on('error', (error: unknown) => {
      failWith(error ?? null);
    });
    client.once('close', () => {
      failWith(undefined);
    });

    const config: ConnectConfig = {
      username: hop.user,
      agent,
      agentForward: false,
      tryKeyboard: false,
      // `none` is not tried: a host that lets anyone in is not one to connect to quietly.
      authHandler: ['agent'],
      readyTimeout: dependencies.readyTimeoutMs,
      keepaliveInterval: 30_000,
      keepaliveCountMax: 3,
      algorithms: {
        serverHostKey: [
          ...preferred,
          ...ACCEPTABLE_HOST_KEY_ALGORITHMS.filter((name) => !preferred.includes(name)),
        ] as HostKeyAlgorithm[],
      },
      hostVerifier: (key: Buffer): boolean => {
        const keyType = keyTypeOfBlob(key);
        presented = keyType === null ? null : { keyType, key: Buffer.from(key) };
        verdict =
          keyType === null ? 'unknown' : checkHostKey(entries, hop.hostName, hop.port, { keyType, key });
        return verdict === 'trusted';
      },
    };
    try {
      client.connect(sock === undefined ? { ...config, host: hop.hostName, port: hop.port } : { ...config, sock });
    } catch {
      // ssh2 throws synchronously on a config it rejects (an empty username, for one).
      fail(failure('protocol-error', failedHop));
    }
  });
}

/**
 * Dials each hop in turn, tunnelling every one after the first through the one before it.
 * Either every hop is authenticated and host-key-verified, or nothing is left open.
 */
export async function openRoute(
  hops: readonly RouteHop[],
  dependencies: TransportDependencies,
  signal: AbortSignal,
  /** Set only by the user's "Look up this server's identity": see the first hop check below. */
  lookUpUnknownKey = false,
): Promise<OpenConnection> {
  const clients: Client[] = [];
  const proxies: ProxyProcess[] = [];
  let closedByUs = false;
  const closeAll = (): void => {
    closedByUs = true;
    for (const client of [...clients].reverse()) {
      client.end();
    }
    // Ending the client closes the command's stdin, which ends most proxies; this is for the
    // ones that do not notice.
    for (const proxy of proxies) {
      proxy.kill();
    }
  };
  signal.addEventListener('abort', closeAll, { once: true });

  try {
    const entries = await dependencies.loadKnownHosts();
    let previous: Client | undefined;

    /** The stream a hop's SSH runs over: a tunnel through the previous hop, a ProxyCommand, or TCP (undefined). */
    const openHopStream = async (
      hop: RouteHop,
      failedHop: string | null,
    ): Promise<{ sock: Duplex | undefined; proxy: ProxyProcess | undefined }> => {
      if (previous !== undefined) {
        try {
          return { sock: await tunnelThrough(previous, hop), proxy: undefined };
        } catch {
          throw failure('unreachable', failedHop);
        }
      }
      if (hop.proxyCommand !== null) {
        // Run as ssh runs it: a POSIX shell, or cmd.exe on Windows (proxy-command.ts).
        const command = expandProxyCommand(hop.proxyCommand, {
          hostName: hop.hostName,
          port: hop.port,
          user: hop.user,
          alias: hop.name,
          localUser: dependencies.localUser,
          homeDir: dependencies.homeDir,
        });
        if (command === null) {
          throw failure('proxy-command-unsupported', failedHop);
        }
        const proxy = dependencies.startProxy(command, await dependencies.proxyEnvironment());
        proxies.push(proxy);
        return { sock: proxy.stream, proxy };
      }
      return { sock: undefined, proxy: undefined };
    };

    for (const [index, hop] of hops.entries()) {
      const failedHop = index === hops.length - 1 ? null : hop.name;
      if (signal.aborted) {
        throw failure('connection-lost', failedHop);
      }

      /*
       * Nothing on record for this server: only learn its key, as `ssh-keyscan` does, so the
       * user can be asked about the fingerprint (DESIGN §6), and only when the user asked for
       * that (`lookUpUnknownKey`). The key exchange runs and the
       * verifier then says no, which ends it BEFORE authentication: no user name is sent, no
       * agent is opened, no key is loaded or offered. It always fails `host-key-unknown`.
       */
      const preferred = preferredHostKeyAlgorithms(entries, hop.hostName, hop.port);
      if (preferred === null && !lookUpUnknownKey) {
        // A plain connect runs NOTHING for such a host, ProxyCommand included: looking the
        // key up is a separate step the user asks for (host-service's lookUpHostKey).
        throw failure('host-key-unknown', failedHop);
      }
      if (preferred === null) {
        const { sock, proxy } = await openHopStream(hop, failedHop);
        const nobody = new PreferringAgent(new EmptyAgent(), [], true);
        await connectHop(hop, failedHop, entries, nobody, [], sock, proxy, dependencies, (client) => {
          clients.push(client);
        });
        // connectHop cannot succeed without a trusted verdict; this is the belt to its braces.
        throw failure('host-key-unknown', failedHop);
      }
      // Checked BEFORE any packet is sent: a host we could not authenticate to is not worth
      // announcing ourselves to.
      const socket = dependencies.agentSocket(hop.agent);
      if (socket === null) {
        throw failure('agent-unavailable', failedHop);
      }
      const loader = dependencies.loadKeys;
      const derive =
        dependencies.publicKeyOf ?? (loader === undefined ? undefined : (file: string, aborted: AbortSignal) => loader.publicKeyOf(file, aborted));
      const named = await Promise.all(
        hop.identityFiles.map(async (file) => ({
          file,
          // No .pub beside it (an AWS .pem): ssh-keygen can work the public half out.
          blob: (await dependencies.readPublicKey(file)) ?? (await derive?.(file, signal)) ?? null,
        })),
      );
      const wanted = named.map((entry) => entry.blob).filter((blob): blob is Buffer => blob !== null);
      if (hop.identityFiles.length === 0) {
        // Nothing named: ssh tries its default identities first, and so must we, or an agent
        // holding many keys runs out a server's MaxAuthTries (usually 6) before reaching the
        // right one. Only their .pub files are read; they are not loaded or derived, because
        // the user did not point at them (CLAUDE.md security rule 2).
        for (const file of defaultIdentityFiles(dependencies.homeDir)) {
          const blob = await dependencies.readPublicKey(file);
          if (blob !== null) {
            wanted.push(blob);
          }
        }
      }
      if (dependencies.loadKeys !== undefined && wanted.length > 0) {
        // Only keys whose public half is known (a .pub, or derived above): without it there is
        // no telling whether the agent already holds the key, and asking anyway would prompt
        // on every connect.
        const known = named.filter((entry): entry is { file: string; blob: Buffer } => entry.blob !== null);
        const stillMissing = async (files: readonly string[]): Promise<string[]> => {
          const held = await agentKeyBlobs(socket);
          return known
            .filter((entry) => files.includes(entry.file) && !held.some((blob) => blob.equals(entry.blob)))
            .map((entry) => entry.file);
        };
        await dependencies.loadKeys.load(
          known.map((entry) => entry.file),
          socket,
          stillMissing,
          signal,
        );
      }
      const agent = new PreferringAgent(createAgent(socket), wanted, hop.identitiesOnly);

      const { sock, proxy } = await openHopStream(hop, failedHop);
      previous = await connectHop(hop, failedHop, entries, agent, preferred, sock, proxy, dependencies, (client) => {
        clients.push(client);
      });
    }

    const last = previous;
    if (last === undefined) {
      throw failure('protocol-error', null);
    }
    return {
      close: closeAll,
      run(command) {
        if (closedByUs) {
          return Promise.reject(new RemoteCommandFailure('connection-lost'));
        }
        return runCommand(last, command);
      },
      runWithInput(command, input, timeoutMs) {
        if (closedByUs) {
          return Promise.reject(new RemoteCommandFailure('connection-lost'));
        }
        return runCommandWithInput(last, command, input, timeoutMs);
      },
      openChannel(command, handlers) {
        if (closedByUs) {
          return Promise.reject(new RemoteCommandFailure('connection-lost'));
        }
        return openRemoteChannel(last, command, handlers);
      },
      openShell(columns, rows, handlers) {
        if (closedByUs) {
          return Promise.reject(new RemoteCommandFailure('connection-lost'));
        }
        return openRemoteShell(last, columns, rows, handlers);
      },
      onLost(listener) {
        // Any hop dropping takes the hops tunnelled through it down too, so watching the
        // last one is enough.
        last.once('close', () => {
          if (!closedByUs) {
            closeAll();
            listener();
          }
        });
      },
    };
  } catch (error) {
    closeAll();
    throw error instanceof ConnectFailure ? error : failure('protocol-error', null);
  } finally {
    signal.removeEventListener('abort', closeAll);
  }
}
