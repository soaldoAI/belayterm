/**
 * Connect (owner 2026-12-27: "keep connecting to MCP one click ... the system does everything
 * for them"): belayterm adds itself to one of the user's agents, the way its own documentation
 * says to (checked 2026-12-27), so nobody has to paste a command or edit a file.
 *
 * - Claude Code, Gemini CLI, Grok Build: their own `mcp add` command, run directly (execFile,
 *   no shell), at user scope so it works in every folder and nothing is written into a project
 *   that may be committed. Any earlier belayterm entry is removed first, so Connect can be
 *   pressed again after a new token.
 * - Codex: its `[mcp_servers.belayterm]` table in ~/.codex/config.toml (its `mcp add` cannot
 *   set a header for an HTTP server).
 * - Cursor: the `belayterm` entry of `mcpServers` in ~/.cursor/mcp.json.
 *
 * A file is changed only where belayterm can tell exactly what it holds: anything else in it
 * stays byte for byte, and a file it cannot read safely (JSON with comments, a belayterm entry
 * in another form) is left alone and the user is offered the copy instead.
 *
 * The token passes on the agent's command line for a moment, where another program of the same
 * user could see it; it is a token for this computer's bridge only, which a new token revokes.
 * It is never logged.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';

import type { BridgeAgent, BridgeConnectResult } from '../../shared/ipc.js';

export interface ConnectDeps {
  home: string;
  platform: NodeJS.Platform;
  /** The PATH belayterm was started with: from the Dock or Start menu it is a short one. */
  pathEnv: string;
  exists(file: string): Promise<boolean>;
  /** Folders under `dir`, or [] if there is none. */
  list(dir: string): Promise<string[]>;
  readFile(file: string): Promise<string | null>;
  /** Writes whole, through a temporary file, keeping only the user able to read it. */
  writeFile(file: string, text: string): Promise<void>;
  /**
   * Runs a program without a shell, with belayterm's own environment but this PATH; resolves
   * with its exit code.
   */
  run(file: string, args: readonly string[], pathValue: string): Promise<number>;
}

/** Paths in the style of the platform given, so the logic is the same, and testable, on any. */
const pathFor = (platform: NodeJS.Platform): typeof nodePath.posix => (platform === 'win32' ? nodePath.win32 : nodePath.posix);

const CLI_NAME: Partial<Record<BridgeAgent, string>> = { 'claude-code': 'claude', gemini: 'gemini', grok: 'grok' };

/**
 * Where these CLIs install themselves, beyond PATH: a GUI app on macOS does not get the PATH a
 * terminal has, so `claude` in ~/.local/bin is not found by name.
 */
async function searchDirs(deps: ConnectDeps): Promise<string[]> {
  const home = deps.home;
  const path = pathFor(deps.platform);
  const dirs = deps.pathEnv.split(deps.platform === 'win32' ? ';' : ':').filter((dir) => dir !== '');
  dirs.push(
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.local', 'share', 'pnpm'),
    path.join(home, '.grok', 'bin'),
  );
  if (deps.platform !== 'win32') {
    dirs.push('/opt/homebrew/bin', '/usr/local/bin', '/usr/bin');
    const nvm = path.join(home, '.nvm', 'versions', 'node');
    for (const version of (await deps.list(nvm)).sort().reverse()) {
      dirs.push(path.join(nvm, version, 'bin'));
    }
  } else {
    dirs.push(path.join(home, 'AppData', 'Roaming', 'npm'));
  }
  return [...new Set(dirs)];
}

/**
 * The CLI's full path, or null. On Windows only a real `.exe`: npm's `.cmd` shims need a shell
 * to run, and belayterm runs nothing through a shell.
 */
export async function findCli(name: string, deps: ConnectDeps): Promise<{ file: string; dirs: string[] } | null> {
  const dirs = await searchDirs(deps);
  const path = pathFor(deps.platform);
  const fileName = deps.platform === 'win32' ? `${name}.exe` : name;
  for (const dir of dirs) {
    const file = path.join(dir, fileName);
    if (await deps.exists(file)) {
      return { file, dirs };
    }
  }
  return null;
}

const urlOf = (port: number): string => `http://127.0.0.1:${String(port)}/mcp`;

/** Each CLI's own remove and add, as its documentation gives them (2026-12-27). */
export function cliSteps(which: 'claude-code' | 'gemini' | 'grok', port: number, token: string): { remove: string[]; add: string[] } {
  const header = `Authorization: Bearer ${token}`;
  switch (which) {
    case 'claude-code':
      return {
        remove: ['mcp', 'remove', '--scope', 'user', 'belayterm'],
        add: ['mcp', 'add', '--scope', 'user', '--transport', 'http', 'belayterm', urlOf(port), '--header', header],
      };
    case 'gemini':
      return {
        remove: ['mcp', 'remove', '--scope', 'user', 'belayterm'],
        add: ['mcp', 'add', '--scope', 'user', '--transport', 'http', '--header', header, 'belayterm', urlOf(port)],
      };
    case 'grok':
      return {
        remove: ['mcp', 'remove', 'belayterm'],
        add: ['mcp', 'add', '--transport', 'http', 'belayterm', urlOf(port), '--header', header],
      };
  }
}

/**
 * ~/.codex/config.toml with belayterm's table put in, or null where the file holds belayterm
 * in a form this cannot replace exactly (an inline table, dotted keys).
 */
export function mergeCodexConfig(existing: string, port: number, token: string): string | null {
  const ours = `[mcp_servers.belayterm]\nurl = "${urlOf(port)}"\nhttp_headers = { "Authorization" = "Bearer ${token}" }\n`;
  const lines = existing.split('\n');
  const kept: string[] = [];
  let inOurs = false;
  for (const line of lines) {
    const header = /^\s*\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header !== null) {
      const name = header[1]!.replace(/\s+/g, '').replace(/\x22/g, '');
      inOurs = name === 'mcp_servers.belayterm' || name.startsWith('mcp_servers.belayterm.');
    }
    if (!inOurs) {
      kept.push(line);
    }
  }
  const rest = kept.join('\n');
  if (/mcp_servers\s*\.\s*\x22?belayterm\x22?|^\s*\x22?belayterm\x22?\s*=/m.test(rest)) {
    return null;
  }
  const body = rest.replace(/\s+$/, '');
  return body === '' ? ours : `${body}\n\n${ours}`;
}

/** ~/.cursor/mcp.json with belayterm's entry set, or null if it is not plain JSON of that shape. */
export function mergeCursorConfig(existing: string | null, port: number, token: string): string | null {
  let parsed: unknown = {};
  if (existing !== null && existing.trim() !== '') {
    try {
      parsed = JSON.parse(existing);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  const config = parsed as Record<string, unknown>;
  const servers = config.mcpServers ?? {};
  if (typeof servers !== 'object' || servers === null || Array.isArray(servers)) {
    return null;
  }
  config.mcpServers = { ...(servers as Record<string, unknown>), belayterm: { url: urlOf(port), headers: { Authorization: `Bearer ${token}` } } };
  return `${JSON.stringify(config, null, 2)}\n`;
}

export async function connectAgent(which: BridgeAgent, port: number, token: string, deps: ConnectDeps): Promise<BridgeConnectResult> {
  const path = pathFor(deps.platform);
  if (which === 'codex' || which === 'cursor') {
    const file = which === 'codex' ? path.join(deps.home, '.codex', 'config.toml') : path.join(deps.home, '.cursor', 'mcp.json');
    const existing = await deps.readFile(file);
    const merged = which === 'codex' ? mergeCodexConfig(existing ?? '', port, token) : mergeCursorConfig(existing, port, token);
    if (merged === null) {
      return { ok: false, problem: 'cannot-edit' };
    }
    try {
      await deps.writeFile(file, merged);
    } catch {
      return { ok: false, problem: 'failed' };
    }
    return { ok: true };
  }
  const found = await findCli(CLI_NAME[which]!, deps);
  if (found === null) {
    return { ok: false, problem: 'not-found' };
  }
  // A CLI written in Node starts with `#!/usr/bin/env node`: give it the folders node may be in.
  const pathValue = [path.dirname(found.file), ...found.dirs].join(deps.platform === 'win32' ? ';' : ':');
  const steps = cliSteps(which, port, token);
  try {
    // Nothing to remove is the usual case, so its exit code says nothing.
    await deps.run(found.file, steps.remove, pathValue);
    const code = await deps.run(found.file, steps.add, pathValue);
    return code === 0 ? { ok: true } : { ok: false, problem: 'failed' };
  } catch {
    return { ok: false, problem: 'failed' };
  }
}

/** How long one agent command may take before it counts as failed. */
const RUN_TIMEOUT_MS = 30_000;

/** The real computer: files in the user's home, programs run without a shell. */
export function nodeConnectDeps(): ConnectDeps {
  return {
    home: os.homedir(),
    platform: process.platform,
    pathEnv: process.env.PATH ?? '',
    exists: async (file) => {
      try {
        return (await fs.stat(file)).isFile();
      } catch {
        return false;
      }
    },
    list: async (dir) => {
      try {
        return (await fs.readdir(dir, { withFileTypes: true })).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
      } catch {
        return [];
      }
    },
    readFile: async (file) => {
      try {
        return await fs.readFile(file, 'utf8');
      } catch {
        return null;
      }
    },
    writeFile: async (file, text) => {
      await fs.mkdir(nodePath.dirname(file), { recursive: true, mode: 0o700 });
      let mode = 0o600;
      try {
        mode = (await fs.stat(file)).mode & 0o777;
      } catch {
        // A new file: only the user may read it, since it holds the bridge token.
      }
      const temporary = `${file}.belayterm-${randomBytes(6).toString('hex')}`;
      await fs.writeFile(temporary, text, { mode });
      await fs.rename(temporary, file);
    },
    run: (file, args, pathValue) =>
      new Promise((resolve) => {
        execFile(
          file,
          [...args],
          { env: { ...process.env, PATH: pathValue }, timeout: RUN_TIMEOUT_MS, windowsHide: true },
          // Output is never shown or logged: the add command echoes its arguments, token and all.
          (error) => resolve(error === null ? 0 : typeof error.code === 'number' ? error.code : 1),
        );
      }),
  };
}
