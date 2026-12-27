/**
 * The agent bridge, switched on and off from Settings (DESIGN §6, "Agent bridge"; RTM F-48h).
 * Off by default. On, it runs server.ts on 127.0.0.1 and answers MCP requests from programs
 * on this computer that hold its token and that the user allowed.
 *
 * The token never reaches the page. Settings can only ask main to COPY a ready-made command
 * or config to the clipboard, or to make a new token. It is kept between starts only sealed
 * by the OS keychain (Electron safeStorage); on a Linux desktop with no keyring, safeStorage
 * would "encrypt" with a fixed key, so there the token is kept in memory only and a new one is
 * made each start, and Settings says so.
 */
import { randomBytes } from 'node:crypto';

import type { BridgeAgent, BridgeConnectResult, BridgeCopy, BridgeState } from '../../shared/ipc.js';
import { loadBridgePreferences, saveBridgePreferences } from '../appearance.js';
import type { BridgeSession, BridgeSource } from './mcp.js';
import { startBridgeServer, type BridgeServer } from './server.js';

/** Unassigned by IANA and rarely used; the user can only switch it on and off, not pick it. */
export const DEFAULT_BRIDGE_PORT = 41923;

/** After the user says no, other agents asking within this time are refused without a dialog. */
export const DENIAL_QUIET_MS = 2 * 60_000;

export interface Keychain {
  /** True only where sealing really uses the OS keychain. */
  available(): boolean;
  seal(text: string): string;
  /** Null when it cannot be opened (a different user, a reset keychain). */
  open(sealed: string): string | null;
}

export interface BridgeOptions {
  userDataDir: string;
  source: BridgeSource;
  keychain: Keychain;
  /** The native dialog: may `client` read the user's sessions until belayterm quits? */
  ask(client: string): Promise<boolean>;
  copy(text: string): void | Promise<void>;
  /** Adds belayterm to one agent (connect.ts); absent in tests that do not need it. */
  connect?(which: BridgeAgent, port: number, token: string): Promise<BridgeConnectResult>;
  version: string;
  now?: () => number;
  /** Tests listen on a port of the system's choosing. */
  port?: number;
}

function newToken(): string {
  return randomBytes(32).toString('base64url');
}

const bridgeUrl = (port: number): string => `http://127.0.0.1:${String(port)}/mcp`;

export function claudeCodeCommand(port: number, token: string): string {
  return `claude mcp add --transport http belayterm ${bridgeUrl(port)} --header "Authorization: Bearer ${token}"`;
}

/**
 * What each agent is given to add belayterm, in the form its own documentation gives
 * (checked 2026-12-27). `--scope user` where an agent defaults to the current project, so
 * the token is not written into a folder that may be committed.
 */
export function agentSetup(which: BridgeCopy, port: number, token: string): string {
  const url = bridgeUrl(port);
  const header = `Authorization: Bearer ${token}`;
  switch (which) {
    case 'claude-code':
      return claudeCodeCommand(port, token);
    case 'codex':
      // codex mcp add has no static-header flag for HTTP servers; config.toml does.
      return `[mcp_servers.belayterm]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer ${token}" }\n`;
    case 'gemini':
      return `gemini mcp add --scope user --transport http --header "${header}" belayterm ${url}`;
    case 'grok':
      return `grok mcp add --transport http belayterm ${url} --header "${header}"`;
    case 'cursor':
      return JSON.stringify({ mcpServers: { belayterm: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2);
    case 'config':
      return mcpConfig(port, token);
  }
}

export function mcpConfig(port: number, token: string): string {
  return JSON.stringify(
    { mcpServers: { belayterm: { type: 'http', url: bridgeUrl(port), headers: { Authorization: `Bearer ${token}` } } } },
    null,
    2,
  );
}

export class AgentBridge {
  private server: BridgeServer | null = null;
  private problem: BridgeState['problem'] = null;
  /** Made, or unsealed, the first time the bridge is used: see `ensureToken`. */
  private token: string | null = null;
  private kept: BridgeState['tokenKept'] | null = null;
  private readonly pending = new Map<string, Promise<boolean>>();
  private quietUntil = 0;
  private readonly now: () => number;

  constructor(private readonly options: BridgeOptions) {
    this.now = options.now ?? Date.now;
  }

  /**
   * The token, unsealed or made the first time an agent connects or Settings copies a setup,
   * and never at start-up, on or off. Regression (0.1.13's macOS release check: "the installed app
   * never opened a window"): sealing in the constructor touched the macOS keychain on every
   * start, which can ask for the user's password and blocked the app on a fresh Mac, for a
   * feature nobody had switched on.
   */
  private ensureToken(): string {
    if (this.token !== null) {
      return this.token;
    }
    const keychain = this.options.keychain;
    let usable = false;
    try {
      usable = keychain.available();
    } catch {
      usable = false;
    }
    const saved = loadBridgePreferences(this.options.userDataDir);
    const opened = saved.sealedToken !== null && usable ? keychain.open(saved.sealedToken) : null;
    this.kept = usable ? 'keychain' : 'until-quit';
    const token = opened ?? newToken();
    this.token = token;
    if (opened === null) {
      this.remember(saved.enabled);
    }
    return token;
  }

  /** Sealed by the keychain, or nothing: the token itself is never written. */
  private sealed(token: string): string | null {
    try {
      return this.kept === 'keychain' ? this.options.keychain.seal(token) : null;
    } catch {
      this.kept = 'until-quit';
      return null;
    }
  }

  private port(): number {
    return this.options.port ?? loadBridgePreferences(this.options.userDataDir).port ?? DEFAULT_BRIDGE_PORT;
  }

  private remember(enabled: boolean): void {
    const saved = loadBridgePreferences(this.options.userDataDir);
    saveBridgePreferences(this.options.userDataDir, {
      enabled,
      port: saved.port,
      // Before the bridge is first used there is no token in memory: what was kept stays.
      sealedToken: this.token === null ? saved.sealedToken : this.sealed(this.token),
    });
  }

  /** Starts the server if the user left it on. Called once, when the app is ready. */
  async startIfEnabled(): Promise<void> {
    if (loadBridgePreferences(this.options.userDataDir).enabled) {
      await this.start();
    }
  }

  private async start(): Promise<void> {
    if (this.server !== null) {
      return;
    }
    // No ensureToken here: the server asks for the token when the first request arrives.
    // Regression (owner 2026-12-27, 0.1.17 on macOS): with the bridge left on, unsealing at
    // start asked for the login keychain password on every launch after an update, since an
    // unsigned build is a new app to the keychain. Now only an agent connecting asks.
    try {
      this.server = await startBridgeServer({
        port: this.port(),
        token: () => this.ensureToken(),
        context: { source: this.options.source, approve: (session) => this.approve(session), version: this.options.version },
      });
      this.problem = null;
    } catch (error) {
      this.problem = (error as NodeJS.ErrnoException).code === 'EADDRINUSE' ? 'port-in-use' : 'failed';
    }
  }

  private async stop(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.pending.clear();
    await server?.close();
  }

  /** One dialog per agent session, even when it asks twice at once. */
  private approve(session: BridgeSession): Promise<boolean> {
    if (this.now() < this.quietUntil) {
      return Promise.resolve(false);
    }
    let asking = this.pending.get(session.id);
    if (asking === undefined) {
      asking = this.options.ask(session.client).then(
        (yes) => {
          if (!yes) {
            this.quietUntil = this.now() + DENIAL_QUIET_MS;
          }
          return yes;
        },
        () => false,
      );
      this.pending.set(session.id, asking);
    }
    return asking;
  }

  async setEnabled(enabled: boolean): Promise<BridgeState> {
    if (enabled) {
      this.ensureToken();
    }
    this.remember(enabled);
    if (enabled) {
      await this.start();
    } else {
      this.problem = null;
      await this.stop();
    }
    return this.state();
  }

  /** A new token: every agent holding the old one is cut off and must be given the new one. */
  renewToken(): Promise<BridgeState> {
    this.ensureToken();
    this.token = newToken();
    this.remember(loadBridgePreferences(this.options.userDataDir).enabled);
    this.server?.forgetSessions();
    this.pending.clear();
    return Promise.resolve(this.state());
  }

  async copy(which: BridgeCopy): Promise<void> {
    const port = this.server?.port ?? this.port();
    const token = this.ensureToken();
    await this.options.copy(agentSetup(which, port, token));
  }

  /** One click (owner 2026-12-27): on if it was off, then added to that agent. */
  async connect(which: BridgeAgent): Promise<BridgeConnectResult> {
    if (this.options.connect === undefined) {
      return { ok: false, problem: 'failed' };
    }
    if (!loadBridgePreferences(this.options.userDataDir).enabled || this.server === null) {
      await this.setEnabled(true);
    }
    const port = this.server?.port ?? this.port();
    return this.options.connect(which, port, this.ensureToken());
  }

  state(): BridgeState {
    return {
      enabled: loadBridgePreferences(this.options.userDataDir).enabled,
      running: this.server !== null,
      port: this.server?.port ?? this.port(),
      problem: this.problem,
      // Before the token is first unsealed, a sealed one on disk says where it will come from;
      // asking the keychain itself would bring up the very prompt this waits to avoid.
      tokenKept: this.kept ?? (loadBridgePreferences(this.options.userDataDir).sealedToken !== null ? 'keychain' : 'until-quit'),
      allowedAgents: this.server?.allowedCount() ?? 0,
    };
  }

  async shutdown(): Promise<void> {
    await this.stop();
  }
}
