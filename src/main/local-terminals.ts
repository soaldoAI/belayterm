/**
 * Shells on THIS computer, for the terminal panel under the session (owner 2026-12-26: "a
 * terminal window like Cursor's").
 *
 * What the renderer may do with one is: ask for a new one at a size, type into one main
 * handed out, resize it, and close it. It never names the program, its arguments, the folder
 * or the environment: main starts the user's own login shell in their home folder, exactly as
 * a terminal app would. That is the whole of the trust this adds (DESIGN §5 "Terminal panel").
 *
 * Nothing here is written to disk or logged: not what is typed, not what is printed.
 *
 * The pseudo-terminal comes from node-pty (Microsoft, MIT; what VS Code and Cursor use). It is
 * loaded on first use, so a computer where its native part cannot load still runs every other
 * part of the app, and the panel says why it has no terminal.
 */
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, isAbsolute } from 'node:path';

import type { LocalEvent, LocalOpenResult } from '../shared/ipc.js';

/** As many as anyone works in at once; a cap so a looping renderer cannot start shells without end. */
export const MAX_LOCAL_TERMINALS = 8;

/** The part of node-pty's IPty this uses. */
export interface Pty {
  onData(listener: (data: string) => void): { dispose(): void };
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): { dispose(): void };
  write(data: string): void;
  resize(columns: number, rows: number): void;
  kill(): void;
}

export interface PtyOptions {
  name: string;
  cols: number;
  rows: number;
  cwd: string;
  env: Record<string, string>;
  /**
   * Windows: the ConPTY that ships inside node-pty. Without it, closing a terminal forks a
   * helper by running this app as Node, which the runAsNode fuse forbids, so a second
   * belayterm would start each time (node-pty windowsPtyAgent.kill). VS Code uses it too.
   */
  useConptyDll?: boolean;
}

export type SpawnPty = (file: string, args: string[], options: PtyOptions) => Pty;

/** node-pty, loaded when the first terminal is asked for. Null when its native part will not load. */
export function loadNodePty(): SpawnPty | null {
  try {
    // createRequire: main is an ES module, node-pty a CommonJS package with a native addon.
    const require = createRequire(import.meta.url);
    const pty = require('node-pty') as { spawn: SpawnPty };
    return (file, args, options) => pty.spawn(file, args, options);
  } catch {
    return null;
  }
}

export interface ShellChoice {
  file: string;
  args: string[];
}

/**
 * The user's own shell. On macOS a login shell (`-l`), as Terminal.app starts one: an app
 * opened from the Finder gets launchd's bare PATH, and only the login profile adds Homebrew
 * and the rest. On Linux the desktop session already set the environment up. On Windows,
 * PowerShell, which every supported Windows has.
 */
export function chooseShell(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  exists: (path: string) => boolean = existsSync,
): ShellChoice {
  if (platform === 'win32') {
    return { file: 'powershell.exe', args: ['-NoLogo'] };
  }
  const fallback = platform === 'darwin' ? '/bin/zsh' : '/bin/bash';
  const own = env['SHELL'];
  const file =
    own !== undefined && isAbsolute(own) && !/[\0\n]/.test(own) && exists(own)
      ? own
      : exists(fallback)
        ? fallback
        : '/bin/sh';
  return { file, args: platform === 'darwin' ? ['-l'] : [] };
}

/**
 * This app's environment, less what is about Electron or Node itself (a shell that inherited
 * ELECTRON_RUN_AS_NODE would turn any Electron app it starts into plain Node), plus what a
 * terminal sets: the terminal type and true colour.
 */
export function shellEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined || /^ELECTRON_/i.test(key) || /^NODE_OPTIONS$/i.test(key) || key === 'CHROME_DESKTOP') {
      continue;
    }
    out[key] = value;
  }
  out['TERM'] = 'xterm-256color';
  out['COLORTERM'] = 'truecolor';
  out['TERM_PROGRAM'] = 'belayterm';
  return out;
}

interface Entry {
  pty: Pty;
  listeners: { dispose(): void }[];
}

export class LocalTerminals {
  private readonly entries = new Map<string, Entry>();
  private spawn: SpawnPty | null | undefined;

  constructor(
    private readonly notify: (event: LocalEvent) => void,
    private readonly load: () => SpawnPty | null = loadNodePty,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly home: () => string = homedir,
  ) {}

  /** `columns` and `rows` are already checked by the IPC handler (isTerminalSize). */
  open(columns: number, rows: number): LocalOpenResult {
    if (this.entries.size >= MAX_LOCAL_TERMINALS) {
      return { ok: false, problem: 'too-many' };
    }
    if (this.spawn === undefined) {
      this.spawn = this.load();
    }
    if (this.spawn === null) {
      return { ok: false, problem: 'unavailable' };
    }
    const shell = chooseShell(this.platform, this.env);
    let pty: Pty;
    try {
      pty = this.spawn(shell.file, shell.args, {
        name: 'xterm-256color',
        cols: columns,
        rows,
        cwd: this.home(),
        env: shellEnvironment(this.env),
        ...(this.platform === 'win32' ? { useConptyDll: true } : {}),
      });
    } catch {
      return { ok: false, problem: 'failed' };
    }
    const termId = randomUUID();
    const entry: Entry = { pty, listeners: [] };
    entry.listeners.push(
      pty.onData((data) => {
        if (this.entries.has(termId)) {
          this.notify({ termId, kind: 'output', data: new Uint8Array(Buffer.from(data, 'utf8')) });
        }
      }),
      pty.onExit(({ exitCode }) => {
        if (this.forget(termId)) {
          this.notify({ termId, kind: 'exit', code: exitCode });
        }
      }),
    );
    this.entries.set(termId, entry);
    // The tab's name: the shell's own, as a terminal app shows it ("zsh", "powershell").
    return { ok: true, termId, name: basename(shell.file).replace(/\.exe$/i, '') };
  }

  has(termId: string): boolean {
    return this.entries.has(termId);
  }

  input(termId: string, data: string): void {
    this.entries.get(termId)?.pty.write(data);
  }

  resize(termId: string, columns: number, rows: number): void {
    const entry = this.entries.get(termId);
    if (entry === undefined) return;
    try {
      entry.pty.resize(columns, rows);
    } catch {
      // The shell exited between the check and the call; its exit event follows.
    }
  }

  /** Ends the shell. Local, so there is nothing to detach from: closing a tab ends it. */
  close(termId: string): void {
    const entry = this.entries.get(termId);
    if (entry === undefined) return;
    this.forget(termId);
    try {
      entry.pty.kill();
    } catch {
      // Already gone.
    }
  }

  /** On quit, and when the page that held the ids is gone (reload, crash, window closed). */
  closeAll(): void {
    for (const termId of [...this.entries.keys()]) {
      this.close(termId);
    }
  }

  private forget(termId: string): boolean {
    const entry = this.entries.get(termId);
    if (entry === undefined) return false;
    this.entries.delete(termId);
    for (const listener of entry.listeners) listener.dispose();
    return true;
  }
}
