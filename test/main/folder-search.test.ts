/**
 * Searching the server's folders for a Folder box (owner 2026-12-31). What a text asks for, the
 * real script under a real /bin/sh and find, and what the channel refuses.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { folderSearchCommand, MAX_FOLDERS_SHOWN, parseFoundFolders, planFolderSearch } from '../../src/main/folder-search';
import { findFoldersInput, MAX_FOLDERS_FOUND, type SessionFolder } from '../../src/main/tmux/commands';

describe('what a text asks for', () => {
  it.each([
    ['~', 'inside', '~', ''],
    ['~/', 'inside', '~', ''],
    ['~/Doc', 'inside', '~', 'Doc'],
    ['~/code/', 'inside', '~/code', ''],
    ['/', 'inside', '/', ''],
    ['/srv', 'inside', '/', 'srv'],
    ['/srv/my app/we', 'inside', '/srv/my app', 'we'],
    ['~/.con', 'inside-hidden', '~', '.con'],
    ['shop', 'below', '~', 'shop'],
  ])('%s', (text, kind, folder, name) => {
    expect(planFolderSearch(text)).toEqual({ kind, folder, name });
  });

  it('is nothing for text that could be no folder, or is too short to look for', () => {
    for (const text of ['', ' ', 'a', '~alice', 'a/b', '../x', '~/a\nb', '/a\u0000b', 'ab\ncd', '/a\ufffdb', 7, null, ['~']]) {
      expect(planFolderSearch(text), JSON.stringify(text)).toBeNull();
    }
  });

  it('never puts the text in the command: only on stdin', () => {
    const { command, input } = folderSearchCommand(planFolderSearch('~/x$(id)/y`id`')!);
    expect(command).not.toContain('id`');
    expect(command).not.toContain('$(id)');
    expect(input.toString()).toBe('~/x$(id)\n*y`id`*\n');
    expect(() => findFoldersInput('~' as SessionFolder, 'a\nb')).toThrow();
  });
});

const homes: string[] = [];
afterEach(() => {
  for (const dir of homes.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// The script runs on the remote host, always a POSIX shell; Windows has no /bin/sh.
describe.skipIf(process.platform === 'win32')('the script, run by a real sh and find', () => {
  function setUp(...folders: string[]): { home: string; find: (text: string) => string[] | null } {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'belayterm-find-')));
    homes.push(home);
    for (const folder of folders) mkdirSync(join(home, folder), { recursive: true });
    return {
      home,
      find: (text) => {
        const search = planFolderSearch(text);
        if (search === null) return null;
        const { command, input } = folderSearchCommand(search);
        const result = spawnSync('/bin/sh', ['-c', command], { input, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
        expect(result.stderr).toBe('');
        return result.status === 0 ? parseFoundFolders(search, result.stdout) : null;
      },
    };
  }

  it('drops down what is in a folder, whatever the case typed, best match first', () => {
    const { home, find } = setUp('Documents/Projects', 'Downloads', 'my-doc', 'shop', '.config');
    writeFileSync(join(home, 'docs.txt'), '');
    expect(find('~/')).toEqual(['~/Documents', '~/Downloads', '~/my-doc', '~/shop']);
    expect(find('~/doc')).toEqual(['~/Documents', '~/my-doc']);
    expect(find('~/Documents/')).toEqual(['~/Documents/Projects']);
    expect(find('~/nothing')).toEqual([]);
    expect(find('~/no-such/')).toBeNull();
  });

  it('works on absolute paths, and shows hidden folders only when a dot is typed', () => {
    const { home, find } = setUp('.config', '.cache', 'code');
    expect(find(`${home}/co`)).toEqual([`${home}/code`]);
    expect(find('~/.c')).toEqual(['~/.cache', '~/.config']);
  });

  it('finds a folder by part of its name, a few levels down, not in hidden folders or node_modules', () => {
    const { find } = setUp('work/clients/belay-test', 'belay', 'app/node_modules/belay-dep', '.cache/belay', 'a/b/c/d/belay-deep');
    expect(find('belay')).toEqual(['~/belay', '~/work/clients/belay-test']);
  });

  it('follows a link to a folder, not one to a file', () => {
    const { home, find } = setUp('real');
    writeFileSync(join(home, 'note'), '');
    symlinkSync(join(home, 'real'), join(home, 'link-folder'));
    symlinkSync(join(home, 'note'), join(home, 'link-file'));
    expect(find('~/link')).toEqual(['~/link-folder']);
  });

  it('takes odd names as they are, and runs nothing in them', () => {
    const odd = ["it's", 'a b', '$(touch pwned)', 'x*y', 'back`touch pwned`', 'q[1]', '-n', 'c\\d'];
    const { home, find } = setUp(...odd, 'xzy', 'two\nlines');
    expect(find('~/')?.sort()).toEqual([...odd, 'xzy'].map((name) => `~/${name}`).sort());
    // A star typed is a star, not "anything".
    expect(find('~/x*')).toEqual(['~/x*y']);
    expect(find('~/q[')).toEqual(['~/q[1]']);
    expect(find('~/c\\')).toEqual(['~/c\\d']);
    expect(find('~/$(touch pwned)/')).toEqual([]);
    expect(existsSync(join(home, 'pwned'))).toBe(false);
  });

  it('stops at a limit in a folder with very many', () => {
    const { home, find } = setUp(...Array.from({ length: MAX_FOLDERS_FOUND + 50 }, (_, at) => `many/d${String(at)}`));
    expect(find('~/many/')).toHaveLength(MAX_FOLDERS_SHOWN);
    const { command, input } = folderSearchCommand(planFolderSearch('~/many/')!);
    const result = spawnSync('/bin/sh', ['-c', command], { input, env: { HOME: home, PATH: '/usr/bin:/bin' }, encoding: 'utf8' });
    expect(result.stdout.trim().split('\n')).toHaveLength(MAX_FOLDERS_FOUND);
  });
});
