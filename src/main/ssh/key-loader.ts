/**
 * Puts the keys a host's config names into the user's SSH agent, the way `ssh` on a Mac does
 * for them in Terminal — so that a host which works there works here (DESIGN §6, "Keys").
 *
 * belayterm still never opens a private key. The system's own `ssh-add` does, at a path the
 * user's ~/.ssh/config names with IdentityFile (CLAUDE.md security rule 2: the user pointed at
 * it). A passphrase, when one is needed, comes from the macOS Keychain or from a native macOS
 * dialog run by `ssh-add` itself through SSH_ASKPASS; it passes from that dialog to `ssh-add`
 * and never through this process, the renderer, a log, or a file (rule 1). Nothing is saved
 * to the Keychain: that stays the user's choice, made with their own `ssh-add`.
 *
 * A key with no `.pub` beside it — AWS's `.pem` files, typically — cannot be matched against the
 * agent by belayterm. For those, `ssh-keygen -y` derives the PUBLIC half (the system tool
 * reads the key, and prints only the public line, which is all belayterm takes). With `-P ''`
 * a key that has a passphrase fails at once instead of prompting, and is left as before.
 *
 * Loading is macOS only, for now. Elsewhere the agent is the user's to fill, and the sidebar
 * says so; deriving a public half (derivePublicKey) runs everywhere but Windows.
 */
import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';

import { parsePublicKeyLine } from './public-keys.js';

export interface KeyLoader {
  /**
   * The public key blob of a key file that has no `.pub`, worked out by `ssh-keygen -y`; null
   * when it cannot be (a passphrase, not a key, not there). Never prompts.
   */
  publicKeyOf(file: string, signal: AbortSignal): Promise<Buffer | null>;
  /**
   * Asks the agent at `socket` to hold the keys at `files`. Resolves whatever happens — the
   * connection attempt that follows is what reports success or failure — and never rejects.
   * `stillMissing` is asked again after the Keychain step, so a key found there is not
   * prompted for.
   */
  load(
    files: readonly string[],
    socket: string,
    stillMissing: (files: readonly string[]) => Promise<string[]>,
    signal: AbortSignal,
  ): Promise<void>;
}

/** Runs a program; resolves with its exit code, or null if it could not run or was stopped. */
export type RunProgram = (
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal: AbortSignal,
) => Promise<number | null>;

/** Runs a program; resolves with what it printed if it exited 0, otherwise null. */
export type RunForOutput = (
  file: string,
  args: readonly string[],
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal: AbortSignal,
) => Promise<string | null>;

/** Fixed paths: never looked up on PATH, which a GUI app inherits from launchd, not the user. */
export const SSH_ADD = '/usr/bin/ssh-add';
export const SSH_KEYGEN = '/usr/bin/ssh-keygen';

/** Deriving a public key takes milliseconds; anything slower is not going to finish. */
export const PUBLIC_KEY_TIMEOUT_MS = 5_000;

/** Long enough to type a passphrase; short enough that a dialog left open does not hang forever. */
export const PROMPT_TIMEOUT_MS = 120_000;
export const KEYCHAIN_TIMEOUT_MS = 15_000;

/**
 * Options for both runners. `detached` puts the program in a new session with no controlling
 * terminal, so nothing can ever prompt in the Terminal window belayterm was started from
 * (`npm start`) and wait there unseen. execFile passes it to spawn; Node's types for execFile
 * just do not list it, hence the explicit intersection rather than a cast.
 */
function quietOptions(
  env: Readonly<Record<string, string>>,
  timeoutMs: number,
  signal: AbortSignal,
): ExecFileOptionsWithStringEncoding & { detached: boolean } {
  return { env: { ...env }, timeout: timeoutMs, signal, windowsHide: true, detached: true, maxBuffer: 64 * 1024, encoding: 'utf8' };
}

/**
 * Output is discarded, never logged: ssh-add's messages carry key paths and comments, which
 * often hold a username or hostname.
 */
const runQuietly: RunProgram = (file, args, env, timeoutMs, signal) =>
  new Promise((resolve) => {
    execFile(file, [...args], quietOptions(env, timeoutMs, signal), (error) => {
      if (error === null) {
        resolve(0);
        return;
      }
      const code = (error as { code?: unknown }).code;
      resolve(typeof code === 'number' ? code : null);
    });
  });

/** Only stdout, and only on success. stderr is dropped: it names the key file. */
const runForOutputQuietly: RunForOutput = (file, args, env, timeoutMs, signal) =>
  new Promise((resolve) => {
    execFile(file, [...args], quietOptions(env, timeoutMs, signal), (error, stdout) => {
      resolve(error === null ? stdout : null);
    });
  });

/**
 * A path ssh-add may be given: absolute, and no `-` at the start that it could read as an
 * option (it is passed after `--` as well). IdentityFile values are already expanded to
 * absolute paths by config-resolve.ts.
 */
export function isLoadablePath(file: string): boolean {
  return file.startsWith('/') && !file.includes('\0') && file.length <= 4096;
}

/**
 * The public blob of a key file with no `.pub`, by `ssh-keygen -y`. Every platform with OpenSSH
 * at the fixed path, not only macOS: without it a `.pem` cannot be put first among the agent's
 * keys, and a server that allows six attempts hangs up before reaching it (found 2026-12-23
 * with 24 keys in an agent).
 */
export async function derivePublicKey(
  file: string,
  signal: AbortSignal,
  homeDir: string,
  runForOutput: RunForOutput = runForOutputQuietly,
): Promise<Buffer | null> {
  if (!isLoadablePath(file) || signal.aborted) {
    return null;
  }
  const printed = await runForOutput(
    SSH_KEYGEN,
    ['-y', '-P', '', '-f', file],
    { HOME: homeDir, PATH: '/usr/bin:/bin:/usr/sbin:/sbin' },
    PUBLIC_KEY_TIMEOUT_MS,
    signal,
  ).catch(() => null);
  return printed === null ? null : parsePublicKeyLine(printed);
}

export function macKeyLoader(options: {
  askpass: string;
  homeDir: string;
  run?: RunProgram;
  runForOutput?: RunForOutput;
}): KeyLoader {
  const run = options.run ?? runQuietly;
  const runForOutput = options.runForOutput ?? runForOutputQuietly;
  /*
   * One at a time. Several hosts often share one key; connecting them together must not
   * stack several passphrase dialogs for it. Each waits its turn, then asks again what is
   * still missing — usually nothing, because the first one loaded it.
   */
  let queue: Promise<void> = Promise.resolve();

  const environment = (socket: string): Record<string, string> => ({
    SSH_AUTH_SOCK: socket,
    HOME: options.homeDir,
    PATH: '/usr/bin:/bin:/usr/sbin:/sbin',
  });

  const loadNow = async (
    files: readonly string[],
    socket: string,
    stillMissing: (files: readonly string[]) => Promise<string[]>,
    signal: AbortSignal,
  ): Promise<void> => {
    const candidates = files.filter(isLoadablePath);
    if (candidates.length === 0 || signal.aborted) {
      return;
    }
    let missing = await stillMissing(candidates);
    if (missing.length === 0) {
      return;
    }
    // Every key whose passphrase the user already keeps in the Keychain, with no prompt —
    // exactly what makes `ssh <host>` in Terminal "just work" after a restart.
    await run(SSH_ADD, ['--apple-load-keychain'], environment(socket), KEYCHAIN_TIMEOUT_MS, signal);
    missing = await stillMissing(missing);
    for (const file of missing) {
      if (signal.aborted) {
        return;
      }
      await run(
        SSH_ADD,
        ['--', file],
        {
          ...environment(socket),
          SSH_ASKPASS: options.askpass,
          // Use the dialog even without a terminal or DISPLAY (OpenSSH 8.4+; macOS has 9.x).
          SSH_ASKPASS_REQUIRE: 'force',
        },
        PROMPT_TIMEOUT_MS,
        signal,
      );
    }
  };

  return {
    publicKeyOf(file, signal) {
      return derivePublicKey(file, signal, options.homeDir, runForOutput);
    },
    load(files, socket, stillMissing, signal) {
      const turn = queue.then(() => loadNow(files, socket, stillMissing, signal)).catch(() => undefined);
      queue = turn;
      return turn;
    },
  };
}
