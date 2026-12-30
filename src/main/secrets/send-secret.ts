/**
 * Send a secret (RTM F-92): a key the user copied, into a project's `.env` on their server.
 *
 * A hand-over, not a store. The rules, each with its test (test/main/send-secret.test.ts):
 *  - The value never crosses to the page. Main reads the clipboard when the user presses
 *    Paste, as it does for the AI key; the page is told names and a length.
 *  - It is held in memory only: until it is sent, the box closes, or HOLD_MS passes. It is
 *    never written on this computer, logged, or put in an error.
 *  - `prepare` looks and changes nothing. `send` takes that plan's id, so where the value goes
 *    is what the user was shown, and a name already there is replaced only on their yes.
 *  - Afterwards the copied secret is taken off the clipboard, if it is still there, and a line
 *    for the agent, with names only, takes its place.
 */
import { randomBytes } from 'node:crypto';
import type { SecretPlan, SecretPrepareResult, SecretProblem, SecretRequest, SecretSendResult, SecretTakeResult } from '../../shared/ipc.js';
import { plainPath, tilde } from '../agents/tasks.js';
import type { RemoteOutcome } from '../ssh/host-service.js';
import {
  ENV_CHANGED_EXIT,
  ENV_CUT_SHORT_EXIT,
  ENV_GIT_UNSURE_EXIT,
  ENV_NAME,
  ENV_NO_ACCESS_EXIT,
  ENV_NOT_A_FILE_EXIT,
  ENV_NOT_IGNORED_EXIT,
  ENV_TRACKED_EXIT,
  ENV_UNREADABLE_EXIT,
  NO_SUCH_FOLDER_EXIT,
  parseSessionFolder,
  type EnvLine,
  type SessionFolder,
} from '../tmux/commands.js';
import { readCopied, writeValue, type EnvEntry } from './env-text.js';

export interface SecretSource {
  checkEnvFile(hostId: string, folder: SessionFolder, names: readonly string[]): Promise<RemoteOutcome>;
  saveEnvFile(hostId: string, folder: SessionFolder, lines: readonly EnvLine[]): Promise<RemoteOutcome>;
}

export interface SecretClipboard {
  read(): Promise<string>;
  write(text: string): Promise<void>;
}

export interface SecretControl {
  take(): Promise<SecretTakeResult>;
  prepare(request: SecretRequest): Promise<SecretPrepareResult>;
  send(planId: string, replace: boolean): Promise<SecretSendResult>;
  drop(): void;
}

export interface EnvCheck {
  git: 'ignored' | 'none';
  exists: boolean;
  /** Others on the server can read the file as it is now. */
  open: boolean;
  home: string;
  here: SessionFolder;
  has: string[];
}

/** The check's lines, or null if any is not what the script prints for these names. */
export function parseEnvCheck(stdout: string, asked: readonly string[]): EnvCheck | null {
  const lines = stdout.split('\n');
  const field = (index: number, label: string): string | null => {
    const line = lines[index];
    return line?.startsWith(`${label} `) === true ? line.slice(label.length + 1) : null;
  };
  const git = field(1, 'git');
  const file = field(2, 'file');
  const open = field(3, 'open');
  const home = field(4, 'home');
  const here = plainPath(field(5, 'here') ?? '');
  if (lines[0] !== '@@env' || lines.at(-1) !== '' || (git !== 'ignored' && git !== 'none') || home === null || here === null) {
    return null;
  }
  if ((file !== 'yes' && file !== 'no') || (open !== 'yes' && open !== 'no')) {
    return null;
  }
  const has = lines.slice(6, -1).map((line) => (line.startsWith('has ') ? line.slice(4) : ''));
  return has.every((name) => asked.includes(name)) ? { git, exists: file === 'yes', open: open === 'yes', home, here, has } : null;
}

const PROBLEMS: Readonly<Record<number, SecretProblem>> = {
  [NO_SUCH_FOLDER_EXIT]: 'no-such-folder',
  [ENV_NOT_IGNORED_EXIT]: 'not-ignored',
  [ENV_TRACKED_EXIT]: 'tracked',
  [ENV_GIT_UNSURE_EXIT]: 'git-unsure',
  [ENV_NOT_A_FILE_EXIT]: 'not-a-file',
  [ENV_NO_ACCESS_EXIT]: 'no-access',
  [ENV_UNREADABLE_EXIT]: 'unreadable',
  [ENV_CHANGED_EXIT]: 'changed',
  [ENV_CUT_SHORT_EXIT]: 'connection-lost',
};

function problemOf(outcome: RemoteOutcome): SecretProblem | null {
  if (!outcome.ok) {
    return outcome.problem === 'not-connected' ? 'not-connected' : outcome.problem === 'connection-lost' || outcome.problem === 'timed-out' ? 'connection-lost' : 'failed';
  }
  const { code } = outcome.result;
  return code === 0 ? null : code === null ? 'connection-lost' : (PROBLEMS[code] ?? 'failed');
}

/** What the user can paste to the agent: where the secret is, and never what it is. */
export function agentLine(names: readonly string[], file: string): string {
  const list = names.length <= 5 ? names.join(', ') : `${names.slice(0, 5).join(', ')} and ${String(names.length - 5)} more`;
  return names.length === 1
    ? `${list} is in ${file}. Read it from there when the code needs it; do not print it.`
    : `${list} are in ${file}. Read them from there when the code needs them; do not print them.`;
}

/** Whether the secret was still there and has been replaced. The secret is saved by now, so a clipboard that fails is said, not thrown. */
async function swapClipboard(clipboard: SecretClipboard, copied: string, line: string): Promise<boolean> {
  try {
    if ((await clipboard.read()) !== copied) {
      return false;
    }
    await clipboard.write(line);
    return true;
  } catch {
    return false;
  }
}

/** Long enough to fix a .gitignore and come back; not so long that a key is held all day. */
export const HOLD_MS = 10 * 60_000;

interface Draft {
  id: string;
  /** Exactly what was on the clipboard, to know later whether it still is. */
  copied: string;
  entries: EnvEntry[];
}

interface Held {
  plan: SecretPlan;
  hostId: string;
  folder: SessionFolder;
  lines: EnvLine[];
}

export function createSendSecret(source: SecretSource, clipboard: SecretClipboard): SecretControl {
  let draft: Draft | null = null;
  let held: Held | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const newId = (): string => randomBytes(16).toString('base64url');
  const drop = (): void => {
    clearTimeout(timer);
    draft = null;
    held = null;
  };

  return {
    drop,
    async take() {
      drop();
      const copied = await clipboard.read();
      // Again: pressed twice, the first answer must not leave a timer of its own behind.
      drop();
      const read = readCopied(copied);
      if (!read.ok) {
        return read;
      }
      draft = { id: newId(), copied, entries: read.entries };
      timer = setTimeout(drop, HOLD_MS);
      timer.unref();
      const names = read.entries.flatMap((entry) => entry.name ?? []);
      return { ok: true, draft: { id: draft.id, names, length: names.length === 0 ? (read.entries[0]?.value.length ?? 0) : null } };
    },
    async prepare(request) {
      held = null;
      const from = draft;
      const folder = parseSessionFolder(request.folder);
      if (from === null || from.id !== request.draftId) {
        return { ok: false, problem: 'expired' };
      }
      const entries = from.entries.map((entry) => ({ name: entry.name ?? request.name, written: writeValue(entry.value) }));
      const names = entries.map((entry) => entry.name);
      if (folder === null || !names.every((name) => ENV_NAME.test(name))) {
        return { ok: false, problem: 'failed' };
      }
      const outcome = await source.checkEnvFile(request.hostId, folder, names);
      const problem = problemOf(outcome);
      if (problem !== null || !outcome.ok) {
        return { ok: false, problem: problem ?? 'failed' };
      }
      const check = parseEnvCheck(outcome.result.stdout, names);
      if (check === null) {
        return { ok: false, problem: 'failed' };
      }
      // Closed, or something else pasted, while the server was answering.
      if (draft !== from) {
        return { ok: false, problem: 'expired' };
      }
      const lines: EnvLine[] = [];
      for (const { name, written } of entries) {
        if (written === null) {
          return { ok: false, problem: 'failed' };
        }
        lines.push({ name, written, mayReplace: check.has.includes(name) });
      }
      const plan: SecretPlan = {
        id: newId(),
        names,
        replaces: names.filter((name) => check.has.includes(name)),
        file: tilde(`${check.here === '/' ? '' : check.here}/.env`, check.home),
        isNew: !check.exists,
        git: check.git,
        wasOpen: check.open,
      };
      held = { plan, hostId: request.hostId, folder: check.here, lines };
      return { ok: true, plan };
    },
    async send(planId, replace) {
      const from = draft;
      const now = held;
      if (from === null || now === null || now.plan.id !== planId) {
        return { ok: false, problem: 'expired' };
      }
      if (now.plan.replaces.length > 0 && !replace) {
        return { ok: false, problem: 'would-replace' };
      }
      // A plan is good for one press; the draft stays, so a failed send can be tried again.
      held = null;
      const outcome = await source.saveEnvFile(now.hostId, now.folder, now.lines);
      const problem = problemOf(outcome);
      if (problem !== null || !outcome.ok || outcome.result.stdout.trim() !== '@@saved') {
        return { ok: false, problem: problem ?? 'failed' };
      }
      const line = agentLine(now.plan.names, now.plan.file);
      // Something copied since is the user's, and stays.
      const cleared = await swapClipboard(clipboard, from.copied, line);
      if (draft === from) {
        drop();
      }
      return { ok: true, line, cleared };
    },
  };
}

/** Until main wires in the real one: nothing can be taken or sent. */
export function noSecrets(): SecretControl {
  return {
    take: () => Promise.resolve({ ok: false, problem: 'empty' }),
    prepare: () => Promise.resolve({ ok: false, problem: 'expired' }),
    send: () => Promise.resolve({ ok: false, problem: 'expired' }),
    drop: () => undefined,
  };
}
