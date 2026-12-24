/**
 * Reads `~/.ssh/config` and everything it `Include`s into one tree, so that deciding what a
 * host's options are (`config-resolve.ts`) needs no further I/O and can be tested as a pure
 * function.
 *
 * The filesystem is passed in rather than imported. That is what lets the tests point this at
 * a fixture directory while the config itself still says `~/.ssh/...`, exactly as a real one
 * does — see `test/fixtures/ssh-home/`.
 *
 * Nothing here logs. A path under `~/.ssh` names hosts as often as not, and CLAUDE.md keeps
 * hostnames out of logs without exception.
 */
import { readdir, readFile, stat } from 'node:fs/promises';
import type { PlatformPath } from 'node:path';
import { matchesPattern, parseConfigText, type ConfigLine } from './config-syntax.js';

export type ConfigEntry =
  | { kind: 'directive'; line: ConfigLine }
  /** An `Include`, already expanded. Empty when it matched no readable file. */
  | { kind: 'include'; files: ConfigTree[] };

export interface ConfigTree {
  entries: ConfigEntry[];
}

/** Why the config could not be used. Deliberately coarse: it crosses to the renderer. */
export type ConfigLoadProblem = 'unreadable' | 'unsafe-permissions';

export interface LoadedConfig {
  tree: ConfigTree;
  /** Set only for the top-level file. A bad `Include` is skipped, as a missing one is. */
  problem: ConfigLoadProblem | null;
}

export type ReadResult =
  | { ok: true; text: string }
  | { ok: false; reason: 'missing' | ConfigLoadProblem };

export interface ConfigFiles {
  read(path: string): Promise<ReadResult>;
  /** Entry names in a directory, or [] when it cannot be listed. */
  list(directory: string): Promise<string[]>;
}

/** Everything about the machine and user that changes what a config means. */
export interface ConfigEnvironment {
  homeDir: string;
  localUser: string;
  env: Readonly<Record<string, string | undefined>>;
  path: Pick<PlatformPath, 'join' | 'isAbsolute' | 'parse' | 'sep'>;
}

/** OpenSSH's READCONF_MAX_DEPTH. Also what stops a file that includes itself. */
const MAX_INCLUDE_DEPTH = 16;

/** A config file is a few kilobytes. Anything this large is not one. */
const MAX_CONFIG_BYTES = 1024 * 1024;

/** `~` and `~/…` only. `~otheruser` would need the passwd database and is left alone. */
export function expandHome(value: string, environment: ConfigEnvironment): string {
  if (value === '~') {
    return environment.homeDir;
  }
  if (value.startsWith('~/')) {
    return environment.path.join(environment.homeDir, value.slice(2));
  }
  return value;
}

/** `${NAME}` from the environment. Null when a variable is unset, which voids the value. */
export function expandEnvironment(value: string, environment: ConfigEnvironment): string | null {
  let missing = false;
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_whole, name: string) => {
    const found = environment.env[name];
    if (found === undefined) {
      missing = true;
      return '';
    }
    return found;
  });
  return missing ? null : expanded;
}

async function expandGlob(
  pattern: string,
  files: ConfigFiles,
  environment: ConfigEnvironment,
): Promise<string[]> {
  if (!/[*?]/.test(pattern)) {
    return [pattern];
  }
  const { path } = environment;
  const { root } = path.parse(pattern);
  const segments = pattern
    .slice(root.length)
    .split(path.sep === '\\' ? /[\\/]+/ : /\/+/)
    .filter((segment) => segment !== '');

  let bases = [root];
  for (const segment of segments) {
    if (!/[*?]/.test(segment)) {
      bases = bases.map((base) => path.join(base, segment));
      continue;
    }
    const next: string[] = [];
    for (const base of bases) {
      for (const name of await files.list(base)) {
        // glob(3): a wildcard does not match a leading dot unless the pattern spells one.
        if (name.startsWith('.') && !segment.startsWith('.')) {
          continue;
        }
        if (matchesPattern(name, segment)) {
          next.push(path.join(base, name));
        }
      }
    }
    bases = next;
  }
  // glob(3) sorts, and the order decides which of two included files wins a duplicate Host.
  return bases.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

async function loadTree(
  text: string,
  files: ConfigFiles,
  environment: ConfigEnvironment,
  depth: number,
): Promise<ConfigTree> {
  const entries: ConfigEntry[] = [];
  for (const line of parseConfigText(text)) {
    if (line.keyword !== 'include') {
      entries.push({ kind: 'directive', line });
      continue;
    }

    const included: ConfigTree[] = [];
    if (depth < MAX_INCLUDE_DEPTH) {
      for (const argument of line.args) {
        const withEnvironment = expandEnvironment(argument, environment);
        if (withEnvironment === null) {
          continue;
        }
        const expanded = expandHome(withEnvironment, environment);
        // ssh_config(5): a relative Include in a user config is relative to ~/.ssh, NOT to
        // the file doing the including.
        const anchored = environment.path.isAbsolute(expanded)
          ? expanded
          : environment.path.join(environment.homeDir, '.ssh', expanded);
        for (const match of await expandGlob(anchored, files, environment)) {
          const result = await files.read(match);
          if (result.ok) {
            included.push(await loadTree(result.text, files, environment, depth + 1));
          }
        }
      }
    }
    // Kept even when empty, so the position of the Include in its block is preserved.
    entries.push({ kind: 'include', files: included });
  }
  return { entries };
}

export function userConfigPath(environment: ConfigEnvironment): string {
  return environment.path.join(environment.homeDir, '.ssh', 'config');
}

/** Never rejects: a config that cannot be read is an empty host list plus a reason. */
export async function loadUserConfig(
  files: ConfigFiles,
  environment: ConfigEnvironment,
): Promise<LoadedConfig> {
  const result = await files.read(userConfigPath(environment));
  if (!result.ok) {
    // No config at all is the ordinary state of a fresh machine, not a problem to report.
    return { tree: { entries: [] }, problem: result.reason === 'missing' ? null : result.reason };
  }
  return { tree: await loadTree(result.text, files, environment, 0), problem: null };
}

/**
 * The real filesystem, with OpenSSH's own ownership rule: a config that someone else can
 * write is a config someone else can use to point a familiar alias at their own machine, so
 * `ssh` refuses it ("Bad owner or permissions") and so do we.
 */
export const diskConfigFiles: ConfigFiles = {
  async read(path) {
    try {
      const info = await stat(path);
      if (!info.isFile()) {
        return { ok: false, reason: 'missing' };
      }
      if (info.size > MAX_CONFIG_BYTES) {
        return { ok: false, reason: 'unreadable' };
      }
      // Windows has no uid and no mode bits worth reading; OpenSSH skips the check there too.
      const uid = process.platform === 'win32' ? undefined : process.getuid?.();
      if (uid !== undefined && ((info.uid !== 0 && info.uid !== uid) || (info.mode & 0o022) !== 0)) {
        return { ok: false, reason: 'unsafe-permissions' };
      }
      return { ok: true, text: await readFile(path, 'utf8') };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      return { ok: false, reason: code === 'ENOENT' || code === 'ENOTDIR' ? 'missing' : 'unreadable' };
    }
  },
  async list(directory) {
    try {
      return await readdir(directory);
    } catch {
      return [];
    }
  },
};
