// A new session in a folder (owner 2026-12-26). The folder rides on stdin; these run the real
// script under a real /bin/sh, with a stand-in tmux that reports where it was started.
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import {
  NO_SUCH_FOLDER_EXIT,
  newSessionInFolderCommand,
  parseSessionFolder,
  parseSessionName,
  sessionFolderInput,
  type SessionFolder,
} from '../../src/main/tmux/commands';

describe('parseSessionFolder', () => {
  it('takes ~, ~/… and absolute paths, spaces and quotes and $ included', () => {
    for (const folder of ['~', '~/code/app', '/srv/my app', "/srv/it's", '/srv/$(id)', '/srv/#(x)', '/srv/café']) {
      expect(parseSessionFolder(folder), folder).toBe(folder);
    }
  });

  it('refuses anything that is not one line of a ~ or absolute path', () => {
    for (const folder of ['', 'code', '~alice/x', '-c', '/a\nb', '/a\rb', '/a\u0000b', '/a\u0085b', '/a\ufffdb', '/a\u2029b', `/${'x'.repeat(1024)}`, 7, null]) {
      expect(parseSessionFolder(folder), JSON.stringify(folder)).toBeNull();
    }
  });

  it('is sent as the folder and one newline', () => {
    expect(sessionFolderInput('~/a b' as SessionFolder).toString('utf8')).toBe('~/a b\n');
    expect(() => sessionFolderInput('/a\nb' as SessionFolder)).toThrow();
  });
});

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The script runs on the remote host, always a POSIX shell; Windows has no /bin/sh.
describe.skipIf(process.platform === 'win32')('the script, run by a real sh', () => {
  function setUp() {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'belayterm-folder-')));
    homes.push(home);
    const bin = join(home, 'bin');
    mkdirSync(bin);
    // Stand-in tmux: records where it was started and what it was asked.
    writeFileSync(join(bin, 'tmux'), `#!/bin/sh\npwd > "${home}/started-in"\nprintf '%s\\n' "$@" > "${home}/args"\n`);
    chmodSync(join(bin, 'tmux'), 0o755);
    const run = (folder: string) => {
      const command = newSessionInFolderCommand(parseSessionName('dev')!);
      return spawnSync('/bin/sh', ['-c', command], {
        input: sessionFolderInput(parseSessionFolder(folder)!),
        env: { HOME: home, PATH: `${bin}:/usr/bin:/bin` },
        encoding: 'utf8',
      });
    };
    return { home, run };
  }

  it.each(['my app', "it's", '$(touch pwned)', '#(touch pwned)', 'a;b', 'back`tick`'])(
    'starts tmux inside ~/%s, a name the shell and tmux take as it is',
    (name) => {
      const { home, run } = setUp();
      mkdirSync(join(home, name));
      const result = run(`~/${name}`);
      expect(result.status).toBe(0);
      expect(readFileSync(join(home, 'started-in'), 'utf8').trim()).toBe(join(home, name));
      expect(readFileSync(join(home, 'args'), 'utf8')).toBe('new-session\n-d\n-s\ndev\n');
      expect(existsSync(join(home, 'pwned'))).toBe(false);
      expect(existsSync(join(home, name, 'pwned'))).toBe(false);
    },
  );

  it('takes ~ as the home folder, and an absolute path as it is', () => {
    const { home, run } = setUp();
    expect(run('~').status).toBe(0);
    expect(readFileSync(join(home, 'started-in'), 'utf8').trim()).toBe(home);
    mkdirSync(join(home, 'abs'));
    expect(run(join(home, 'abs')).status).toBe(0);
    expect(readFileSync(join(home, 'started-in'), 'utf8').trim()).toBe(join(home, 'abs'));
  });

  it('starts nothing when there is no such folder', () => {
    const { home, run } = setUp();
    expect(run('~/nope').status).toBe(NO_SUCH_FOLDER_EXIT);
    expect(existsSync(join(home, 'started-in'))).toBe(false);
  });
});
