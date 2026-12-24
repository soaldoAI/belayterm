/**
 * Runs a host's `ProxyCommand`, as `ssh` does, and carries the SSH connection over its
 * stdin/stdout. The one place in the SSH layer that starts a process.
 *
 * What it runs, so an auditor can answer "what does this app execute": exactly the
 * `ProxyCommand` line from the user's own ~/.ssh/config, with OpenSSH's %-tokens filled in,
 * through the user's shell — `$SHELL -c "exec <command>"`, OpenSSH's own spelling. The config
 * file was already refused if anyone but its owner could write to it (config-load.ts), which
 * is the same bar `ssh` sets before trusting it.
 *
 * `Match exec` is NOT run here or anywhere: it can change which settings apply, so running it
 * on every config read would execute things merely by listing hosts.
 *
 * The command's stderr is discarded, never logged: it is where tools like
 * `aws ssm start-session` print hostnames and instance ids.
 */
import { spawn } from 'node:child_process';
import { Duplex, Transform } from 'node:stream';

import type { HostStateReason } from '../../shared/ipc.js';

export interface ProxyTokens {
  /** %h — the HostName the config resolved. */
  hostName: string;
  /** %p */
  port: number;
  /** %r — the remote user. */
  user: string;
  /** %n — the name as the user typed it (the alias). */
  alias: string;
  /** %u */
  localUser: string;
  /** %d */
  homeDir: string;
}

/**
 * OpenSSH's `percent_expand` for the tokens ProxyCommand takes. Null when the command uses a
 * token this app does not know: guessing would run something other than what `ssh` would.
 */
export function expandProxyCommand(command: string, tokens: ProxyTokens): string | null {
  const values: Readonly<Record<string, string>> = {
    '%': '%',
    h: tokens.hostName,
    p: String(tokens.port),
    r: tokens.user,
    n: tokens.alias,
    u: tokens.localUser,
    d: tokens.homeDir,
  };
  let out = '';
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index];
    if (char !== '%') {
      out += char;
      continue;
    }
    const value = values[command[index + 1] ?? ''];
    if (value === undefined) {
      return null;
    }
    out += value;
    index += 1;
  }
  return out;
}

export interface ProxyProcess {
  /** The SSH byte stream: the command's stdout in, its stdin out. */
  stream: Duplex;
  /** True once the command has exited, failed to start, or closed its stdout. */
  ended(): boolean;
  /** Resolves once the command has exited and its output is read, or after a short wait. */
  closed(): Promise<void>;
  /** Why it stopped, read from its exit code and what it printed to stderr. */
  problem(): ProxyFailureReason;
  kill(): void;
}

export type ProxyFailureReason = Extract<
  HostStateReason,
  | 'proxy-command-failed'
  | 'proxy-command-not-found'
  | 'proxy-aws-plugin-missing'
  | 'proxy-aws-profile-missing'
  | 'proxy-aws-no-credentials'
  | 'proxy-aws-denied'
  | 'proxy-aws-target-offline'
  | 'proxy-tls-failed'
>;

/** Enough of stderr to classify; never sent anywhere (it can name the host). */
const STDERR_KEPT = 8 * 1024;

/*
 * Each pattern is from the real AWS CLI v2 and shells (test/fixtures/proxy/), most specific
 * first. Anything else stays the generic 'proxy-command-failed'.
 */
const PROXY_FAILURES: readonly (readonly [RegExp, ProxyFailureReason])[] = [
  [/SessionManagerPlugin is not found/, 'proxy-aws-plugin-missing'],
  [/The config profile \(.*\) could not be found/, 'proxy-aws-profile-missing'],
  [/\(NoCredentials\)|Unable to locate credentials/, 'proxy-aws-no-credentials'],
  [/\(TargetNotConnected\)/, 'proxy-aws-target-offline'],
  [/\(403\)|AccessDenied|UnrecognizedClient|InvalidClientTokenId/, 'proxy-aws-denied'],
  [/SSL validation failed|certificate signed by unknown authority|CERTIFICATE_VERIFY_FAILED/, 'proxy-tls-failed'],
  [
    /command not found|: not found|No such file or directory|is not recognized as an internal or external command/,
    'proxy-command-not-found',
  ],
];

/** The cause of a ProxyCommand's failure, from what it printed and how it exited. */
export function classifyProxyFailure(stderr: string, exitCode: number | null): ProxyFailureReason {
  for (const [pattern, reason] of PROXY_FAILURES) {
    if (pattern.test(stderr)) {
      return reason;
    }
  }
  // 127: a POSIX shell's "not found". 9009: cmd.exe's.
  return exitCode === 127 || exitCode === 9009 ? 'proxy-command-not-found' : 'proxy-command-failed';
}

/**
 * How the command is started. POSIX: the user's shell, as `ssh` does. Windows: Win32-OpenSSH
 * hands a ProxyCommand to cmd.exe, so this does too (`/d` skips AutoRun, `/s /c "…"` keeps the
 * command's own quoting), and a config that works with `ssh` in a Windows terminal works here.
 */
export function proxyCommandInvocation(
  command: string,
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; verbatim: boolean } {
  if (platform === 'win32') {
    const comspec = env['ComSpec'] ?? env['COMSPEC'];
    const file = comspec !== undefined && comspec !== '' ? comspec : 'cmd.exe';
    return { file, args: ['/d', '/s', '/c', `"${command}"`], verbatim: true };
  }
  const shell = env['SHELL'] !== undefined && env['SHELL'] !== '' ? env['SHELL'] : '/bin/sh';
  return { file: shell, args: ['-c', `exec ${command}`], verbatim: false };
}

export function startProxyCommand(command: string, env: NodeJS.ProcessEnv): ProxyProcess {
  const invocation = proxyCommandInvocation(command, env);
  const child = spawn(invocation.file, invocation.args, {
    // stderr is read, not shown: only classifyProxyFailure's verdict leaves this module.
    stdio: ['pipe', 'pipe', 'pipe'],
    env,
    windowsHide: true,
    windowsVerbatimArguments: invocation.verbatim,
  });
  let ended = false;
  let stderr = '';
  let exitCode: number | null = null;
  const markEnded = (): void => {
    ended = true;
  };
  const closed = new Promise<void>((resolve) => {
    child.once('close', () => resolve());
    child.once('error', () => resolve());
  });
  child.stderr.on('data', (chunk: Buffer) => {
    stderr = (stderr + chunk.toString('utf8')).slice(-STDERR_KEPT);
  });
  child.stderr.on('error', () => undefined);
  child.once('error', markEnded);
  child.once('exit', (code) => {
    exitCode = code;
    markEnded();
  });
  child.stdout.once('end', markEnded);
  // Writing to a command that has exited is EPIPE. The stream's close reports it; an
  // unhandled 'error' here would take the whole main process down instead.
  child.stdin.on('error', () => undefined);
  child.stdout.on('error', () => undefined);

  /*
   * What the command printed before the server's SSH greeting. Session Manager's plugin
   * writes its own failures there, on stdout ("Unable to establish session connection: tls:
   * failed to verify certificate…", captured 2026-12-23), so stderr alone misses them. Every
   * byte is passed on untouched; only the start is kept, for classifyProxyFailure.
   */
  let prelude = '';
  let preludeDone = false;
  const tap = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      if (!preludeDone) {
        prelude += chunk.toString('latin1');
        const banner = prelude.indexOf('SSH-');
        if (banner !== -1 || prelude.length >= STDERR_KEPT) {
          prelude = prelude.slice(0, banner === -1 ? STDERR_KEPT : banner);
          preludeDone = true;
        }
      }
      done(null, chunk);
    },
  });
  tap.on('error', () => undefined);
  child.stdout.pipe(tap);
  const stream = Duplex.from({ readable: tap, writable: child.stdin });
  stream.on('error', () => undefined);
  return {
    stream,
    ended: () => ended,
    // A command that closed its stdout may not have exited yet; wait a moment for its last
    // words, never long: the user is looking at a spinner.
    closed: () => Promise.race([closed, new Promise<void>((resolve) => setTimeout(resolve, 2_000))]),
    problem: () => classifyProxyFailure(`${stderr}\n${prelude}`, exitCode),
    kill: () => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
      }
    },
  };
}

/** Matches the marker printed around $PATH by the login-shell probe below. */
const PATH_MARKER = '__BELAYTERM_PATH__';

let cachedEnvironment: Promise<NodeJS.ProcessEnv> | null = null;

/**
 * Where Homebrew and most macOS installers put command-line tools. Searched after the login
 * shell's own PATH, and on their own when the shell did not answer: the first tester's
 * `aws` lives in /opt/homebrew/bin, `ssh <host>` worked in Terminal, and belayterm said
 * "ProxyCommand stopped before connecting" (2026-12-23).
 */
export const MACOS_TOOL_DIRECTORIES = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin', '/usr/local/sbin'];

/** The login shell's PATH, then the app's own, then the usual tool folders; each once. */
export function macosProxyPath(loginPath: string | null, basePath: string | undefined): string {
  const parts = [...(loginPath ?? '').split(':'), ...(basePath ?? '').split(':'), ...MACOS_TOOL_DIRECTORIES];
  return parts.filter((part, index, all) => part !== '' && all.indexOf(part) === index).join(':');
}

/**
 * The environment to run a ProxyCommand in.
 *
 * On macOS an app started from the Dock or Finder gets launchd's minimal PATH
 * (/usr/bin:/bin:/usr/sbin:/sbin), so `aws` from Homebrew — the usual ProxyCommand — would
 * be "command not found", although the same config works in Terminal and in Cursor. VS Code
 * and Cursor solve this by asking the user's login shell for its PATH once at startup; this
 * does the same, and only reads PATH from it. A shell that does not answer in time (a heavy
 * .zshrc) is asked again on the next connection rather than remembered as a failure, and the
 * usual tool folders are searched either way.
 */
export function proxyCommandEnvironment(
  platform: NodeJS.Platform = process.platform,
  base: NodeJS.ProcessEnv = process.env,
  probe: (base: NodeJS.ProcessEnv) => Promise<string | null> = loginShellPath,
): Promise<NodeJS.ProcessEnv> {
  if (platform !== 'darwin') {
    return Promise.resolve(base);
  }
  if (cachedEnvironment !== null) {
    return cachedEnvironment;
  }
  const pending = probe(base).then((loginPath) => {
    if (loginPath === null) {
      // Not cached: the next connection asks the shell again.
      cachedEnvironment = null;
    }
    return { ...base, PATH: macosProxyPath(loginPath, base['PATH']) };
  });
  cachedEnvironment = pending;
  return pending;
}

/** For tests: forget the probed environment. */
export function resetProxyCommandEnvironment(): void {
  cachedEnvironment = null;
}

function loginShellPath(base: NodeJS.ProcessEnv): Promise<string | null> {
  return new Promise((resolve) => {
    const shell = base['SHELL'] !== undefined && base['SHELL'] !== '' ? base['SHELL'] : '/bin/zsh';
    let output = '';
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(shell, ['-l', '-i', '-c', `printf '%s' "${PATH_MARKER}$PATH${PATH_MARKER}"`], {
        stdio: ['ignore', 'pipe', 'ignore'],
        env: base,
        // A login shell with oh-my-zsh, nvm or conda can take several seconds to start.
        timeout: 15_000,
      });
    } catch {
      resolve(null);
      return;
    }
    child.stdout?.on('data', (chunk: Buffer) => {
      if (output.length < 64 * 1024) {
        output += chunk.toString('utf8');
      }
    });
    child.once('error', () => resolve(null));
    child.once('close', () => {
      const found = new RegExp(`${PATH_MARKER}([^\\0]*?)${PATH_MARKER}`).exec(output);
      resolve(found?.[1] ?? null);
    });
  });
}
