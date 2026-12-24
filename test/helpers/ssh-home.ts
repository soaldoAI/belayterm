/**
 * Points the ssh-config loader at `test/fixtures/ssh-home/` while the config itself keeps
 * saying `~/.ssh/...`.
 *
 * The expected output was captured inside a container as the user `alice`, whose home is
 * `/home/alice` (see `capture.sh` there). So the tests ARE alice: same home, same local user,
 * POSIX paths on every platform. Only the bytes come from somewhere else — any read under
 * `/home/alice/.ssh` is served from the fixture's `dot-ssh/`.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, posix } from 'node:path';

import type { ConfigEnvironment, ConfigFiles } from '../../src/main/ssh/config-load';
import { repoPath } from './source';

export const FIXTURE_HOME = '/home/alice';
export const FIXTURE_ROOT = repoPath('test', 'fixtures', 'ssh-home');

const VIRTUAL_SSH_DIR = `${FIXTURE_HOME}/.ssh`;

/** Null for anything outside the fixture: a test must not be able to read the real ~/.ssh. */
function onDisk(virtualPath: string): string | null {
  const normalised = posix.normalize(virtualPath);
  if (normalised !== VIRTUAL_SSH_DIR && !normalised.startsWith(`${VIRTUAL_SSH_DIR}/`)) {
    return null;
  }
  return join(FIXTURE_ROOT, 'dot-ssh', ...normalised.slice(VIRTUAL_SSH_DIR.length).split('/'));
}

export const fixtureFiles: ConfigFiles = {
  read(path) {
    const real = onDisk(path);
    if (real === null || !existsSync(real) || !statSync(real).isFile()) {
      return Promise.resolve({ ok: false, reason: 'missing' });
    }
    return Promise.resolve({ ok: true, text: readFileSync(real, 'utf8') });
  },
  list(directory) {
    const real = onDisk(directory);
    if (real === null || !existsSync(real) || !statSync(real).isDirectory()) {
      return Promise.resolve([]);
    }
    return Promise.resolve(readdirSync(real));
  },
};

export function fixtureEnvironment(
  env: Readonly<Record<string, string | undefined>> = {},
): ConfigEnvironment {
  return { homeDir: FIXTURE_HOME, localUser: 'alice', env, path: posix };
}

/** The aliases `capture.sh` asked the real `ssh` about. */
export function capturedAliases(): string[] {
  return readFileSync(join(FIXTURE_ROOT, 'aliases.txt'), 'utf8')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

/** One alias's `ssh -G` output: keyword → every value printed for it, in order. */
export function capturedOutput(alias: string): Map<string, string[]> {
  const text = readFileSync(join(FIXTURE_ROOT, 'expected', `${alias}.txt`), 'utf8');
  const output = new Map<string, string[]>();
  for (const line of text.split('\n')) {
    if (line === '') continue;
    const space = line.indexOf(' ');
    const keyword = line.slice(0, space);
    output.set(keyword, [...(output.get(keyword) ?? []), line.slice(space + 1)]);
  }
  return output;
}
